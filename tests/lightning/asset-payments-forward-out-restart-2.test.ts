/**
 * #2187 Step 5a, contract section 16 with v1.1: restarts and store faults
 * with a forward from the lane F out over an asset channel of the private
 * splice profile in flight (helpers/asset-payments-forward.ts).
 *
 * - R5: a restart with the forward in flight: the rows and links reload,
 *   and C's later fulfil settles F and writes the history row from the
 *   row's terms.
 * - R6 (v1.1 MUST-4): the preimage of C's fulfil missed the disk and F's
 *   settle waited; after a restart the owed pass reads the outgoing end
 *   fulfilled, commits its preimage and settles F, never failing it.
 * - R7 (v1.1 MUST-5): a link with no row, and C's fulfil of it, then a
 *   second forward's fulfil in a later round: both inbounds settle.
 * - G3 (v1.1 MUST-3): the rows' writes throwing for one block, with a row
 *   to close and an end to tell: the owed pass still settles a forward
 *   whose preimage is held and scanForwardTimeouts still runs, P9 logged;
 *   a restart with the rows' scan throwing starts, and a forward out over
 *   the profile is then refused P7.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	hashOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	QUOTE,
	endText,
	offeredEndOf,
	profileForwardWorld,
	rowsApiOf,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { ChannelState } from '../../src/lightning/channel/types';

const P7 = 'the terms of the forward could not be kept; nothing was offered';
const P9 = 'asset_forward_row_failed';
const TCF = 0x1000 | 7;

const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		typeof x === 'bigint'
			? String(x)
			: x && x.type === 'Buffer'
			? 'buf:' + Buffer.from(x.data).toString('hex')
			: x
	);
const plain = (v: unknown): unknown => JSON.parse(json(v));
const hex = (b: Buffer): string => b.toString('hex');
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const nodeB = (
	w: IProfileForwardWorld
): Record<string, (...a: unknown[]) => unknown> =>
	internals(w.B.node) as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;

/** One forward from the lane by a quote to C's invoice. */
async function forward(
	w: IProfileForwardWorld,
	o: { hold?: boolean } = {}
): Promise<{ paymentHash: Buffer; paymentSecret: Buffer }> {
	const inv = w.invoice(o);
	w.lane.add({ scid: QUOTE, hash: inv.paymentHash, secret: inv.paymentSecret });
	await w.settle();
	await w.settle();
	return inv;
}

