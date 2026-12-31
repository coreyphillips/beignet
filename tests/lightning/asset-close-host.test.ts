/**
 * #2283: what the wallet host is asked and told around a cooperative close
 * of an asset channel: `checkClose` before anything is on record, the
 * `shutdown` scripts in `proposeClose`, and `abandonClose` once another
 * transaction spent the funding output 6 deep.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { ChannelState } from '../../src/lightning/channel/types';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import {
	decodeShutdownMessage,
	encodeShutdownMessage
} from '../../src/lightning/message/channel-close';
import { MessageType } from '../../src/lightning/message/types';
import { assetAnchorChildKey } from '../../src/lightning/chain/asset-htlc-claims';
import { txidToDisplayHex } from '../../src/utils/identifiers';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { nextIdOf, profileAdd } from './helpers/asset-payments-outbox';
import {
	profileChainWorld,
	type IProfileChainWorld
} from './helpers/asset-payments-chain';
import { electrumScriptHash, type TestChain } from './helpers/auxiliary-chain';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { CloseHostStub, assetScript } from './helpers/asset-close-host';
import { records } from './helpers/final-network';
import {
	SCRIPTS,
	blocks,
	closeOf,
	closed,
	run,
	start,
	stateOf,
	type IRun
} from './helpers/asset-close-run';

const FEE = 'the opener cannot pay the fee';
const REFUSED = 'Asset close refused by the peer: ' + FEE;
const ASKED = 'Asset close that the peer asked for was refused: ' + FEE;

/** An HTLC of side `i` goes and is fulfilled: the channel still works. */
async function pays(r: IRun, i: 0 | 1, n: number): Promise<void> {
	const { p } = r;
	const id = nextIdOf(p.stores[i], p.id);
	expect(
		profileAdd(p.managers[i], p.channelId, id, n, {
			cltvExpiry: PAIR_HEIGHT + 400
		}).ok
	).to.equal(true);
	await settleLong(p);
	expect(
		p.managers[1 - i].fulfillHtlc(p.channelId, id, preimageOf(n)).ok
	).to.equal(true);
	await settleLong(p);
	expect(p.managers[i].finalOpeningInfo(p.channelId)[0].htlcCount).to.equal(0);
}

/** The parts of a test chain a reorganisation changes. */
interface IChainParts {
	mempool: TestChain['mempool'];
	confirmed: TestChain['confirmed'];
	outputs: Map<string, unknown>;
	spentBy: Map<string, string>;
	byScript: Map<string, Set<string>>;
	height: number;
	seed(tx: Transaction): void;
}
const chainsOf = (c: IProfileChainWorld): IChainParts[] =>
	[...c.book.chains.values()] as unknown as IChainParts[];
const outpointsOf = (tx: Transaction): string[] =>
	tx.ins.map(
		(i) => Buffer.from(i.hash).reverse().toString('hex') + ':' + i.index
	);
