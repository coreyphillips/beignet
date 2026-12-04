/**
 * #2187 Step 3a, contract section 11, going back (section 6): G1, this
 * build reads a journal with the records 3a writes.
 *
 * - World A: a version 2 round at height 1 (its `intent-v2` stages), the
 *   acceptor's version 2 intent at height 2 refused by the opener's host
 *   (`asset-update-refused`), and a dropped attempt with no record there
 *   (P1's): `remembered` skips them, the history, head, guard and claims
 *   read, and the next round at 2 commits.
 * - World B: the opener's version 2 intent at height 2 dropped when the
 *   pair is lost, its replacement held back by unverified funding: the
 *   opener's head is free, the acceptor's counts the standing record, and
 *   the replacement commits on the next block once the funding verifies.
 *
 * G2 runs outside the suite: with ASSET_PAYMENTS_G2_DIR set, each world
 * stops before its next round and hands its two stores, closed and in
 * place, to the earlier build's probe (the worker's going-back log); its
 * world.json there names them.
 */
import path from 'path';
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { assetOpeningOutputClaims } from '../../src/lightning/chain/asset-opening-claims';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import {
	paymentsHost,
	paymentsWorld,
	v2Add,
	withPaymentsSwitch,
	type PaymentsWorld
} from './helpers/asset-payments-round';

const snapshotTo = process.env.ASSET_PAYMENTS_G2_DIR;

/** What this build reads of side i's journal. */
function reads(w: PaymentsWorld, i: number): Record<string, unknown> {
	const d = w.f.devices[i];
	const history = assetUpdateHistory(d.store, w.id);
	const latest = history.latest!;
	let claims: string;
	try {
		claims = String(
			assetOpeningOutputClaims(
				{ storage: d.store, root: d.party.root },
				Buffer.from(w.id, 'hex'),
				Transaction.fromHex(latest.members[0].localCommitment),
				Buffer.from('0014' + 'ae'.repeat(20), 'hex'),
				1
			).length
		);
	} catch (e) {
		claims = 'threw ' + (e as Error).message;
	}
	return {
		states: history.states.size,
		latest: latest.height,
		head: w.headText(i),
		guard: w.guard(i),
		claims
	};
}

describe('Routed asset payments: going back, this build (#2187 Step 3a, section 11, G1)', function () {
	this.timeout(150000);
	let w: PaymentsWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it("G1 (A). intent-v2 stages, an acceptor's refused record and a dropped attempt: remembered skips them, the history, head, guard and claims read, and the next round runs", async () => {
		await withPaymentsSwitch(async () => {
			let refuse: string | undefined;
			w = await paymentsWorld({
				payments: [true, true],
				hosts: (i) =>
					paymentsHost(
						i,
						i === 0 ? { refuse: (): string | undefined => refuse } : {}
					)
			});
			expect(await w.pay(0, [v2Add(0n, 1), v2Add(1n, 2)])).to.equal('resolved');
			await w.drain();
			refuse = 'The opener host refuses';
			expect(await w.pay(1, [v2Add(0n, 3)])).to.equal('resolved');
			await w.drain();
			refuse = undefined;
			expect(w.records(1, 'asset-update-refused', 2)).to.have.length(1);
			for (const i of [0, 1])
				w.append(i, {
					kind: 'asset-update-dropped',
					height: '2',
					attempt: 'cd'.repeat(32)
				});
			for (const i of [0, 1]) {
				expect(w.stages(i, 1), 'side ' + i).to.include('intent-v2');
				expect(w.remembered(i, 2), 'side ' + i).to.equal(undefined);
				expect(reads(w, i), 'side ' + i).to.deep.equal({
					states: 1,
					latest: '1',
					head: 'next=2 inProgress=false',
					guard: 'splice allowed',
					claims: i === 0 ? '3' : '1'
				});
			}
			if (snapshotTo) return w.handOff(path.join(snapshotTo, 'A'));
			expect(await w.pay(1, [v2Add(0n, 4)]), 'the next round').to.equal(
				'resolved'
			);
			await w.drain();
			for (const i of [0, 1])
				expect(w.headText(i), 'side ' + i).to.equal('next=3 inProgress=false');
		});
	});

	it("G1 (B). the opener's dropped record at the next height: its head is free, the acceptor counts the standing record, and the replacement commits once the funding verifies", async () => {
		await withPaymentsSwitch(async () => {
			w = await paymentsWorld({ payments: [true, true] });
			expect(await w.pay(0, [v2Add(0n, 5)])).to.equal('resolved');
			await w.drain();
			w.dropPhases(1);
			expect(await w.pay(0, [v2Add(1n, 6)])).to.equal('resolved');
			await w.drain();
			w.payments.splice(0, 2, false, false);
			w.heights[0] = undefined;
			w.deliverAll();
			await w.reconnect();
			expect(w.records(0, 'asset-update-dropped', 2)).to.have.length(1);
			expect(w.remembered(0, 2)).to.equal(undefined);
			expect(w.headText(0)).to.equal('next=2 inProgress=false');
			expect(w.headText(1)).to.equal('next=2 inProgress=true');
			if (snapshotTo) return w.handOff(path.join(snapshotTo, 'B'));
			w.heights[0] = 600900;
			w.block(0);
			await w.drain();
			for (const i of [0, 1])
				expect(w.headText(i), 'side ' + i).to.equal('next=3 inProgress=false');
			expect(w.remembered(1, 2)!.changes).to.deep.equal([
				{
					kind: 'fee',
					feeratePerKw: w.store(0).assetSpliceUpdateHead(w.id).committed!
						.feerate
				}
			]);
		});
	});
});
