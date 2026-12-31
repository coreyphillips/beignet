/**
 * Under mainnet's rules, what a balance on the commitment of an asset channel
 * is claimed at. The wallet host pays one with an asset out, at the rate that
 * it is asked for: this side's own at the live rate, once that takes no more
 * than a tenth of its sats or is 10 sat/vB at most, and one of a commitment
 * that the peer revoked at the deadline rate, for up to all its sats. A
 * revoked balance without an asset is claimed here, and its claim rises.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import sinon from 'sinon';
import { assetOpeningOutputClaims } from '../../src/lightning/chain/asset-opening-claims';
import * as views from '../../src/lightning/chain/asset-splice-output-view';
import { generateFromSeed, MAX_INDEX } from '../../src/lightning/keys/shachain';
import { buildTaprootToLocalOutput } from '../../src/lightning/script/commitment-taproot';
import {
	finalChannelKeys,
	finalNetworkOf
} from '../../src/lightning/storage/final-wallet-network';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { DESTINATION, PERMISSIVE } from './helpers/asset-payments-chain';
import { claimFee, raiseWorld, stall } from './helpers/asset-payments-raise';
import type { IRaiseWorld } from './helpers/asset-payments-raise';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { outpointOf, pay } from './helpers/asset-payments-sponsor';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { assetTypePair, scratch } from './helpers/channel-type-pairs';
import { records } from './helpers/final-network';

type Match = ReturnType<typeof views.matchedAssetPayoutViews>[number];
type Host = { recoverOutput: (o: { feeRate: number }) => Promise<null> };
const matched = views.matchedAssetPayoutViews;

/** The one commitment that `store` has as its funding's exit. */
const exitOf = (store: SqliteStorage, id: string): Transaction =>
	Transaction.fromBuffer(store.loadFinalFundingExits(id)[0].exit);

