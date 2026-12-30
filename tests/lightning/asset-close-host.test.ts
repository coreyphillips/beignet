/**
 * #2283: what the wallet host is asked and told around a cooperative close
 * of an asset channel: `checkClose` before anything is on record, the
 * `shutdown` scripts in `proposeClose`, and `abandonClose` once another
 * transaction spent the funding output 6 deep.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { ChannelState } from '../../src/lightning/channel/types';
import {
	decodeShutdownMessage,
	encodeShutdownMessage
} from '../../src/lightning/message/channel-close';
import { MessageType } from '../../src/lightning/message/types';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { nextIdOf, profileAdd } from './helpers/asset-payments-outbox';
import {
	profileChainWorld,
	type IProfileChainWorld
} from './helpers/asset-payments-chain';
import type { TestChain } from './helpers/auxiliary-chain';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { CloseHostStub } from './helpers/asset-close-host';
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
/** `tx` in a block, where the close waited in every mempool. */
async function mineInstead(
	c: IProfileChainWorld,
	close: Transaction,
	tx: Transaction
): Promise<number> {
	for (const chain of chainsOf(c)) forget(chain, close);
	const height = await c.mine(tx);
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
		const at = chain.confirmed.get(tx.getId())!.height;
		const tip = chain.height;
		forget(chain, tx);
		chain.height = at;
		for (const point of outpointsOf(next))
			chain.spentBy.set(point, next.getId());
		chain.seed(next);
		chain.height = tip;
	}
}
/** Side `i`'s server refuses every history until the returned lift. */
function refuseReads(c: IProfileChainWorld, i: 0 | 1): () => void {
	const own = c.node(i) as unknown as {
		_chainBackend: {
			getScriptHashHistory?: (hash: string) => Promise<unknown>;
		};
	};
	own._chainBackend.getScriptHashHistory = async (): Promise<never> => {
		throw new Error('history too large');
	};
	return () => void delete own._chainBackend.getScriptHashHistory;
}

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
			}
		});
	});

	describe('on the chain', () => {
		withAssetOpens();
		type Hosts = [CloseHostStub, CloseHostStub];

		/** A pair on the chain whose hosts close, with a close that `signed` sides signed. */
		async function agreed(
			generation: 5 | 6,
			signed: 1 | 2
		): Promise<{ c: IProfileChainWorld; hosts: Hosts; attempt: string }> {
			const c = await profileChainWorld(s, { generation });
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
						for (const h of hosts) {
							expect(h.retained).to.have.length(1);
							expect(h.abandoned).to.deep.equal([told(attempt, commitment)]);
							expect(h.confirmed).to.deep.equal([]);
						}
					});
				});

		for (const holder of ['S', 'R'] as const)
			it(`a close both sides signed that a deep reorganisation brings back, in place of the ${
				holder === 'S' ? 'opener' : 'acceptor'
			}'s commitment, is confirmed at both hosts with no restart`, async () => {
				await withPaymentsSwitch(async () => {
					const { c, hosts, attempt } = await agreed(5, 2);
					const { id } = c.w.p;
					const raw = c.store(c.S).loadFinalSimpleClose(id)!.localTransaction!;
					const close = Transaction.fromHex(raw);
					const commitment = c.exit(c[holder]);
					const height = await mineInstead(c, close, commitment);
					await reach(c, height + 6);
					for (const h of hosts)
						expect(h.abandoned).to.deep.equal([told(attempt, commitment)]);
					// The chain that has the close instead, from the same height on.
					replace(c, commitment, close);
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

		it('the answer of a host that needs longer than the time between two blocks counts', async () => {
			await withPaymentsSwitch(async () => {
				const { c, hosts } = await agreed(5, 1);
				const height = await c.mine(c.exit(c.S));
				await reach(c, height + 5);
				const answers: (() => void)[] = [];
				hosts[c.R].gate = (): Promise<void> =>
					new Promise((resolve) => answers.push(resolve));
				await reach(c, height + 6);
				await reach(c, height + 7);
				expect(answers).to.have.length(2);
				// The first call's, which a later scan did not wait for.
				answers[0]();
				await c.w.settle();
				await reach(c, height + 8);
				await reach(c, height + 9);
				expect(answers).to.have.length(2);
			});
		});

		it('a server that refuses the history says nothing to the host', async () => {
			await withPaymentsSwitch(async () => {
				const { c, hosts, attempt } = await agreed(5, 1);
				const commitment = c.exit(c.S);
				const height = await c.mine(commitment);
				await reach(c, height + 5);
				const lift = ([0, 1] as const).map((i) => refuseReads(c, i));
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
