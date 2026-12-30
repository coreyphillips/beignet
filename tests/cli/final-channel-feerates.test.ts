/**
 * The daemon over a plain final channel's feerates: an opening without a fee
 * estimate or with a rate out of bounds is refused with a code that says what
 * to do about it, and a test's wallet asks its own Electrum server for fees.
 *
 * Every daemon here is on regtest and dials a port nothing listens on.
 */
import { expect } from 'chai';
import { BeignetNode } from '../../src/cli/beignet-node';
import {
	EXTENSION_API_VERSION,
	type IBeignetExtension
} from '../../src/cli/extension';
import type { FeatureFlags } from '../../src/lightning/features/flags';
import { completeRecoveryHost } from '../lightning/helpers/asset-conversion-node';
import { referenceProvider } from '../lightning/helpers/auxiliary-pair';
import { scratch } from '../lightning/helpers/channel-type-pairs';
import { conversionInit } from '../lightning/helpers/conversion-managers';

const PEER = '02' + '11'.repeat(32);
/** A conversion wallet opens a plain final channel only with a complete asset host. */
const assets: IBeignetExtension = {
	id: 'assets',
	version: '1.0.0',
	api: EXTENSION_API_VERSION,
	attach: () => ({
		auxiliaryChannels: {
			provider: referenceProvider(),
			resolveIncoming: (): undefined => undefined,
			dualFunding: completeRecoveryHost()
		}
	})
};
interface IInner {
	wallet: {
		estimateFeesOnRegtest: boolean;
		feeEstimates: Record<string, number>;
		updateFeeEstimates(force?: boolean): Promise<unknown>;
	};
	node: {
		peerInitFeatures(peer: string): FeatureFlags;
		channelManager: {
			createDualFundedChannel(peer: string, params: object): never;
		};
	};
}

describe('The feerates of a final opening at the daemon', function () {
	this.timeout(60_000);
	const s = scratch('final-rates-cli-');
	const nodes: BeignetNode[] = [];
	before((): void => {
		conversionInit();
	});
	afterEach(async (): Promise<void> => {
		for (const node of nodes.splice(0)) await node.destroy();
		s.release();
	});

	const start = async (
		mainnetRulesOnRegtest?: boolean
	): Promise<{
		node: BeignetNode;
		inner: IInner;
		/** Whether each request for new estimates was forced. */
		asked: (boolean | undefined)[];
		/** What would have gone out. */
		opened: Record<string, unknown>[];
	}> => {
		const node = await BeignetNode.create({
			network: 'regtest',
			dataDir: s.dir(),
			electrumHost: '127.0.0.1',
			electrumPort: 65529,
			electrumTls: false,
			autoBootstrap: false,
			autoReconnect: false,
			logLevel: 'silent',
			finalTaprootWallet: true,
			assetConversion: true,
			extensions: [assets],
			...(mainnetRulesOnRegtest !== undefined && { mainnetRulesOnRegtest })
		});
		nodes.push(node);
		const inner = node as unknown as IInner;
		inner.node.peerInitFeatures = (): FeatureFlags => conversionInit();
		const opened: Record<string, unknown>[] = [];
		inner.node.channelManager.createDualFundedChannel = (
			_peer,
			params
		): never => {
			opened.push(params as Record<string, unknown>);
			throw new Error('nothing goes out here');
		};
		const asked: (boolean | undefined)[] = [];
		inner.wallet.updateFeeEstimates = async (force): Promise<void> => {
			asked.push(force);
		};
		return { node, inner, asked, opened };
	};
	const open = (
		node: BeignetNode,
		rates: Record<string, number> = {}
	): { code?: string; message?: string } => {
		try {
			node.openChannelV2(PEER, {
				amountSats: 400_000,
				finalTaproot: true,
				...rates
			});
			return {};
		} catch (error) {
			return error as { code?: string; message?: string };
		}
	};

	it('without an estimate is refused as not ready, and the server is asked again', async () => {
		const { node, inner, asked, opened } = await start(true);
		expect(inner.wallet.estimateFeesOnRegtest).to.equal(true);
		const refused = open(node);
		expect(refused.code).to.equal('FEE_ESTIMATE_NOT_READY');
		expect(refused.message).to.match(/no fee estimate yet/i);
		expect(refused.message).to.match(/fundingFeeratePerkw/);
		// Forced: the last answer may be younger than the wallet asks again for.
		expect(asked).to.deep.equal([true]);

		const answer = (normal: number, ageMs = 0): void => {
			inner.wallet.feeEstimates = {
				fast: normal,
				normal,
				slow: normal,
				minimum: 1,
				timestamp: Date.now() - ageMs
			};
		};
		answer(5, 3 * 60 * 60 * 1000);
		expect(open(node)).to.include({ code: 'FEE_ESTIMATE_NOT_READY' });
		answer(501);
		expect(open(node)).to.include({ code: 'FEE_ESTIMATE_NOT_READY' });
		expect(asked).to.deep.equal([true, true, true]);
		expect(opened).to.deep.equal([]);

		answer(5);
		expect(open(node).message).to.equal('nothing goes out here');
		expect(open(node, { fundingFeeratePerkw: 9000 }).message).to.equal(
			'nothing goes out here'
		);
		expect(
			opened.map((o) => [o.fundingFeeratePerkw, o.commitmentFeeratePerkw])
		).to.deep.equal([
			[1250, 1250],
			[9000, 1250]
		]);
		expect(asked).to.have.length(3);
	});

	it("with a rate out of bounds is refused as the caller's mistake, with the bounds", async () => {
		const { node, asked, opened } = await start(true);
		for (const [rates, words] of [
			[{ fundingFeeratePerkw: 252 }, /253.*250000/],
			[{ fundingFeeratePerkw: 250_001 }, /253.*250000/],
			[{ commitmentFeeratePerkw: 2501 }, /253.*2500/]
		] as const) {
			const refused = open(node, rates);
			expect(refused.code, JSON.stringify(rates)).to.equal('INVALID_PARAMS');
			expect(refused.message).to.match(words);
		}
		expect([asked, opened]).to.deep.equal([[], []]);
	});

	it('without the rules takes 253 for both, or what the caller names, as before', async () => {
		const { node, inner, asked, opened } = await start();
		expect(inner.wallet.estimateFeesOnRegtest).to.equal(false);
		open(node);
		open(node, { fundingFeeratePerkw: 100, commitmentFeeratePerkw: 5000 });
		expect(
			opened.map((o) => [o.fundingFeeratePerkw, o.commitmentFeeratePerkw])
		).to.deep.equal([
			[253, 253],
			[100, 5000]
		]);
		expect(asked).to.deep.equal([]);
	});
});
