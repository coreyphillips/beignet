/**
 * #2187 Step 3a, contract section 11, the pair, the switch and the
 * surface (section 1):
 *
 * - F1: with the switch on, generation 5 and 6 nodes with a complete
 *   payments host advertise 465 and never 464; the switch is read live;
 *   each missing condition advertises neither.
 * - F2: the pair is 464/465 inside the beignet block (the collision file's
 *   own block test moves in its own commit).
 * - F3: the switch is not exported; since #2187 Step 6d (section 12) it
 *   is on. Since #2226 `declared` holds `assetClose:v1`; `surfaces` ends with
 *   the version 2 round, then the conversion.
 * - F4: the transport's `payments` is true only with the switch on and 465
 *   on both inits (CM:1541-1561).
 */
import { expect } from 'chai';
import * as lightning from '../../src/lightning';
import * as channelBarrel from '../../src/lightning/channel';
import * as root from '../../src';
import { AUXILIARY_CHANNELS_API } from '../../src/lightning/channel/auxiliary-api';
import type { IAuxiliaryDualFunding } from '../../src/lightning/channel/asset-opening-provider';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import type { AssetSpliceUpdateTransport } from '../../src/lightning/channel/asset-splice-update-transport';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import {
	completeRecoveryHost,
	finalTestNode
} from './helpers/asset-conversion-node';
import { scratch } from './helpers/channel-type-pairs';
import { conversionPair } from './helpers/conversion-managers';
import {
	completePaymentsHost,
	initWith465,
	paramsOf,
	paymentsFeature,
	paymentsNegotiated,
	paymentsSwitch,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';

/** The recovery host of the stub node with the payments declaration and pre-check, less `omit`. */
const host = (
	omit: readonly string[] = [],
	extra: Record<string, unknown> = {}
): IAuxiliaryDualFunding => {
	const h: Record<string, unknown> = {
		...completeRecoveryHost(),
		assetSplicePaymentsVersion: 1,
		checkAssetUpdate: (): void => undefined,
		// #2187 Step 6d (section 5): required for bit 465.
		retireHtlcPayout: (): undefined => undefined,
		...extra
	};
	for (const key of omit) delete h[key];
	return h as unknown as IAuxiliaryDualFunding;
};
const valued = { valueIncomingHtlc: (): undefined => undefined };

/** Bits 464 and 465 of a node's live init, read again on each call. */
function bits(
	generation: 4 | 5 | 6,
	h: IAuxiliaryDualFunding,
	auxiliary: object = valued
): {
	has: () => [boolean, boolean];
	listed: () => number[];
	recovery: boolean;
	close: () => void;
} {
	const n = finalTestNode(generation, { host: h, auxiliary: { ...auxiliary } });
	const flags = (): FeatureFlags => n.node.getLocalFeatures();
	return {
		has: (): [boolean, boolean] => [flags().hasBit(464), flags().hasBit(465)],
		listed: (): number[] =>
			flags()
				.listSetBits()
				.filter((b) => b === 464 || b === 465),
		recovery: flags().hasBit(461),
		close: (): void => n.close()
	};
}

describe('Routed asset payments: the pair, the switch and the surface (#2187 Step 3a, section 11, F1 to F4)', function () {
	this.timeout(120000);

	it('F1. with the switch on, generation 5 and 6 nodes with a complete payments host advertise 465 and never 464; the switch is read live', async () => {
		await withPaymentsSwitch(() => {
			for (const g of [5, 6] as const) {
				const n = bits(g, host());
				try {
					expect(n.has(), 'generation ' + g).to.deep.equal([false, true]);
					expect(
						n.listed(),
						'generation ' + g + ' lists 465 only'
					).to.deep.equal([465]);
					paymentsSwitch().enabled = false;
					expect(
						n.has(),
						'generation ' + g + ' with the switch turned off'
					).to.deep.equal([false, false]);
					expect(n.listed(), 'and lists neither').to.deep.equal([]);
					paymentsSwitch().enabled = true;
					expect(n.has(), 'generation ' + g + ' with it back on').to.deep.equal(
						[false, true]
					);
				} finally {
					n.close();
				}
			}
			expect(completePaymentsHost(host()), 'the host is complete').to.equal(
				true
			);
		});
	});

	it('F1. each missing condition advertises neither: the switch off, generation 4, no version, no checkAssetUpdate, no valueIncomingHtlc, an incomplete recovery host', async () => {
		// #2187 Step 6d (section 12): the switch is on by default, so the
		// case turns it off itself to build and read the node.
		await withPaymentsSwitchOff(() => {
			const off = bits(6, host());
			try {
				expect(off.has(), 'the switch off when built').to.deep.equal([
					false,
					false
				]);
				expect(off.recovery, 'its recovery bit stays').to.equal(true);
			} finally {
				off.close();
			}
		});
		await withPaymentsSwitch(() => {
			const cases: [string, 4 | 5 | 6, IAuxiliaryDualFunding, object][] = [
				['generation 4', 4, host(), valued],
				['no version', 6, host(['assetSplicePaymentsVersion']), valued],
				['version 2', 6, host([], { assetSplicePaymentsVersion: 2 }), valued],
				['no checkAssetUpdate', 6, host(['checkAssetUpdate']), valued],
				['no valueIncomingHtlc', 6, host(), {}],
				['an incomplete recovery host', 6, host(['recoverHtlc']), valued]
			];
			for (const [label, g, h, aux] of cases) {
				const n = bits(g, h, aux);
				try {
					expect(n.has(), label).to.deep.equal([false, false]);
					expect(n.listed(), label + ', listed').to.deep.equal([]);
				} finally {
					n.close();
				}
				if (label !== 'no valueIncomingHtlc' && label !== 'generation 4')
					expect(completePaymentsHost(h), label + ': the host check').to.equal(
						false
					);
			}
		});
	});

	it('F2. the pair is 464/465, inside the 456-465 asset profile block, and no other feature sits on it', async () => {
		expect(paymentsFeature()).to.equal(464);
		const values = Object.values(Feature).filter(
			(v): v is number => typeof v === 'number'
		);
		expect(
			values.filter((v) => v === 464 || v === 465),
			'one feature on the pair'
		).to.deep.equal([464]);
		await withPaymentsSwitch(() => {
			const n = finalTestNode(6, { host: host(), auxiliary: valued });
			try {
				const listed = n.node.getLocalFeatures().listSetBits();
				expect(
					listed.filter((b) => b >= 456 && b <= 465),
					'the asset profile block of a node with every asset bit'
				).to.deep.equal([457, 459, 461, 463, 465]);
				expect(
					listed.filter((b) => b > 465 && b < 560),
					'nothing above the block up to 560'
				).to.deep.equal([]);
			} finally {
				n.close();
			}
		});
	});

	it('F3 (#2187 Step 6d, section 12; #2151 Step 8; #2226). the switch is on and no package barrel exports it; declared is assetClose:v1, frozen, and surfaces ends with assetSplicePayments:v1, then assetConversion:v1', () => {
		expect(paymentsSwitch().enabled).to.equal(true);
		for (const [name, barrel] of [
			['beignet', root],
			['beignet/lightning', lightning],
			['the channel barrel', channelBarrel]
		] as const)
			expect(Object.keys(barrel), name).to.not.include('assetSplicePayments');
		expect([...AUXILIARY_CHANNELS_API.declared]).to.deep.equal([
			'assetClose:v1'
		]);
		expect(Object.isFrozen(AUXILIARY_CHANNELS_API.declared)).to.equal(true);
		const surfaces = AUXILIARY_CHANNELS_API.surfaces as readonly string[];
		expect(surfaces.slice(-2)).to.deep.equal([
			'assetSplicePayments:v1',
			'assetConversion:v1'
		]);
		expect(
			surfaces.filter((x) => x === 'assetSplicePayments:v1')
		).to.have.length(1);
	});

	it('F4. the negotiation: true only with the switch on and 465 on both inits', async () => {
		const both = [initWith465(), initWith465()];
		// #2187 Step 6d (section 12): the switch is on by default, so the
		// case turns it off itself for the off reading.
		await withPaymentsSwitchOff(() => {
			expect(paymentsNegotiated(both[0], both[1]), 'switch off').to.equal(
				false
			);
		});
		await withPaymentsSwitch(() => {
			expect(paymentsNegotiated(both[0], both[1]), 'switch on, both').to.equal(
				true
			);
			expect(
				paymentsNegotiated(both[0], FeatureFlags.empty()),
				'the peer lacks 465'
			).to.equal(false);
			expect(
				paymentsNegotiated(FeatureFlags.empty(), both[1]),
				'this side lacks 465'
			).to.equal(false);
			expect(paymentsNegotiated(both[0], undefined), 'no peer init').to.equal(
				false
			);
			const compulsory = FeatureFlags.empty();
			compulsory.setBit(464);
			expect(
				paymentsNegotiated(compulsory, both[1]),
				'the even bit counts'
			).to.equal(true);
		});
	});

	describe('F4 on a generation 5 pair of managers', function () {
		this.timeout(120000);
		const s = scratch('asset-payments-pair-');
		after(() => s.release());

		it("F4. the transport's Params.payments follows the switch and both live inits (CM:1541-1561)", async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [5, 5],
				payments: true
			});
			const transport = (m: ChannelManager): AssetSpliceUpdateTransport =>
				(m as unknown as { assetUpdates: AssetSpliceUpdateTransport })
					.assetUpdates;
			const payments = (i: 0 | 1): boolean | undefined =>
				paramsOf(transport(p.managers[i]), p.id)?.payments;
			// #2187 Step 6d (section 12): the switch is on by default, so the
			// case turns it off itself for the off reading.
			await withPaymentsSwitchOff(() => {
				expect([payments(0), payments(1)], 'the switch off').to.deep.equal([
					false,
					false
				]);
			});
			await withPaymentsSwitch(() => {
				expect([payments(0), payments(1)], 'the switch on').to.deep.equal([
					true,
					true
				]);
				p.inits[1].clearBit(465);
				expect(
					[payments(0), payments(1)],
					"side 1's init without 465"
				).to.deep.equal([false, false]);
				p.inits[1].setBit(465);
				p.inits[0].clearBit(465);
				expect(
					[payments(0), payments(1)],
					"side 0's init without 465"
				).to.deep.equal([false, false]);
				p.inits[0].setBit(465);
				expect([payments(0), payments(1)], 'both again').to.deep.equal([
					true,
					true
				]);
			});
		});
	});
});
