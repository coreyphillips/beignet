/**
 * #2187 Step 6d, contract section 11 with v1.1: the checks list's gaps
 * (section 18), each a line of the note's "Checks before the switch turns
 * on" with no case before. Each pins behaviour that stands at the base
 * (pin, green at base), with the failing counterpart named as its control.
 *
 * - R1c (5, red at base): S's add round secured without R's revocation
 *   (R's revoke_and_ack dropped), then `crash()` of S: the reestablish
 *   replays the round, both heads are free, S's committed state lists the
 *   add and R holds the HTLC. At the base S's replay of its own
 *   revocation is refused "Conflicting asset update replay" (its
 *   `local-revoke` stage), so R's revocation is never taken and S's round
 *   stays in progress, after a cut as after a crash.
 * - R2c (6, pin, green at base; control: the asked counts before the
 *   crash): R holds a set part (2,500 of 5,000) and a held hold invoice's
 *   HTLC, then `crash()` of R: at the reconnect the set part is dispatched
 *   again and the hold kept held; the hold settles and the second part
 *   completes the set, both COMPLETED at S.
 * - Q1 (5, pin, green at base; control: the next send once the window is
 *   over): a part sent while a conversion keeps the channel quiet throws
 *   ASSET_HTLC_NOT_ADMITTED with the conversion's text; no outbox record
 *   or id is written, and the record leaves the part (FAILED). The node
 *   world has no conversion host, so the window is the conversion
 *   transport's `quiet` read answering true, as a live attempt makes it.
 * - X1 (6, pin, green at base; control: the fault line and the signer's
 *   second call): the origin's round signing throws once: the fault is
 *   reported once, and the admitted add commits under its id when the
 *   round is driven again, with one intent at its height.
 *
 * K21 is in asset-payments-gaps-2.test.ts.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	hashOf,
	v2Add,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
	nextIdOf,
	outboxOf,
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import {
	attempt,
	internals,
	payInvoice,
	paymentText,
	profileNodePair,
	profileNodeWorld,
	sendProfile,
	type IProfileNodePair,
	type IProfileNodeWorld
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import type { IPaymentInfo } from '../../src/lightning/node/types';

const REVOKE_AND_ACK = 133;
const CONVERSION_HELD = 'A conversion of this channel is in progress';
const NOT_ADMITTED = (reason: string): string =>
	`ASSET_HTLC_NOT_ADMITTED The channel did not take the HTLC: ${reason}. Nothing of it was sent`;
const SIGNER_FAULT = 'test: the signer faults once';

type Node = IProfileNodePair['receiver']['node'];
const paymentOf = (node: Node, hash: Buffer): IPaymentInfo | undefined =>
	internals(node).payments.get(hash.toString('hex'));
const heldOf = (node: Node): Map<string, unknown[]> =>
	(node as unknown as { heldHtlcs: Map<string, unknown[]> }).heldHtlcs;
/** Journal records of `kind` on a store. */
const recordsOf = (store: SqliteStorage, id: string, kind: string): number =>
	store
		.readAssetSpliceJournal<{ kind: string }>(id)
		.records.filter((r) => r.kind === kind).length;
/** A store's head as text. */
const headOf = (store: SqliteStorage, id: string): string => {
	const h = store.assetSpliceUpdateHead(id);
	return `next=${h.nextNumber} inProgress=${!!h.inProgress}`;
};
/** Side i's own HTLC ids in its committed state. */
const ownCommitted = (w: IOutboxWorld, i: number): string[] =>
	(w.head(i).committed?.htlcs ?? [])
		.filter((h) => h.offeredBy === 'local')
		.map((h) => h.id);

