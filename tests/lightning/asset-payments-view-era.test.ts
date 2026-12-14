/**
 * #2187 Step 4a, contract section 17 with v1.1 SHOULD-4: V1's and U1's
 * halves in the asset era a conversion made (6c: `lockRun(s, 'plain', {
 * payments: true })` and `adoptBoth(r)`, as
 * asset-payments-delivery-managers.test.ts), on two managers.
 *
 * - V1 and U1 (6c): the manager's info answers in the era, its next HTLC id
 *   continuing from the seed's nextLocalId, and the host's outcomes carry
 *   the removed HTLC's allocations, with no state.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import type { IConversionPair } from './helpers/conversion-managers';
import { adoptBoth, lockRun } from './helpers/conversion-lock';
import { settleLong } from './helpers/conversion-two-exits';
import {
	ASSET,
	hashOf,
	preimageOf,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { nextIdOf, profileAdd } from './helpers/asset-payments-outbox';
import { profileInfoOf } from './helpers/asset-payments-node';
import { currentAssetRecord } from '../../src/lightning/storage/asset-update-history';
import type { IFinalAssetSeed } from '../../src/lightning/storage/final-channel-type';

const TWO = [
	{ assetId: ASSET, units: 7n },
	{ assetId: '4d'.repeat(32), units: 2n }
];
const ok = { ok: true, actions: [] };
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);
const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x));
function declare(p: IConversionPair): void {
	for (const h of p.dualFunding)
		(
			h as unknown as { assetSplicePaymentsVersion?: number }
		).assetSplicePaymentsVersion = 1;
}
const tipOf = (p: IConversionPair, i: 0 | 1): number =>
	(p.managers[i] as unknown as { _currentBlockHeight: number })
		._currentBlockHeight;

describe('Routed asset payments: the view and the outcomes in a conversion-made asset era (#2187 Step 4a, section 17, V1 and U1 at 6c)', function () {
	this.timeout(60000);
	const s = scratch('asset-payments-view-era-');
	after(() => s.release());

	it("V1 and U1 (6c). the info answers in the era with the seed's next HTLC id, and the host's outcomes carry the allocations, with no state", async () => {
		await withPaymentsSwitch(async () => {
			const r = await lockRun(s, 'plain', { payments: true });
			await adoptBoth(r);
			const p = r.p;
			declare(p);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			for (const i of [O, A]) {
				const seed = currentAssetRecord(p.stores[i], p.id)!
					.seed as IFinalAssetSeed;
				const info = profileInfoOf(p.managers[i], p.channelId)!;
				expect(info.kind).to.equal('profile');
				expect(info).to.not.have.property('localAssetBalance');
				expect(info.nextLocalHtlcId).to.equal(BigInt(seed.nextLocalId));
				expect(info.nextLocalHtlcId).to.equal(nextIdOf(p.stores[i], p.id));
			}
			const told: Record<string, unknown>[][] = [[], []];
			for (const i of [0, 1] as const)
				(
					p.managers[i] as unknown as {
						config: { auxiliaryChannels: Record<string, unknown> };
					}
				).config.auxiliaryChannels.onHtlcResolved = (
					c: Record<string, unknown>
				): void => {
					told[i].push(c);
				};
			const id = nextIdOf(p.stores[O], p.id);
			expect(
				profileAdd(p.managers[O], p.channelId, id, 1, {
					cltvExpiry: tipOf(p, O) + 400,
					allocations: TWO
				})
			).to.deep.equal(ok);
			await settleLong(p);
			expect(
				profileInfoOf(p.managers[O], p.channelId)!.nextLocalHtlcId
			).to.equal(id + 1n);
			expect(
				json(
					profileInfoOf(p.managers[A], p.channelId)!.htlcs.map((h) => [
						h.direction,
						h.htlcId,
						h.auxiliaryAmount,
						h.allocations
					])
				)
			).to.equal(json([['received', id, 9n, TWO]]));
			expect(
				p.managers[A].fulfillHtlc(p.channelId, id, preimageOf(1))
			).to.deep.equal(ok);
			await settleLong(p);
			const text = (c: Record<string, unknown>): string =>
				`${String(c.outcome)} ${String(c.direction)} ${String(
					c.htlcId
				)} ${String(c.auxiliaryAmount)} ${json(c.allocations)} ${hex8(
					c.paymentHash as Buffer
				)} ${'state' in c ? 'state' : 'no state'}`;
			expect(told[O].map(text)).to.deep.equal([
				`fulfilled OFFERED ${id} 9 ${json(TWO)} ${hex8(hashOf(1))} no state`
			]);
			expect(told[A].map(text)).to.deep.equal([
				`fulfilled RECEIVED ${id} 9 ${json(TWO)} ${hex8(hashOf(1))} no state`
			]);
		});
	});
});