describe('Routed asset payments: restarts and store faults with a forward out over a channel of the private splice profile (#2187 Step 5a, section 16 with v1.1, R5 to R7 and G3)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-forward-out-restart-2-');
	afterEach(() => s.release());

	it("R5. a restart with the forward in flight: the rows and links reload; C's later fulfil settles F and writes the history row from the row's terms", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const k = w.nextId();
			const inv = await forward(w, { hold: true });
			expect(w.links()).to.deep.equal([`offered-${k} <- F:0`]);
			await w.restart();
			expect(w.links()).to.deep.equal([`offered-${k} <- F:0`]);
			expect(w.rows().map((r) => r.row.out?.htlcId)).to.deep.equal([String(k)]);
			expect(w.C.node.settleHeldHtlc(inv.paymentHash)).to.equal(true);
			await w.settle();
			await w.settle();
			expect(w.lane.fulfilled.length).to.equal(1);
			const [row] = w.history();
			expect(
				plain({
					amountInMsat: row.amountInMsat,
					amountOutMsat: row.amountOutMsat,
					outAuxiliaryAmount: row.outAuxiliaryAmount,
					outWireAmountMsat: row.outWireAmountMsat,
					outAllocations: row.outAllocations,
					nextHopScid: row.nextHopScid
				})
			).to.deep.equal(
				plain({
					amountInMsat: 6_000n,
					amountOutMsat: 5_000n,
					outAuxiliaryAmount: 7n,
					outWireAmountMsat: 1_000_000n,
					outAllocations: [{ assetId: ASSET, units: 7n }],
					nextHopScid: hex(QUOTE)
				})
			);
			w.close();
		});
	});

	it("R6 (v1.1 MUST-4). C's fulfil delivered with its preimage refused by the disk and F's settle waiting: after a restart the owed pass reads it fulfilled, commits the preimage and settles F, never failing it", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const k = w.nextId();
			w.lane.state = ChannelState.AWAITING_REESTABLISH;
			const node = nodeB(w);
			const commit = node.commitMutations.bind(w.B.node);
			let refused = 0;
			node.commitMutations = (label: unknown, ...a: unknown[]): unknown => {
				if (label === 'savePreimage' && refused === 0) {
					refused++;
					return false;
				}
				return commit(label, ...a);
			};
			const inv = await forward(w);
			expect(refused).to.equal(1);
			expect(w.lane.fulfilled).to.deep.equal([]);
			expect(w.lane.failed).to.deep.equal([]);
			expect(w.B.store.loadPreimage(hex(inv.paymentHash))).to.equal(null);
			const preimage = internals(w.C.node).preimages.get(hex(inv.paymentHash))!;
			expect(
				endText(offeredEndOf(w.B.manager, w.p.channelId, k, inv.paymentHash))
			).to.equal(`fulfilled ${hex8(preimage)}`);
			delete node.commitMutations;
			// At the restore the node holds no preimage of the hash, and the
			// leg does not read failed; the test chain's header, held until
			// then, runs the owed pass, which reads the round's fulfil.
			let atBuilt = '';
			await w.restart({
				block: false,
				onBuilt: (built): void => {
					const n = internals(built) as unknown as Record<
						string,
						(...a: unknown[]) => unknown
					>;
					atBuilt = [
						internals(built).preimages.has(hex(inv.paymentHash)),
						n.isOutgoingLegTerminallyFailed(
							`${w.p.id}:offered-${k}`,
							inv.paymentHash
						)
					].join(' ');
				}
			});
			expect(atBuilt).to.equal('false false');
			// The preimage is committed by the owed pass; F waits for its channel.
			expect(
				w.B.store.loadPreimage(hex(inv.paymentHash))?.equals(preimage)
			).to.equal(true);
			expect(w.lane.fulfilled).to.deep.equal([]);
			expect(w.lane.failed).to.deep.equal([]);
			w.lane.state = ChannelState.NORMAL;
			await w.block();
			expect(w.lane.fulfilled).to.deep.equal([`0 ${hex8(preimage)}`]);
			expect(w.lane.failed).to.deep.equal([]);
			expect(
				w.B.store.loadPreimage(hex(inv.paymentHash))?.equals(preimage)
			).to.equal(true);
			await w.block();
			expect(w.lane.failed).to.deep.equal([]);
			w.close();
		});
	});

	it("R7 (v1.1 MUST-5). a link with no row (its key deleted by hand) and C's fulfil of it, then a second forward's fulfil in a later round: both inbounds settle", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			const one = await forward(w, { hold: true });
			const two = await forward(w, { hold: true });
			expect(w.links().length).to.equal(2);
			w.B.store.deleteMetadata(`asset_forward:row:${hex(w.lane.id)}:0`);
			await w.restart();
			expect(w.rows().map((r) => r.key)).to.deep.equal([
				`asset_forward:row:${hex(w.lane.id)}:1`
			]);
			expect(w.C.node.settleHeldHtlc(one.paymentHash)).to.equal(true);
			await w.settle();
			await w.settle();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(w.C.node.settleHeldHtlc(two.paymentHash)).to.equal(true);
			await w.settle();
			await w.settle();
			expect(w.lane.fulfilled.length).to.equal(2);
			expect(w.lane.failed).to.deep.equal([]);
			expect(w.links()).to.deep.equal([]);
			// A forward with no row writes no history row (a limit).
			expect(w.history().length).to.equal(1);
			w.close();
		});
	});

	it("G3 (v1.1 MUST-3). the rows' writes throw for one block with a row to close and an end to tell: the owed pass settles the forward whose preimage is held, scanForwardTimeouts runs, P9 logged; a restart with the rows' scan throwing starts, and the profile alias is then refused P7", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileForwardWorld(s, { generation: 5 });
			// A forward whose preimage is held, its inbound's settle waiting.
			w.lane.state = ChannelState.AWAITING_REESTABLISH;
			await forward(w);
			expect(w.lane.fulfilled).to.deep.equal([]);
			expect(w.links()).to.deep.equal(['offered-0 <- F:0']);
			// An end to tell: a refusal while the host's hook throws.
			w.endsDown.value = true;
			w.answer.terms = (r): unknown => w.terms(r, { wireAmountMsat: 0n });
			w.lane.add({ scid: QUOTE, hash: hashOf(50) });
			await w.settle();
			w.answer.terms = (r): unknown => w.terms(r);
			w.endsDown.value = false;
			// A row to close: its out at an id never written, with no link.
			rowsApiOf(w).put({
				id: `${hex(w.lane.id)}:9`,
				state: 'open',
				paymentHash: hashOf(51),
				inChannelId: Buffer.from(w.lane.id),
				inHtlcId: 9n,
				out: {
					channelId: Buffer.from(w.p.channelId),
					htlcId: 40n,
					shortChannelId: Buffer.from(QUOTE),
					amountToForwardMsat: 5_000n,
					incomingValueMsat: 6_000n,
					wireAmountMsat: 1_000_000n,
					allocations: [{ assetId: ASSET, units: 7n }]
				}
			});
			expect(w.rows().length).to.equal(3);
			// The rows' writes throw for one block.
			const store = w.B.store as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const kept = ['saveMetadata', 'deleteMetadata'].map(
				(name): [string, (...a: unknown[]) => unknown] => [name, store[name]]
			);
			for (const [name, f] of kept) {
				const call = f.bind(w.B.store);
				store[name] = (key: unknown, ...a: unknown[]): unknown => {
					if (String(key).startsWith('asset_forward:'))
						throw new Error('store down');
					return call(key, ...a);
				};
			}
			const node = nodeB(w);
			const scan = node.scanForwardTimeouts.bind(w.B.node);
			let scans = 0;
			node.scanForwardTimeouts = (...a: unknown[]): unknown => {
				scans++;
				return scan(...a);
			};
			w.lane.state = ChannelState.NORMAL;
			const n0 = w.logs.length;
			await w.block();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(scans).to.equal(1);
			const failed = w.logs
				.slice(n0)
				.filter((l) => l.action === P9)
				.map((l) => [typeof l.data.row, l.data.error]);
			expect(failed.length).to.be.greaterThan(0);
			for (const f of failed) expect(f).to.deep.equal(['string', 'store down']);
			expect(w.rows().length).to.be.greaterThan(0);
			for (const [name] of kept) delete store[name];
			await w.block();
			await w.block();
			expect(w.rows()).to.deep.equal([]);
			// A restart with the rows' scan throwing.
			const scanRows = store.loadMetadataByPrefix.bind(w.B.store);
			store.loadMetadataByPrefix = (prefix: unknown): unknown => {
				if (String(prefix).startsWith('asset_forward'))
					throw new Error('store down');
				return scanRows(prefix);
			};
			const n1 = w.logs.length;
			await w.restart();
			expect(
				w.logs
					.slice(n1)
					.filter((l) => l.action === 'ledger_corrupt_row')
					.map((l) => l.data.key)
			).to.deep.equal(['asset_forward']);
			const asked = w.asks.length;
			const n2 = w.logs.length;
			w.lane.add({ scid: w.alias(), hash: hashOf(52) });
			await w.settle();
			expect(
				w.logs
					.slice(n2)
					.filter((l) => l.action === 'asset_forward_declined')
					.map((l) => l.data.reason)
			).to.deep.equal([P7]);
			expect(w.lane.failed[w.lane.failed.length - 1]).to.equal(
				`${w.lane.next - 1n} origin 0 code ${TCF}`
			);
			expect(w.asks.length).to.equal(asked);
			delete store.loadMetadataByPrefix;
			w.close();
		});
	});
});