describe("Mainnet's rules: a balance on an asset channel's commitment", function () {
	this.timeout(60_000);
	withAssetOpens();
	const s = scratch('final-asset-balances-');
	let w: IRaiseWorld | undefined;
	afterEach(() => {
		sinon.restore();
		w?.close();
		w = undefined;
		s.release();
	});

	/** The rates at which `host` is asked for a payout. */
	const askedOf = (host: unknown): number[] => {
		const asked: number[] = [];
		(host as Host).recoverOutput = async ({ feeRate }): Promise<null> => {
			asked.push(feeRate);
			return null;
		};
		return asked;
	};

	it('is asked of the wallet host at the rate that its sats and its time allow', async () => {
		const { id, devices } = await assetTypePair(s);
		const [{ store, root }, peer] = devices;
		const parent = exitOf(peer.store, id);
		const [match] = matched(store, id, parent);
		const { perCommitmentSeed } = finalChannelKeys(
			finalNetworkOf(peer.store),
			peer.root,
			peer.store.loadFinalOpeningSession(id)!.channelKeyIndex
		);
		const found = sinon.stub(views, 'matchedAssetPayoutViews');
		const host = { assetSpliceRecoveryVersion: 1 };
		const asked = askedOf(host);
		const rateFor = async (
			whose: 'own' | 'revoked',
			value: number,
			estimate: number,
			rules = true
		): Promise<number | undefined> => {
			const revoked =
				whose === 'revoked'
					? generateFromSeed(perCommitmentSeed, MAX_INDEX - match.state)
					: undefined;
			found.returns([{ ...match, revoked }] as Match[]);
			const { toLocal, toRemote } = match.view.outputMap;
			const at = (revoked ? toLocal : toRemote)!;
			const tx = parent.clone();
			tx.outs[at].value = value;
			const claim = assetOpeningOutputClaims(
				{ storage: store, root },
				Buffer.from(id, 'hex'),
				tx,
				DESTINATION,
				Math.ceil(1.5 * estimate),
				host as never,
				undefined,
				undefined,
				undefined,
				rules ? ({ live: estimate, sent: new Map() } as never) : undefined
			).find((c) => c.outputIndex === at)!;
			asked.length = 0;
			expect(await claim.recover!()).to.equal(null);
			return asked[0];
		};
		// A payout is 155 vB at most, and its own one is 1 sat/vB above the estimate.
		expect(await rateFor('own', 50_000, 31)).to.equal(32);
		expect(await rateFor('own', 50_000, 32)).to.equal(undefined);
		expect(await rateFor('own', 2_000, 9)).to.equal(10);
		expect(await rateFor('own', 2_000, 10)).to.equal(undefined);
		// One that is too small for that goes at the estimate, or never.
		expect(await rateFor('own', 640, 1)).to.equal(2);
		expect(await rateFor('own', 639, 1)).to.equal(1);
		expect(await rateFor('own', 485, 1)).to.equal(1);
		expect(await rateFor('own', 2_000, 20, false)).to.equal(30);
		expect(await rateFor('revoked', 50_000, 20)).to.equal(30);
		expect(await rateFor('revoked', 200_000, 5_000)).to.equal(500);
		const most = (await rateFor('revoked', 50_000, 5_000))!;
		expect(50_000 - Math.ceil(most * 155)).to.be.within(330, 331);
		expect(await rateFor('revoked', 50_000, 5_000, false)).to.equal(7_500);
	});

	const world = async (): Promise<IRaiseWorld> => {
		const c = (w = await raiseWorld(s, { generation: 6 }));
		for (const i of [0, 1] as const) {
			records().turnOnMainnetRules(c.w.p.stores[i]);
			// A node reads this once, and the world has made its nodes by now.
			(c.node(i) as unknown as { finalRules: boolean }).finalRules = true;
		}
		return c;
	};
	const estimate = (c: IRaiseWorld, i: 0 | 1, satPerVbyte: number): void => {
		const { feeAdvisor } = c.node(i) as unknown as {
			feeAdvisor: { getCurrentRate(): number };
		};
		feeAdvisor.getCurrentRate = (): number => satPerVbyte;
	};

	it('waits for its rate at a tip, and then goes 1 sat/vB above the live one', () =>
		withPaymentsSwitch(async () => {
			const c = await world();
			const asked = askedOf(c.w.p.dualFunding[c.R]);
			estimate(c, c.R, 100);
			const h = await c.mine(c.exit(c.S));
			await stall(c, h + 1, { skip: true });
			expect(asked, 'at 100 sat/vB').to.deep.equal([]);
			estimate(c, c.R, 20);
			await stall(c, h + 2, { skip: true });
			expect(asked, 'at 20 sat/vB').to.deep.equal([21]);
		}));

	it('is taken back without an asset at 1.5 times the estimate, and rises 2 blocks later', () =>
		withPaymentsSwitch(async () => {
			const c = await world();
			const { R, S } = c;
			const { id } = c.w.p;
			const signed = exitOf(c.store(R), id);
			await pay(c, 0);
			const [match] = matched(c.store(S), id, signed);
			expect(!!match.revoked, "R's first commitment is revoked").to.equal(true);
			// As R would have signed it with no asset on its side, whose balance is
			// then the one output to claim.
			const { view } = match;
			const at = view.outputMap.toLocal!;
			const old = signed.clone();
			old.setWitness(0, [Buffer.alloc(64), Buffer.of(0x51)]);
			old.outs[at].script = buildTaprootToLocalOutput(
				view.keys.revocationPubkey,
				view.keys.localDelayedPubkey,
				view.toSelfDelay,
				undefined,
				'final'
			).output;
			const bare: Match = {
				...match,
				assets: { ...match.assets, toLocal: undefined },
				view: { ...view, outputMap: { ...view.outputMap, toRemote: undefined } }
			};
			sinon
				.stub(views, 'matchedAssetPayoutViews')
				.callsFake((...args: Parameters<typeof matched>) =>
					args[2].getId() === old.getId() ? [bare] : matched(...args)
				);
			const paidOut = sinon.spy(c.manager(S), 'observeAssetOpeningPayout');
			const isPaidOut = (): unknown => paidOut.lastCall.args[2];
			estimate(c, S, 20);
			const h = await c.mine(old, PERMISSIVE);
			const rates = (): number[] =>
				c
					.spends(S, outpointOf(old, at))
					.map((tx) => Math.round(claimFee(c, S, tx) / tx.virtualSize()));
			expect(rates()).to.deep.equal([30]);
			await stall(c, h + 1, { skip: true });
			expect(rates(), 'a block later').to.deep.equal([30]);
			await stall(c, h + 2, { skip: true });
			expect(rates(), '2 blocks later').to.deep.equal([30, 45]);
			expect(isPaidOut(), 'while it waits').to.equal(false);
			await stall(c, (await c.mineSpend(S, outpointOf(old, at))) + 4);
			expect(rates(), 'in a block').to.deep.equal([30, 45]);
			expect(isPaidOut(), 'in a block').to.equal(true);
		}));
});