/** `tx` was never seen on this chain. */
function forget(chain: IChainParts, tx: Transaction): void {
	const txid = tx.getId();
	chain.mempool.delete(txid);
	chain.confirmed.delete(txid);
	for (const point of outpointsOf(tx)) chain.spentBy.delete(point);
	tx.outs.forEach((_out, n) => chain.outputs.delete(txid + ':' + n));
	for (const known of chain.byScript.values()) known.delete(txid);
}
/** `tx` in the block at `height`, its signature not checked. */
function put(chain: IChainParts, tx: Transaction, height: number): void {
	const tip = chain.height;
	chain.height = height;
	for (const point of outpointsOf(tx)) chain.spentBy.set(point, tx.getId());
	chain.seed(tx);
	chain.height = tip;
}
/** `tx` in the next block, where the close waited in every mempool. */
async function mineInstead(
	c: IProfileChainWorld,
	close: Transaction,
	tx: Transaction
): Promise<number> {
	const height = c.book.tip + 1;
	for (const chain of chainsOf(c)) {
		forget(chain, close);
		put(chain, tx, height);
	}
	await c.advanceTo(height);
	await c.w.settle();
	return height;
}
/** Another chain: `next` in the block that had `tx`. */
function replace(
	c: IProfileChainWorld,
	tx: Transaction,
	next: Transaction
): void {
	for (const chain of chainsOf(c)) {
		const { height } = chain.confirmed.get(tx.getId())!;
		forget(chain, tx);
		put(chain, next, height);
	}
}
/** Side `i`'s server refuses `member`, or that `only`, until the returned lift. */
function refuse(
	c: IProfileChainWorld,
	i: 0 | 1,
	member: 'getScriptHashHistory' | 'broadcastTransaction',
	o: { asked?: string[]; only?: string } = {}
): () => void {
	const own = (
		c.node(i) as unknown as {
			_chainBackend: Record<string, (hex: string) => Promise<unknown>>;
		}
	)._chainBackend;
	const answer = own[member];
	own[member] = async (hex): Promise<unknown> => {
		if (o.only !== undefined && hex !== o.only) return answer.call(own, hex);
		o.asked?.push(hex);
		throw new Error('refused by the server');
	};
	return () => void delete own[member];
}
/** The coins side i's node keeps for its claims. */
const heldBy = (c: IProfileChainWorld, i: 0 | 1): string[] => [
	...(
		c.node(i) as unknown as {
			sponsorCount(): { rule: { held: ReadonlySet<string> } };
		}
	).sponsorCount().rule.held
];
/** Every build of a node runs under mainnet's rules, its fee estimate `rate()`. */
const underRules =
	(rate: () => number) =>
	(node: LightningNode): void => {
		const own = node as unknown as {
			storage: object;
			finalRules: boolean;
			feeAdvisor: { getCurrentRate(): number };
		};
		records().turnOnMainnetRules(own.storage);
		own.finalRules = true;
		own.feeAdvisor.getCurrentRate = rate;
	};

