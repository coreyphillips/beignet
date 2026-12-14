/**
 * #2187 Step 6a, contract section 13 with v1.1: more of the asset deadline
 * arm (section 2), resolutions after an exit (section 1) and the start
 * re-drive's stale height (section 7).
 *
 * - X6 (v1.1 NIT-5: the manager pair, profileExitDue passed): both authors
 *   in the window, S's offered HTLC a that R holds and R's offered HTLC b
 *   that S fulfilled, its fulfil refused by R's host: S exits once, at b's
 *   E - 18.
 * - X8 (5b2's B, two channels of the profile): the outbox read throwing
 *   for ch1 during the deadline pass is the manager's error, and ch2's
 *   offered out is still judged and exits; with ch1's inbound out failed
 *   and its fail refused, no exit at its E - 18, and with
 *   profileExitDue's read of the decision throwing, the exit is requested.
 * - X9 (guard, green at base; control X1): a decided fulfil at E - 19 with
 *   the peer connected commits, and no exit at E - 18.
 * - X10: after an exit on R, a fulfil is ok and written, nothing sent, the
 *   same again ok, a fail of it refused, an add refused, nothing written.
 * - X11 (the note's restart row "In: the decision committed, the fulfil not
 *   admitted"): R's COMPLETED written, its fulfil throwing once, then
 *   crash(R): the start re-drive admits it; refused by S's host, R exits at
 *   E - 18 and R's claim on its exit takes that preimage.
 * - X12 (4b NOTE-2, v1.1 MUST-4): R decided A and B, neither fulfil
 *   admitted, stopped at a stored height of A's E - 10 (B's E - 40): at
 *   start B's fulfil is admitted (the control), A's is not; at a first
 *   block of A's E + 5, replayed in beforeRestore, none.
 * - X13 (v1.1 SHOULD-4): S's fee round formed with R away, R holding S's
 *   HTLC: at E - 18 S drops its record; R back at E - 17: R's fail by time
 *   commits, and neither side exits.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import { sha256 } from '../../src/lightning/crypto/provider';
import { scratch } from './helpers/channel-type-pairs';
import { conversionPair } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	fee,
	preimageOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
	changeText,
	nextIdOf,
	outboxOf,
	profileAdd,
	requestExit
} from './helpers/asset-payments-outbox';
import {
	internals,
	payInvoice,
	profileNodePair,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { refuseProfileB } from './helpers/asset-payments-forward';
import { acrossWorld } from './helpers/asset-payments-forward-across';
import {
	broadcastsOf,
	carrierOf,
	claimsOfNode,
	profileChainWorld,
	refuseFulfilsOf,
	stubDecided
} from './helpers/asset-payments-chain';

const EXIT = 'Asset channel exit requested: no change is admitted';
const TWICE = 'Multiple resolutions for one HTLC';
const REASON = Buffer.alloc(292, 9);

const exitOf = (
	store: {
		loadFinalDaemonOpening(id: string): { exitToBroadcast?: Buffer } | null;
	},
	id: string
): boolean => !!store.loadFinalDaemonOpening(id)?.exitToBroadcast;
const exits = (w: IProfileNodePair): string =>
	`S ${exitOf(w.p.stores[w.sender.side], w.p.id) ? 'exit' : '-'} R ${
		exitOf(w.p.stores[w.receiver.side], w.p.id) ? 'exit' : '-'
	}`;
/** Side i's own resolutions, as "kind id". */
const ownOf = (w: IProfileNodePair, i: 0 | 1): string[] =>
	[...outboxOf(w.p.stores[i], w.p.id).entries]
		.map((e) => changeText(e.change))
		.filter((t) => !t.startsWith('add'));
const expiryOf = (w: IProfileNodePair, n: bigint): number =>
	w.sender.manager
		.assetPaymentsOffered(w.p.channelId)!
		.htlcs.find((h) => h.id === n)!.cltvExpiry;

/** S pays R's invoice over HTLC n's carrier; the route's delta is `delta`. */
async function pay(
	w: IProfileNodePair,
	n: number,
	o: { hold?: boolean; delta?: number } = {}
): Promise<Buffer> {
	const inv = w.receiver.node.createInvoice({
		amountMsat: 5000n,
		description: 'chain exits 2 ' + n,
		...(o.hold && { hold: true })
	});
	payInvoice(w, inv, {
		wireAmountMsat: carrierOf(n),
		...(o.delta && { cltvDelta: o.delta })
	});
	await w.settle();
	return inv.paymentHash;
}

