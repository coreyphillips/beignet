/**
 * The host's `claimCoins`, asked by the node of a wallet with a channel that
 * holds assets, on the test chain: when it is asked, what an answer that does
 * not read changes, and that what it names refuses no payment.
 */
import { expect } from 'chai';
import { AUXILIARY_CHANNELS_API } from '../../src/lightning/channel/auxiliary-api';
import { scratch } from './helpers/channel-type-pairs';
import {
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	heldWorld,
	rule,
	type IHeldWorld
} from './helpers/asset-payments-held';

interface IHost {
	claimCoins?: () => unknown;
}
interface IWithHost {
	auxiliaryChannels: IHost;
	getFinalSponsorStatus(): { needed: number; ready: number; shortfall: number };
}

describe('The coins that a host wants kept for claims: what the node asks it', function () {
	this.timeout(60_000);
	withAssetOpens();
	const s = scratch('claim-coins-host-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	const nodeOf = (): IWithHost => c!.node(c!.R) as unknown as IWithHost;
	const block = (): Promise<unknown> => c!.advanceTo(c!.book.tip + 1);
	const kept = (): number[] => {
		const { wallet } = c!.wallet[c!.R];
		return wallet.listUtxos!()
			.filter(({ tx_hash, tx_pos }) => wallet.isUtxoFrozen!(tx_hash, tx_pos))
			.map(({ value }) => value)
			.sort((a, b) => a - b);
	};
	const faults = (): string[] =>
		c!.w.nodeErrors[c!.R].filter((line) => /claimCoins/.test(line));
	const world = async (claimCoins?: () => unknown): Promise<void> => {
		c = await heldWorld(s, {
			generation: 5,
			coins: { R: [6_000, 9_000, 20_000, 50_000] }
		});
		if (claimCoins) nodeOf().auxiliaryChannels.claimCoins = claimCoins;
	};

	it('says that it asks', () => {
		expect(AUXILIARY_CHANNELS_API.surfaces).to.include('claimCoins');
	});

	it('is asked at each block, and what it names refuses no payment', async () => {
		await withPaymentsSwitch(async () => {
			let count = 2;
			await world(() => ({ count, mostSatoshis: 20_000n }));
			await block();
			expect(kept()).to.deep.equal([6_000, 9_000]);
			expect(rule(c!, c!.R)).to.deep.include({
				spends: 0,
				toCome: { count: 2, mostSatoshis: 20_000n }
			});
			count = 9;
			await block();
			expect(kept()).to.deep.equal([6_000, 9_000, 20_000]);
			expect(nodeOf().getFinalSponsorStatus()).to.deep.include({
				needed: 0,
				ready: 4,
				shortfall: 0
			});
		});
	});

	it('names none with undefined', async () => {
		await withPaymentsSwitch(async () => {
			let named: unknown = { count: 2, mostSatoshis: 20_000n };
			await world(() => named);
			await block();
			expect(kept()).to.have.length(2);
			named = undefined;
			await block();
			expect(kept()).to.deep.equal([]);
			expect(rule(c!, c!.R)!).to.have.property('toCome');
			expect(faults()).to.deep.equal([]);
		});
	});

	it('leaves its last answer standing where it throws or answers what does not read, and the node says so once', async () => {
		await withPaymentsSwitch(async () => {
			let ask = (): unknown => ({ count: 2, mostSatoshis: 20_000n });
			await world(() => ask());
			await block();
			for (const wrong of [
				(): never => {
					throw new Error('claimCoins: the store is closed');
				},
				(): unknown => null,
				(): unknown => ({ count: 1.5, mostSatoshis: 20_000n }),
				(): unknown => ({ count: -1, mostSatoshis: 20_000n }),
				(): unknown => ({ count: 1, mostSatoshis: 20_000 }),
				(): unknown => ({ mostSatoshis: 20_000n }),
				async (): Promise<unknown> => ({ count: 1, mostSatoshis: 20_000n })
			]) {
				ask = wrong;
				await block();
				expect(kept()).to.deep.equal([6_000, 9_000]);
			}
			expect(faults()).to.deep.equal(['claimCoins: the store is closed']);
			ask = (): unknown => ({ count: 1, mostSatoshis: 20_000n });
			await block();
			expect(kept()).to.deep.equal([6_000]);
		});
	});

	it('is not there for a host without it, nor asked where the node takes no payments in an asset', async () => {
		await withPaymentsSwitch(async () => {
			await world();
			await block();
			expect(rule(c!, c!.R)).to.not.have.property('toCome');
			expect(kept()).to.deep.equal([]);
		});
		let asked = 0;
		await withPaymentsSwitchOff(async () => {
			nodeOf().auxiliaryChannels.claimCoins = (): unknown => {
				asked++;
				return { count: 2, mostSatoshis: 20_000n };
			};
			await block();
			expect(asked).to.equal(0);
			expect(kept()).to.deep.equal([]);
		});
	});
});