describe('The wallet host of an asset channel close (#2283)', function () {
	this.timeout(300000);
	const s = scratch('asset-close-host-');
	afterEach(() => s.release());

	it('refuses a local start with nothing recorded, sent or ended, the channel still pays, and a later start closes it', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 6);
			const { p, O, A } = r;
			const ended: string[] = [];
			const conversion = (
				p.managers[O] as unknown as {
					assetConversion: { closed(id: string): void };
				}
			).assetConversion;
			conversion.closed = (id): void => void ended.push(id);
			const usable = stateOf(r, O);
			r.hosts[O].refusal = FEE;
			expect(start(r, O)).to.deep.equal({
				ok: false,
				actions: [],
				error: 'Error: ' + FEE
			});
			await settleLong(p);
			expect(ended, 'a conversion attempt is left alone').to.deep.equal([]);
			for (const i of [O, A] as const) {
				expect(closeOf(r, i)).to.equal(null);
				expect(stateOf(r, i)).to.equal(usable);
			}
			expect(p.link.trace().join()).to.not.contain('SHUTDOWN');
			await pays(r, O, 131);
			r.hosts[O].refusal = undefined;
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			closed(r);
			expect(p.errors).to.deep.equal([[], []]);
		});
	});

	for (const by of ['opener', 'acceptor'] as const)
		it(`is asked once a side with the channel's facts, and proposeClose gets both scripts, when the ${by} closes`, async () => {
			await withPaymentsSwitch(async () => {
				const r = await run(s, 5);
				const { p, O, A } = r;
				const i = by === 'opener' ? O : A;
				const j = (1 - i) as 0 | 1;
				p.link.cutAt({ from: O, name: 'asset_close:layout' });
				expect(start(r, i).ok).to.equal(true);
				await settleLong(p);
				// The repeated shutdowns ask nothing: the close is on record.
				await p.reconnect();
				await settleLong(p);
				closed(r);
				const inOrder = <T>(k: 0 | 1, ours: T, theirs: T): [T, T] =>
					k === O ? [ours, theirs] : [theirs, ours];
				for (const k of [i, j]) {
					const host = r.hosts[k];
					expect(host.asked).to.have.length(1);
					const { ctx, bitcoin } = host.asked[0];
					const {
						attempt: _a,
						currentParent: _c,
						...parent
					} = host.contexts[0];
					expect(ctx).to.deep.equal({
						...parent,
						startedBy: k === i ? 'local' : 'peer'
					});
					expect(bitcoin).to.deep.equal({
						...host.facts,
						scripts: inOrder(k, SCRIPTS[k], k === i ? undefined : SCRIPTS[i])
					});
					expect(host.proposed).to.deep.equal(host.facts);
					expect(host.proposed!.scripts).to.deep.equal(
						inOrder(O, SCRIPTS[O], SCRIPTS[A])
					);
				}
			});
		});

	it("refuses the peer's shutdown with nothing recorded, tells the peer why, and is asked again 6 blocks later", async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			const usable = stateOf(r, O);
			r.hosts[O].refusal = FEE;
			expect(start(r, A).ok).to.equal(true);
			await settleLong(p);
			expect(closeOf(r, O)).to.equal(null);
			expect(stateOf(r, O)).to.equal(usable);
			expect(stateOf(r, A)).to.equal(ChannelState.SHUTTING_DOWN);
			expect(p.link.trace()).to.not.include(O + ':SHUTDOWN');
			expect(p.errors[O]).to.deep.equal([ASKED]);
			expect(p.errors[A]).to.deep.equal([REFUSED]);
			// The peer adds nothing more, and still takes this side's HTLCs.
			await pays(r, O, 141);
			r.hosts[O].refusal = undefined;
			blocks(r, 5);
			await settleLong(p);
			expect(r.hosts[O].asked).to.have.length(1);
			blocks(r, 1);
			await settleLong(p);
			expect(r.hosts[O].asked).to.have.length(2);
			closed(r);
		});
	});

	for (const after of ['another connection', 'a restart'] as const)
		it(`is asked again after ${after}, and a local start takes the peer's refused shutdown with it`, async () => {
			await withPaymentsSwitch(async () => {
				const r = await run(s, 5);
				const { p, O, A } = r;
				r.hosts[A].refusal = FEE;
				expect(start(r, O).ok).to.equal(true);
				await settleLong(p);
				if (after === 'a restart') await p.restart(A);
				else p.disconnect();
				await p.reconnect();
				await settleLong(p);
				expect(r.hosts[A].asked).to.have.length(2);
				expect(closeOf(r, A)).to.equal(null);
				r.hosts[A].refusal = undefined;
				expect(start(r, A).ok).to.equal(true);
				await settleLong(p);
				const { ctx, bitcoin } = r.hosts[A].asked[2];
				expect(ctx.startedBy).to.equal('local');
				expect(bitcoin.scripts).to.deep.equal([SCRIPTS[O], SCRIPTS[A]]);
				// With no block and no other connection.
				closed(r);
			});
		});

	it('is asked once however often the peer sends its shutdown, and at its time not before a splice is over', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			r.hosts[O].refusal = FEE;
			expect(start(r, A).ok).to.equal(true);
			await settleLong(p);
			const shutdown = Buffer.from(closeOf(r, A)!.localShutdown!, 'hex');
			const said = (): string[] =>
				p.link.trace().filter((m) => m.startsWith(O + ':'));
			const before = said();
			for (let n = 0; n < 3; n++)
				p.link.inject(A, MessageType.SHUTDOWN, shutdown);
			await settleLong(p);
			expect(r.hosts[O].asked).to.have.length(1);
			expect(said()).to.deep.equal(before);
			expect(p.errors).to.have.deep.members([[ASKED], [REFUSED]]);
			const { assetSplice } = p.managers[O] as unknown as {
				assetSplice: { negotiating?(id: string): boolean };
			};
			assetSplice.negotiating = (): boolean => true;
			r.hosts[O].refusal = undefined;
			blocks(r, 7);
			await settleLong(p);
			expect(r.hosts[O].asked).to.have.length(1);
			expect(closeOf(r, O)).to.equal(null);
			delete assetSplice.negotiating;
			blocks(r, 1);
			await settleLong(p);
			expect(r.hosts[O].asked).to.have.length(2);
			closed(r);
		});
	});

	it('is asked in its turn after a close that was seen in the mempool and went away again', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			r.hosts[O].refusal = FEE;
			expect(start(r, A).ok).to.equal(true);
			await settleLong(p);
			r.hosts[O].refusal = undefined;
			const { finalObservedClose } = p.managers[O] as unknown as {
				finalObservedClose: Map<string, unknown>;
			};
			finalObservedClose.set(p.id, {});
			blocks(r, 7);
			await settleLong(p);
			expect(r.hosts[O].asked).to.have.length(1);
			finalObservedClose.delete(p.id);
			blocks(r, 1);
			await settleLong(p);
			expect(r.hosts[O].asked).to.have.length(2);
			closed(r);
		});
	});

	it("goes by the newest shutdown of a peer that changed it, and an invalid one takes nothing's place", async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			r.hosts[O].refusal = FEE;
			expect(start(r, A).ok).to.equal(true);
			await settleLong(p);
			const first = decodeShutdownMessage(
				Buffer.from(closeOf(r, A)!.localShutdown!, 'hex')
			);
			const other = SCRIPTS[O];
			const send = (scriptPubkey: Buffer): void =>
				p.link.inject(
					A,
					MessageType.SHUTDOWN,
					encodeShutdownMessage({ ...first, scriptPubkey })
				);
			send(other);
			send(Buffer.from('6a', 'hex'));
			await settleLong(p);
			expect(p.errors[O]).to.deep.equal([ASKED, 'Invalid peer asset shutdown']);
			blocks(r, 6);
			await settleLong(p);
			expect(
				r.hosts[O].asked.map(({ bitcoin }) => bitcoin.scripts[1])
			).to.deep.equal([SCRIPTS[A], other]);
		});
	});

	it("is asked about another address at a start while the peer's close on record waits for a round, and a refusal leaves that close to the wallet's own", async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 6);
			const { p, O, A } = r;
			const other = assetScript(7);
			const NO_KEY = 'this wallet has no key for that address';
			const another = (): { ok: boolean; error?: string } =>
				p.managers[O].initiateShutdown(p.channelId, other);
			// The peer's shutdown is on its way while this side offers a round.
			p.link.hold({ from: A, name: 'SHUTDOWN' });
			p.link.hold({ from: O, name: 'asset_update' });
			expect(start(r, A).ok).to.equal(true);
			const id = nextIdOf(p.stores[O], p.id);
			expect(
				profileAdd(p.managers[O], p.channelId, id, 151, {
					cltvExpiry: PAIR_HEIGHT + 400
				}).ok
			).to.equal(true);
			await settleLong(p);
			p.link.clearRules();
			p.link.hold({ from: O, name: 'asset_update' });
			p.link.release({ from: A, name: 'SHUTDOWN' });
			await settleLong(p);
			const recorded = closeOf(r, O)!;
			expect(!!recorded.peerShutdown).to.equal(true);
			expect(recorded.localShutdown).to.equal(undefined);
			expect(r.hosts[O].asked).to.have.length(1);
			r.hosts[O].refusal = NO_KEY;
			expect(another()).to.deep.equal({
				ok: false,
				actions: [],
				error: 'Error: ' + NO_KEY
			});
			expect(closeOf(r, O)).to.deep.equal(recorded);
			const { ctx, bitcoin } = r.hosts[O].asked[1];
			expect(ctx.startedBy).to.equal('local');
			expect(bitcoin.scripts).to.deep.equal([other, SCRIPTS[A]]);
			// The round ends: this side's address is on record, and no other is taken.
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			expect(
				decodeShutdownMessage(Buffer.from(closeOf(r, O)!.localShutdown!, 'hex'))
					.scriptPubkey
			).to.deep.equal(SCRIPTS[O]);
			expect(another().error).to.contain('already chosen');
			expect(r.hosts[O].asked).to.have.length(2);
			expect(
				p.managers[A].fulfillHtlc(p.channelId, id, preimageOf(151)).ok
			).to.equal(true);
			await settleLong(p);
			closed(r);
		});
	});

	for (const [what, parent, text] of [
		[
			'no funding',
			(): undefined => undefined,
			'Funding is unavailable for cooperative close'
		],
		[
			'a store that throws',
			(): undefined => {
				throw new Error('disk I/O error');
			},
			'disk I/O error'
		]
	] as const)
		it(`a failure of the engine's own in the question (${what}) is no refusal: the peer hears nothing, and the host is asked 6 blocks later`, async () => {
			await withPaymentsSwitch(async () => {
				const r = await run(s, 5);
				const { p, O, A } = r;
				const { assetClose } = p.managers[O] as unknown as {
					assetClose: { parent?(id: string): undefined };
				};
				assetClose.parent = parent;
				const said = (): string[] =>
					p.link.trace().filter((m) => m.startsWith(O + ':'));
				const before = said();
				expect(start(r, A).ok).to.equal(true);
				await settleLong(p);
				expect(p.errors[O]).to.deep.equal([text]);
				expect(p.errors[A]).to.deep.equal([]);
				expect(said()).to.deep.equal(before);
				expect(closeOf(r, O)).to.equal(null);
				expect(r.hosts[O].asked).to.deep.equal([]);
				delete assetClose.parent;
				blocks(r, 6);
				await settleLong(p);
				expect(r.hosts[O].asked).to.have.length(1);
				closed(r);
			});
		});

	it('an answer that is not synchronous refuses, a host without the member is not asked, and an invalid destination or shutdown never reaches it', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			const host = p.dualFunding[O] as unknown as {
				checkClose?: () => unknown;
			};
			const own = host.checkClose;
			host.checkClose = async (): Promise<never> => {
				throw new Error('late');
			};
			expect(start(r, O).error).to.contain('must be synchronous');
			expect(closeOf(r, O)).to.equal(null);
			host.checkClose = own;
			expect(
				p.managers[O].initiateShutdown(p.channelId, Buffer.from('6a', 'hex'))
					.error
			).to.contain('Invalid local asset close destination');
			expect(r.hosts[O].asked).to.deep.equal([]);
			delete host.checkClose;
			expect(start(r, A).ok).to.equal(true);
			await settleLong(p);
			closed(r);
		});
	});

	it('releases the agreed close once another transaction spent its funding, again after a throw, and never the close itself', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			p.link.drop({ from: O, name: 'asset_close:final' }, true);
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			// The opener signed, the acceptor did not.
			expect(!!closeOf(r, O)!.locked).to.equal(true);
			expect(closeOf(r, A)!.locked).to.equal(undefined);
			const { attempt, transaction } = closeOf(r, A)!.asset!.agreed;
			const close = Transaction.fromHex(transaction);
			const outpoint =
				Buffer.from(close.ins[0].hash).reverse().toString('hex') +
				':' +
				close.ins[0].index;
			const other = Transaction.fromHex(transaction);
			other.outs[0].value -= 1;
			let reads = 0;
			const end = (i: 0 | 1, tx: Transaction, at = outpoint): Promise<void> =>
				p.managers[i].endAssetClose(p.id, at, async () => {
					reads++;
					return tx.toBuffer();
				});
			// Another output of the channel's, an older funding for one.
			await end(A, other, 'ab'.repeat(32) + ':0');
			expect(reads).to.equal(0);
			// The close itself, with no signature of this side on record.
			await end(A, close);
			// A transaction that does not spend the funding.
			const unrelated = Transaction.fromHex(transaction);
			unrelated.ins[0].index += 1;
			await end(A, unrelated);
			for (const h of r.hosts) expect(h.abandoned).to.deep.equal([]);
			let thrown = '';
			// A server that does not give the transaction says nothing of it.
			await p.managers[A].endAssetClose(p.id, outpoint, async () => {
				throw new Error('history too large');
			}).catch((e: Error) => (thrown = e.message));
			expect(thrown).to.equal('history too large');
			expect(r.hosts[A].calls).to.not.include('abandonClose');
			r.hosts[A].fault = 'abandonClose';
			await end(A, other).catch((e: Error) => (thrown = e.message));
			expect(thrown).to.equal('host fault in abandonClose');
			for (const i of [O, A] as const) {
				await end(i, other);
				expect(r.hosts[i].abandoned).to.deep.equal([
					{
						attempt,
						reason: `Asset close can no longer confirm: ${other.getId()} spent the funding output`
					}
				]);
				expect(r.hosts[i].confirmed).to.deep.equal([]);
				await end(i, other);
				expect(r.hosts[i].abandoned).to.have.length(1);
			}
			// One agreed later, once a reorganisation gave the funding back.
			const later = 'cd'.repeat(32);
			const read = p.stores[A].loadFinalSimpleClose.bind(p.stores[A]);
			p.stores[A].loadFinalSimpleClose = (id): ReturnType<typeof read> => {
				const state = read(id)!;
				const { asset } = state;
				const was = asset!.agreed!;
				return {
					...state,
					asset: { ...asset!, agreed: { ...was, attempt: later } }
				};
			};
			for (let n = 0; n < 2; n++) await end(A, other);
			expect(r.hosts[A].abandoned.map((a) => a.attempt)).to.deep.equal([
				attempt,
				later
			]);
		});
	});

	describe('on the chain', () => {
		withAssetOpens();
		type Hosts = [CloseHostStub, CloseHostStub];

		/** A pair on the chain whose hosts close, with a close that `signed` sides signed. */
		async function agreed(
			generation: 5 | 6,
			signed: 1 | 2,
			afterAttach?: (node: LightningNode) => void
		): Promise<{ c: IProfileChainWorld; hosts: Hosts; attempt: string }> {
			const c = await profileChainWorld(s, { generation, afterAttach });
			s.closing(() => c.close());
			const { p } = c.w;
			const hosts: Hosts = [new CloseHostStub(0), new CloseHostStub(1)];
			for (const i of [0, 1] as const) {
				Object.assign(p.dualFunding[i], hosts[i]);
				p.inits[i].setBit(467);
				await c.restart(i);
			}
			await c.w.settle();
			if (signed === 1)
				p.link.drop({ from: c.S, name: 'asset_close:final' }, true);
			expect(c.node(c.S).closeChannel(p.channelId, SCRIPTS[c.S])).to.deep.equal(
				{ ok: true }
			);
			await c.w.settle();
			const close = c.store(c.R).loadFinalSimpleClose(p.id)!;
			expect(!!close.locked).to.equal(signed === 2);
			return { c, hosts, attempt: close.asset!.agreed.attempt };
		}
		const reach = async (
			c: IProfileChainWorld,
			height: number
		): Promise<void> => {
			await c.advanceTo(height);
			await c.w.settle();
		};
		const told = (attempt: string, by: Transaction): object => ({
			attempt,
			reason: `Asset close can no longer confirm: ${by.getId()} spent the funding output`
		});

		for (const generation of [5, 6] as const)
			for (const holder of ['S', 'R'] as const)
				it(`generation ${generation}: a commitment of the ${
					holder === 'S' ? 'opener' : 'acceptor'
				} 6 deep names the agreed close at both hosts, once, and not before`, async () => {
					await withPaymentsSwitch(async () => {
						const { c, hosts, attempt } = await agreed(generation, 1);
						const commitment = c.exit(c[holder]);
						const height = await c.mine(commitment);
						await c.w.settle();
						await reach(c, height + 5);
						for (const h of hosts) expect(h.abandoned).to.deep.equal([]);
						await reach(c, height + 6);
						await reach(c, height + 8);
						for (const i of [0, 1] as const) await c.restart(i);
						await c.w.settle();
						await reach(c, height + 10);
						for (const h of hosts) {
							expect(h.retained).to.have.length(1);
							expect(h.abandoned).to.deep.equal([told(attempt, commitment)]);
							expect(h.confirmed).to.deep.equal([]);
						}
					});
				});

		for (const [by, holder] of [
			["the opener's commitment", 'S'],
			["the acceptor's commitment", 'R'],
			['a transaction neither side knows', undefined]
		] as const)
			it(`a close both sides signed that a deep reorganisation brings back, in place of ${by}, is confirmed at both hosts with no restart`, async () => {
				await withPaymentsSwitch(async () => {
					const { c, hosts, attempt } = await agreed(5, 2);
					const { id } = c.w.p;
					const raw = c.store(c.S).loadFinalSimpleClose(id)!.localTransaction!;
					const close = Transaction.fromHex(raw);
					const unknown = close.clone();
					unknown.outs.sort((a, b) => b.value - a.value)[0].value -= 1;
					const other = holder ? c.exit(c[holder]) : unknown;
					const height = await mineInstead(c, close, other);
					await reach(c, height + 6);
					for (const h of hosts)
						expect(h.abandoned).to.deep.equal([told(attempt, other)]);
					// The chain that has the close instead, from the same height on.
					replace(c, other, close);
					await reach(c, height + 7);
					for (const h of hosts) {
						expect(h.abandoned).to.have.length(1);
						const [{ transaction, ...receipt }] = h.confirmed;
						expect(transaction.toString('hex')).to.equal(raw);
						expect(receipt).to.deep.equal(h.retained[0]);
					}
					for (const i of [0, 1] as const)
						expect(
							c.manager(i).finalOpeningInfo(c.w.p.channelId)[0].state
						).to.equal(ChannelState.CLOSED);
				});
			});

		it('a close that had confirmed, lost its place to a commitment and came back is confirmed again at both hosts with no restart', async () => {
			await withPaymentsSwitch(async () => {
				const { c, hosts, attempt } = await agreed(5, 2);
				const close = Transaction.fromHex(
					c.store(c.S).loadFinalSimpleClose(c.w.p.id)!.localTransaction!
				);
				const commitment = c.exit(c.S);
				const height = await mineInstead(c, close, close);
				await reach(c, height + 6);
				for (const h of hosts) expect(h.confirmed).to.have.length(1);
				replace(c, close, commitment);
				await reach(c, height + 7);
				for (const h of hosts)
					expect(h.abandoned).to.deep.equal([told(attempt, commitment)]);
				replace(c, commitment, close);
				await reach(c, height + 8);
				for (const h of hosts) {
					expect(h.confirmed).to.have.length(2);
					expect(h.confirmed[1]).to.deep.equal(h.confirmed[0]);
					expect(h.abandoned).to.have.length(1);
				}
			});
		});

		for (const [what, member, answer] of [
			[
				'abandonClose throws at each block',
				'abandonClose',
				(): Promise<void> => Promise.reject(new Error('the host is busy'))
			],
			[
				'abandonClose never answers',
				'abandonClose',
				(): Promise<void> => new Promise((): void => undefined)
			],
			[
				'confirmClose throws at each block',
				'confirmClose',
				(): Promise<void> => Promise.reject(new Error('the host is busy'))
			]
		] as const)
			it(`a host whose ${what} keeps no coin of an anchor group`, async () => {
				await withPaymentsSwitch(async () => {
					const { c } = await agreed(5, 2);
					const { p } = c.w;
					let asked = 0;
					Object.assign(p.dualFunding[c.R], {
						[member]: (): Promise<void> => {
							asked++;
							return answer();
						}
					});
					// A child that this node's wallet paid, on the opener's commitment.
					const commitment = c.exit(c.S);
					const child = new Transaction();
					child.version = 2;
					child.addInput(commitment.getHash(), 0);
					child.addInput(Buffer.alloc(32, 9), 1);
					child.addOutput(SCRIPTS[0], 1000);
					for (const [key, tx] of [
						[commitment.getId(), commitment],
						[assetAnchorChildKey(commitment.getId(), 0), child]
					] as const)
						c.store(c.R).finalSponsoredClaim(p.id, key, tx.toHex());
					const coins = [child.getId() + ':0', outpointsOf(child)[1]];
					const close = Transaction.fromHex(
						c.store(c.S).loadFinalSimpleClose(p.id)!.localTransaction!
					);
					const unknown = close.clone();
					unknown.outs.sort((a, b) => b.value - a.value)[0].value -= 1;
					const height = await mineInstead(
						c,
						close,
						member === 'confirmClose' ? close : unknown
					);
					await reach(c, height + 5);
					expect(heldBy(c, c.R)).to.have.members(coins);
					await reach(c, height + 6);
					expect(asked).to.equal(1);
					expect(heldBy(c, c.R)).to.deep.equal([]);
				});
			});

		it('a host that needs longer than the time between two blocks is asked once, and again after it threw', async () => {
			await withPaymentsSwitch(async () => {
				const { c, hosts } = await agreed(5, 1);
				const height = await c.mine(c.exit(c.S));
				await reach(c, height + 5);
				const calls: { ok(): void; fail(e: Error): void }[] = [];
				hosts[c.R].gate = (): Promise<void> =>
					new Promise((ok, fail) => calls.push({ ok, fail }));
				await reach(c, height + 6);
				await reach(c, height + 8);
				expect(calls).to.have.length(1);
				const BUSY = 'the host is busy';
				const busy = (): string[] =>
					c.w.nodeErrors[c.R].filter((m) => m.includes(BUSY));
				calls[0].fail(new Error(BUSY));
				await c.w.settle();
				expect(busy()).to.have.length(1);
				await reach(c, height + 9);
				expect(calls).to.have.length(2);
				calls[1].fail(new Error(BUSY));
				await c.w.settle();
				await reach(c, height + 10);
				expect(calls).to.have.length(3);
				expect(busy(), 'told once').to.have.length(1);
				calls[2].ok();
				await c.w.settle();
				await c.restart(c.R);
				await reach(c, height + 12);
				expect(calls).to.have.length(3);
			});
		});

		it("under mainnet's rules an exit that goes to the server at each block is named once, and the payout that waited for its rate is asked for after it", async () => {
			await withPaymentsSwitch(async () => {
				let estimate = 100;
				const { c, hosts, attempt } = await agreed(
					6,
					1,
					underRules(() => estimate)
				);
				const payouts: number[] = [];
				Object.assign(c.w.p.dualFunding[c.R], {
					recoverOutput: async ({ feeRate }: { feeRate: number }) => {
						payouts.push(feeRate);
						return null;
					}
				});
				const commitment = c.exit(c.S);
				const sent: string[] = [];
				const lift = refuse(c, c.S, 'broadcastTransaction', { asked: sent });
				const tip = c.book.tip;
				for (const n of [1, 2, 3]) await reach(c, tip + n);
				expect(sent).to.deep.equal(Array(3).fill(commitment.toHex()));
				lift();
				const height = await c.mine(commitment);
				for (const n of [1, 2, 3, 4, 5]) await reach(c, height + n);
				for (const h of hosts) expect(h.abandoned).to.deep.equal([]);
				for (const n of [6, 7, 8]) await reach(c, height + n);
				const once = [told(attempt, commitment)];
				for (const h of hosts) expect(h.abandoned).to.deep.equal(once);
				expect(payouts, 'at 100 sat/vB').to.deep.equal([]);
				for (const i of [0, 1] as const) await c.restart(i);
				estimate = 20;
				for (const n of [9, 10]) await reach(c, height + n);
				// It is never signed again, so it goes 1 sat/vB above the estimate.
				expect(payouts, 'at 20 sat/vB').to.include(21);
				for (const h of hosts) expect(h.abandoned).to.deep.equal(once);
			});
		});

		it("under mainnet's rules the side that exits names the close by its exit's own outputs where the funding's history has no answer, and once", async () => {
			await withPaymentsSwitch(async () => {
				const { c, hosts, attempt } = await agreed(
					6,
					1,
					underRules(() => 20)
				);
				const commitment = c.exit(c.S);
				const [{ hash, index }] = commitment.ins;
				const funding = chainsOf(c)[0].confirmed.get(txidToDisplayHex(hash))!;
				const lift = refuse(c, c.S, 'getScriptHashHistory', {
					only: electrumScriptHash(funding.tx.outs[index].script)
				});
				const height = await c.mine(commitment);
				for (const n of [1, 2, 3, 4, 5]) await reach(c, height + n);
				expect(hosts[c.S].abandoned).to.deep.equal([]);
				for (const n of [6, 7]) await reach(c, height + n);
				const once = [told(attempt, commitment)];
				expect(hosts[c.S].abandoned).to.deep.equal(once);
				lift();
				for (const n of [8, 9]) await reach(c, height + n);
				for (const h of hosts) expect(h.abandoned).to.deep.equal(once);
			});
		});

		it('a server that refuses the history says nothing to the host', async () => {
			await withPaymentsSwitch(async () => {
				const { c, hosts, attempt } = await agreed(5, 1);
				const commitment = c.exit(c.S);
				const height = await c.mine(commitment);
				await reach(c, height + 5);
				const lift = ([0, 1] as const).map((i) =>
					refuse(c, i, 'getScriptHashHistory')
				);
				await reach(c, height + 6);
				await reach(c, height + 7);
				for (const h of hosts) expect(h.abandoned).to.deep.equal([]);
				for (const back of lift) back();
				await reach(c, height + 8);
				for (const h of hosts)
					expect(h.abandoned).to.deep.equal([told(attempt, commitment)]);
			});
		});
	});
});