/** R's manager's fulfils throw while `armed` (the fulfil not admitted). */
function stopFulfils(m: ChannelManager): { armed: boolean; thrown: number } {
	const state = { armed: true, thrown: 0 };
	const own = m as unknown as Record<string, (...a: unknown[]) => unknown>;
	const call = own.fulfillHtlc.bind(m);
	own.fulfillHtlc = (...a: unknown[]): unknown => {
		if (state.armed) {
			state.thrown++;
			throw new Error('stop');
		}
		return call(...a);
	};
	return state;
}

describe('Routed asset payments: chain exits, resolutions after an exit and the stale start height on the private splice profile (#2187 Step 6a, section 13 with v1.1, X6, X8 to X13)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-exits-2-');
	let close: (() => void) | undefined;
	afterEach(() => {
		close?.();
		close = undefined;
		s.release();
	});

	it("X6. both authors in the window: S's offered HTLC a that R holds, R's offered HTLC b that S fulfilled, refused by R's host: S exits once, at b's E - 18", async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			for (const h of p.dualFunding)
				(
					h as unknown as { assetSplicePaymentsVersion?: number }
				).assetSplicePaymentsVersion = 1;
			const S = p.opener,
				R = (1 - S) as 0 | 1;
			const tip = (p.managers[S] as unknown as { _currentBlockHeight: number })
				._currentBlockHeight;
			const a = nextIdOf(p.stores[S], p.id);
			expect(
				profileAdd(p.managers[S], p.channelId, a, 1, { cltvExpiry: tip + 144 })
					.ok
			).to.equal(true);
			await settleLong(p);
			const b = nextIdOf(p.stores[R], p.id);
			expect(
				profileAdd(p.managers[R], p.channelId, b, 2, { cltvExpiry: tip + 100 })
					.ok
			).to.equal(true);
			await settleLong(p);
			(
				p.dualFunding[R] as unknown as {
					checkAssetUpdate(r: { changes: readonly AssetUpdateChange[] }): void;
				}
			).checkAssetUpdate = (round): void => {
				if (round.changes.some((c) => c.kind === 'fulfill'))
					throw new Error('test: no fulfil');
			};
			expect(
				p.managers[S].fulfillHtlc(p.channelId, b, preimageOf(2)).ok
			).to.equal(true);
			await settleLong(p);
			const committed = p.stores[S].assetSpliceUpdateHead(p.id)
				.committed!.htlcs.map((h) => h.offeredBy + '/' + h.id)
				.sort();
			expect(committed).to.deep.equal([`local/${a}`, `peer/${b}`].sort());
			const sent = broadcastsOf(p.managers[S]);
			const at = (h: number): void =>
				(
					p.managers[S].checkFinalHtlcDeadlines.bind(p.managers[S]) as (
						...a: unknown[]
					) => void
				)(h, 18, 6, undefined, (): boolean => false);
			at(tip + 100 - 19);
			expect(sent).to.have.length(0);
			at(tip + 100 - 18);
			expect(sent).to.have.length(1);
			expect(
				sent[0].equals(
					p.stores[S].loadFinalDaemonOpening(p.id)!.exitToBroadcast!
				)
			).to.equal(true);
			for (const h of [tip + 100 - 17, tip + 144 + 6]) at(h);
			expect(sent).to.have.length(1);
		});
	});

	it("X8. ch1's outbox read throwing during the deadline pass is the manager's error and ch2 still exits; with ch1's inbound out failed and its fail refused, no exit at its E - 18, and with the decision's read throwing the exit is requested", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			close = (): void => w.close();
			const T = w.tip();
			const B = w.B.side;
			// P2: D fails the out, and B's fail of C's inbound is refused.
			const refused = refuseProfileB(w, 'failHtlc', 1000);
			const k2 = w.second.nextId();
			const p2 = w.cAdd({
				scid: w.second.alias(),
				preimage: preimageOf(102),
				outgoingCltv: T + 100
			});
			expect(p2.ok).to.equal(true);
			await w.settle();
			expect(w.second.fail(k2).ok).to.equal(true);
			await w.settle();
			// P1: D holds the out.
			const p1 = w.cAdd({
				scid: w.second.alias(),
				preimage: preimageOf(101),
				outgoingCltv: T + 110
			});
			expect(p1.ok).to.equal(true);
			await w.settle();
			expect(refused.refused).to.be.greaterThan(0);
			const store = w.B.store;
			const ch1 = (): boolean => exitOf(store, w.p.id);
			const ch2 = (): boolean => exitOf(store, w.second.id);
			// ch2's offered out is due at its E + 6; ch1's read throws then.
			// eslint-disable-next-line @typescript-eslint/no-require-imports
			const mod =
				require('../../src/lightning/storage/asset-update-outbox') as Record<
					string,
					(...a: unknown[]) => unknown
				>;
			const real = mod.assetUpdateOutbox;
			const m = w.B.manager as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const deadlines = m.checkFinalHtlcDeadlines;
			m.checkFinalHtlcDeadlines = function (...a: unknown[]): unknown {
				// Only while B's pass runs, and only for ch1.
				mod.assetUpdateOutbox = (st: unknown, id: unknown): unknown => {
					if (id === w.p.id) throw new Error('test: outbox down');
					return real(st, id);
				};
				try {
					return deadlines.apply(this, a);
				} finally {
					mod.assetUpdateOutbox = real;
				}
			};
			const errors = w.pair.managerErrors[B].length;
			await w.jump(T + 116);
			m.checkFinalHtlcDeadlines = deadlines;
			expect(w.pair.managerErrors[B].slice(errors)).to.include(
				'test: outbox down'
			);
			expect([ch1(), ch2()]).to.deep.equal([false, true]);
			// P2's inbound at its E - 18: its out failed, no exit.
			await w.jump(T + 140 - 18);
			expect(ch1()).to.equal(false);
			stubDecided(w.B.node, () => (): Buffer | undefined => {
				throw new Error('test: read down');
			});
			await w.jump(T + 140 - 17);
			expect(ch1()).to.equal(true);
		});
	});

	it('X9 (guard; control X1). a decided fulfil at E - 19 with the peer connected commits, and no exit at E - 18', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			close = (): void => w.close();
			const lift = refuseFulfilsOf(w, w.receiver.side);
			await pay(w, 1);
			const E = expiryOf(w, 0n);
			await w.jump(E - 20);
			lift();
			await w.jump(E - 19);
			expect(
				w.p.stores[w.sender.side].assetSpliceUpdateHead(w.p.id).committed!.htlcs
			).to.deep.equal([]);
			await w.jump(E - 18);
			expect(exits(w)).to.equal('S - R -');
		});
	});

	it('X10. after an exit on R, a fulfil is ok and written, nothing sent; the same again ok; a fail of it refused; an add refused, nothing written', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			close = (): void => w.close();
			const hash = await pay(w, 0, { hold: true });
			const R = w.receiver.side;
			const preimage = internals(w.receiver.node).preimages.get(
				hash.toString('hex')
			)!;
			expect(sha256(preimage).equals(hash)).to.equal(true);
			requestExit(w.p.stores[R], w.p.id);
			const sent = w.p.link.sent.filter((m) => m.from === R).length;
			const m = w.receiver.manager;
			expect(m.fulfillHtlc(w.p.channelId, 0n, preimage).ok).to.equal(true);
			await w.settle();
			expect(ownOf(w, R)).to.deep.equal(['fulfill 0']);
			expect(
				(
					outboxOf(w.p.stores[R], w.p.id) as unknown as {
						ownResolutions: Map<string, { kind: string }>;
					}
				).ownResolutions.get('peer/0')?.kind
			).to.equal('fulfill');
			expect(m.fulfillHtlc(w.p.channelId, 0n, preimage).ok).to.equal(true);
			expect(m.failHtlc(w.p.channelId, 0n, REASON).error).to.equal(TWICE);
			const records = w.p.stores[R].readAssetSpliceJournal(w.p.id).records
				.length;
			const add = profileAdd(
				m,
				w.p.channelId,
				nextIdOf(w.p.stores[R], w.p.id),
				9,
				{
					cltvExpiry: w.tip() + 144
				}
			);
			expect(add.error).to.equal(EXIT);
			await w.settle();
			expect(
				w.p.stores[R].readAssetSpliceJournal(w.p.id).records.length
			).to.equal(records);
			expect(ownOf(w, R)).to.deep.equal(['fulfill 0']);
			expect(w.p.link.sent.filter((m2) => m2.from === R).length).to.equal(sent);
		});
	});

	it("X11. R's COMPLETED written, its fulfil throwing once, then crash(R): the start re-drive admits it; refused by S's host, R exits at E - 18 and R's claim on its exit takes that preimage", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			close = (): void => w.close();
			const R = w.receiver.side;
			refuseFulfilsOf(w, R);
			const stopped = stopFulfils(w.receiver.manager);
			const hash = await pay(w, 1);
			expect(stopped.thrown).to.be.greaterThan(0);
			expect(w.receiver.node.getPayment(hash)?.status).to.equal('COMPLETED');
			expect(ownOf(w, R)).to.deep.equal([]);
			await w.crash(R);
			expect(ownOf(w, R)).to.deep.equal(['fulfill 0']);
			const E = expiryOf(w, 0n);
			await w.jump(E - 19);
			expect(exits(w)).to.equal('S - R -');
			await w.jump(E - 18);
			expect(exits(w)).to.equal('S - R exit');
			const exit = Transaction.fromBuffer(
				w.p.stores[R].loadFinalDaemonOpening(w.p.id)!.exitToBroadcast!
			);
			const claims = claimsOfNode(w.receiver.node, w.p.channelId, exit, 1);
			const preimage = preimageOfHash(w, hash);
			// #2187 Step 6b (5.1): the received claim now carries its mark.
			const success = claims.filter(
				(c) =>
					c.received === true &&
					c.tx?.ins[0].witness.some((x) => x.equals(preimage))
			);
			expect(success).to.have.length(1);
			expect(exit.outs[success[0].outputIndex].value).to.equal(1100);
		});
	});

	it("X12 (4b NOTE-2). R decided A and B, neither fulfil admitted, stopped at A's E - 10 (B's E - 40): at start B's fulfil is admitted, A's is not; at a first block of A's E + 5, none", async () => {
		await withPaymentsSwitch(async () => {
			const c = await profileChainWorld(s, { generation: 5 });
			close = (): void => c.close();
			const { w, R } = c;
			refuseFulfilsOf(w, R);
			const stopped = stopFulfils(w.receiver.manager);
			await pay(w, 0);
			await pay(w, 1, { delta: 174 });
			const EA = expiryOf(w, 0n);
			expect(expiryOf(w, 1n)).to.equal(EA + 30);
			await c.advanceTo(EA - 10);
			expect(stopped.thrown).to.be.greaterThan(0);
			expect(ownOf(w, R)).to.deep.equal([]);
			// R stops at EA - 10; its chain comes back at EA + 5.
			c.book.tip = EA + 5;
			let atStart: string[] = [];
			await w.crash(R, {
				block: false,
				onBuilt: (): void => {
					atStart = ownOf(w, R);
				}
			});
			expect(atStart).to.deep.equal(['fulfill 1']);
			await w.settle();
			expect(ownOf(w, R)).to.deep.equal(['fulfill 1']);
		});
	});

	it("X13 (v1.1 SHOULD-4). S's fee round formed with R away, R holding S's HTLC: at E - 18 S drops its record; R back at E - 17: R's fail by time commits, and neither side exits", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			close = (): void => w.close();
			const S = w.sender.side;
			await pay(w, 0, { hold: true });
			const E = expiryOf(w, 0n);
			await w.jump(E - 20);
			// S's layout is lost, and R goes away.
			w.p.link.drop((m) => m.from === S);
			void (
				w.sender.manager as ChannelManager & {
					startAssetSpliceUpdate(id: Buffer, c: unknown[]): Promise<unknown>;
				}
			)
				.startAssetSpliceUpdate(w.p.channelId, [fee(400)])
				.catch(() => undefined);
			await w.settle();
			w.cut();
			w.p.link.clearRules();
			const dropped = (): number =>
				w.p.stores[S].readAssetSpliceJournal<{ kind: string }>(
					w.p.id
				).records.filter((r) => r.kind === 'asset-update-dropped').length;
			await w.jump(E - 19);
			expect(dropped()).to.equal(0);
			await w.jump(E - 18);
			expect(dropped()).to.equal(1);
			await w.jump(E - 17);
			await w.reconnect();
			await w.settle();
			expect(
				w.p.stores[S].assetSpliceUpdateHead(w.p.id).committed!.htlcs
			).to.deep.equal([]);
			for (const h of [E - 16, E + 6]) {
				await w.jump(h);
				expect(exits(w)).to.equal('S - R -');
			}
		});
	});
});

/** R's preimage of an invoice's hash. */
function preimageOfHash(w: IProfileNodePair, hash: Buffer): Buffer {
	return internals(w.receiver.node).preimages.get(hash.toString('hex'))!;
}