describe("Routed asset payments: the checks list's gaps (#2187 Step 6d, section 11 with v1.1, R1c, R2c, Q1, X1)", function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-gaps-');
	let w: IProfileNodePair | undefined;
	let one: IProfileNodeWorld | undefined;
	let o: IOutboxWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
		one?.close();
		one = undefined;
		o?.close();
		o = undefined;
		s.release();
	});

	it("R1c (5, red at base: the replay's gap). S's add round secured without R's revocation, then crash() of S: the reestablish replays it, both heads free, the add committed and held at R", async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 5 });
			const S = w.sender.side,
				R = w.receiver.side;
			w.p.link.drop((m) => m.from === R && m.type === REVOKE_AND_ACK);
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'gaps r1c',
				hold: true
			});
			expect(payInvoice(w, inv).status).to.equal('PENDING');
			await w.settle();
			const h = w.p.stores[S].assetSpliceUpdateHead(w.p.id);
			expect(h.inProgress, "S's round in progress").to.not.equal(undefined);
			const at = h.inProgress!.stateNumber;
			const stages = assetUpdateHistory(w.p.stores[S], w.p.id).stages;
			expect(
				[stages.has(at + '/local-revoke'), stages.has(at + '/peer-revoke')],
				"S's revocation on disk, R's not"
			).to.deep.equal([true, false]);
			w.p.link.clearRules();
			await w.crash(S);
			await w.settle();
			expect(
				assetUpdateHistory(w.p.stores[S], w.p.id).stages.has(
					at + '/peer-revoke'
				),
				"R's revocation replayed"
			).to.equal(true);
			expect([
				headOf(w.p.stores[S], w.p.id),
				headOf(w.p.stores[R], w.p.id)
			]).to.deep.equal([
				`next=${at + 1n} inProgress=false`,
				`next=${at + 1n} inProgress=false`
			]);
			expect(
				(
					w.p.stores[S].assetSpliceUpdateHead(w.p.id).committed?.htlcs ?? []
				).map((x) => `${x.offeredBy} ${x.id}`)
			).to.deep.equal(['local 0']);
			expect(
				heldOf(w.receiver.node).has(inv.paymentHash.toString('hex')),
				'held at R'
			).to.equal(true);
			expect(w.receiver.node.settleHeldHtlc(inv.paymentHash)).to.equal(true);
			await w.settle();
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
		});
	});

	it('R2c (6, pin, green at base; control: the asked counts before the crash). a set part and a held hold, then crash() of R: the set part is dispatched again at the reconnect and the hold kept held; both complete', async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, {
				generation: 6,
				auxiliary: { sendInParts: true }
			});
			const R = w.receiver.side;
			const set = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'gaps r2c set'
			});
			const hold = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'gaps r2c hold',
				hold: true
			});
			expect(
				payInvoice(w, set, { amountMsat: 2_500n, totalMsat: 5_000n }).status
			).to.equal('PENDING');
			await w.settle();
			expect(payInvoice(w, hold).status).to.equal('PENDING');
			await w.settle();
			const holdHex = hold.paymentHash.toString('hex');
			expect(heldOf(w.receiver.node).has(holdHex), 'held').to.equal(true);
			const asked = w.asked[R].length;
			expect(asked, 'the part and the hold asked').to.equal(2);
			await w.crash(R);
			await w.settle();
			expect(
				w.asked[R].length,
				'the set part dispatched again at the reconnect'
			).to.equal(asked + 1);
			expect(
				heldOf(w.receiver.node).has(holdHex),
				'the hold kept held'
			).to.equal(true);
			expect(w.receiver.node.settleHeldHtlc(hold.paymentHash)).to.equal(true);
			await w.settle();
			expect(
				payInvoice(w, set, { amountMsat: 2_500n, totalMsat: 5_000n }).status
			).to.equal('PENDING');
			await w.settle();
			await w.settle();
			expect([
				paymentOf(w.sender.node, set.paymentHash)?.status,
				paymentOf(w.sender.node, hold.paymentHash)?.status
			]).to.deep.equal(['COMPLETED', 'COMPLETED']);
			expect(w.received[R]).to.have.length(2);
		});
	});

	it("Q1 (5, pin, green at base; control: the next send once the window is over). a part sent while a conversion keeps the channel quiet throws ASSET_HTLC_NOT_ADMITTED with the conversion's text; no outbox record or id is written", async () => {
		await withPaymentsSwitch(async () => {
			one = await profileNodeWorld(s, {
				generation: 5,
				auxiliary: { sendInParts: true }
			});
			const x = one;
			const store = x.store(x.N);
			const writes = recordsOf(store, x.p.id, 'asset-update-outbox');
			// The node world has no conversion host of its own (a start is
			// refused "Asset conversion is not offered by this node"), so the
			// window is the conversion transport's own read answering quiet,
			// as a live attempt holding the record makes it.
			const conversion = (
				x.manager as unknown as {
					assetConversion: { quiet(id: string): boolean };
				}
			).assetConversion;
			const quiet = conversion.quiet.bind(conversion);
			conversion.quiet = (id: string): boolean => id === x.p.id || quiet(id);
			expect(
				attempt(() =>
					sendProfile(x, 1, {
						amountMsat: 5_000n,
						totalMsat: 5_000n,
						secret: Buffer.alloc(32, 9)
					})
				)
			).to.equal(NOT_ADMITTED(CONVERSION_HELD));
			expect(recordsOf(store, x.p.id, 'asset-update-outbox')).to.equal(writes);
			expect(outboxOf(store, x.p.id).adds).to.deep.equal([]);
			expect(nextIdOf(store, x.p.id)).to.equal(0n);
			expect(paymentText(x, 1)).to.equal('FAILED mapped=[]');
			expect(
				internals(x.node).payments.get(hashOf(1).toString('hex'))?.failureReason
			).to.equal(CONVERSION_HELD);
			// The control: the window over, the next send takes the same id.
			conversion.quiet = quiet;
			expect(
				attempt(() =>
					sendProfile(x, 2, {
						amountMsat: 5_000n,
						totalMsat: 5_000n,
						secret: Buffer.alloc(32, 9)
					})
				)
			).to.equal('returned PENDING');
			expect(paymentText(x, 2)).to.equal('PENDING mapped=[offered-0]');
		});
	});

	it("X1 (6, pin, green at base; control: the fault line and the signer's second call). the origin's round signing throws once: the admitted add commits under its id when the round is driven again", async () => {
		await withPaymentsSwitch(async () => {
			o = await outboxWorld({ generation: 6, payments: [true, true] });
			const host = o.hosts[0];
			const sign = host.signAssetUpdateViews.bind(host);
			let calls = 0;
			host.signAssetUpdateViews = async (round): Promise<Buffer> => {
				if (calls++ === 0) throw new Error(SIGNER_FAULT);
				return sign(round);
			};
			const add = v2Add(0n, 1, undefined, { amountMsat: 1_000_000n });
			expect(o.admit(0, add, 0n)).to.deep.equal({ ok: true });
			await o.drain();
			expect(o.errors[0], 'the fault reported once').to.deep.equal([
				'Error: ' + SIGNER_FAULT
			]);
			expect(calls, 'the signer asked again').to.be.above(1);
			expect(ownCommitted(o, 0), 'committed under its id').to.deep.equal(['0']);
			expect(o.queued(0)).to.deep.equal([]);
			expect(o.nextId(0)).to.equal(1n);
			expect(
				o
					.records(0, 'asset-update-peer')
					.map((r) => String((r as unknown as { height: string }).height)),
				'one intent, at the first height'
			).to.deep.equal(['1']);
			expect([o.headText(0), o.headText(1)]).to.deep.equal([
				'next=2 inProgress=false',
				'next=2 inProgress=false'
			]);
		});
	});
});
