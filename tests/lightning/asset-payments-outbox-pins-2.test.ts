/**
 * #2187 Step 3b1: pins for the mutation checks' survivors that a case can
 * kill (engine/2187/step3/3b/3b1/mutants-<head>.log), between two channel
 * managers (helpers/conversion-managers.ts): the manager's predicate for a
 * channel of the profile, and the fulfil's preimage.
 */
import { expect } from 'chai';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { scratch } from './helpers/channel-type-pairs';
import {
	PAIR_HEIGHT,
	conversionPair,
	type IConversionPair
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	hashOf,
	preimageOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
	nextIdOf,
	outboxOf,
	profileAdd
} from './helpers/asset-payments-outbox';

function declare(p: IConversionPair): void {
	for (const h of p.dualFunding)
		(
			h as unknown as { assetSplicePaymentsVersion?: number }
		).assetSplicePaymentsVersion = 1;
}
const outboxRecords = (p: IConversionPair, i: 0 | 1): number =>
	p.stores[i]
		.readAssetSpliceJournal<{ kind: string }>(p.id)
		.records.filter((r) => r.kind === 'asset-update-outbox').length;
const known = (m: ChannelManager, hash: Buffer): boolean =>
	(
		m as unknown as { _knownPreimages: Map<string, Buffer> }
	)._knownPreimages.has(hash.toString('hex'));

describe("Routed asset payments: pins of the manager's branches (#2187 Step 3b1, the mutation checks)", function () {
	this.timeout(150000);
	const s = scratch('asset-payments-outbox-pins-2-');
	after(() => s.release());

	it('with the switch on, a host that does not declare the payments version, and a generation 4 asset wallet, keep the base answer', async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			const O = p.opener;
			const missing = `Channel not found: ${p.id}`;
			expect(
				profileAdd(p.managers[O], p.channelId, 0n, 1, {
					cltvExpiry: PAIR_HEIGHT + 400
				}).error
			).to.equal(missing);
			expect(outboxRecords(p, O)).to.equal(0);
			const old = await conversionPair(s, 'asset', {
				generations: [4, 4],
				payments: true
			});
			declare(old);
			expect(
				profileAdd(old.managers[old.opener], old.channelId, 0n, 1, {
					cltvExpiry: PAIR_HEIGHT + 400
				}).error
			).to.equal(`Channel not found: ${old.id}`);
		});
	});

	it('with the switch on and the version declared, a plain final channel takes the add in its own branch, not the outbox', async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'plain', { payments: true });
			declare(p);
			const O = p.opener;
			const r = profileAdd(p.managers[O], p.channelId, 0n, 1, {
				cltvExpiry: PAIR_HEIGHT + 400
			});
			expect(r.ok, r.error).to.equal(true);
			await settleLong(p);
		});
	});

	it("addHtlc's host record reaches the outbox record and the round", async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			declare(p);
			const O = p.opener;
			const record = Buffer.alloc(40, 0x5c);
			expect(
				profileAdd(p.managers[O], p.channelId, 0n, 3, {
					cltvExpiry: PAIR_HEIGHT + 400,
					hostRecord: record
				}).ok
			).to.equal(true);
			const [entry] = outboxOf(p.stores[O], p.id).entries;
			const change = entry.change as { hostRecord?: Buffer };
			expect(change.hostRecord?.toString('hex')).to.equal(
				record.toString('hex')
			);
			await settleLong(p);
			expect(p.stores[O].assetSpliceUpdateHead(p.id).nextLocalId).to.equal(1n);
		});
	});

	it('fulfillHtlc on a channel of the profile records the preimage before its admission', async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			declare(p);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			const id = nextIdOf(p.stores[A], p.id);
			expect(
				profileAdd(p.managers[A], p.channelId, id, 9, {
					cltvExpiry: PAIR_HEIGHT + 400
				}).ok
			).to.equal(true);
			await settleLong(p);
			expect(known(p.managers[O], hashOf(9))).to.equal(false);
			expect(
				p.managers[O].fulfillHtlc(p.channelId, id, preimageOf(9)).ok
			).to.equal(true);
			expect(known(p.managers[O], hashOf(9))).to.equal(true);
		});
	});
});
