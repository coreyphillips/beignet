/**
 * #2151 Step 5a, contract section 9: the two-copies guard. A store built by
 * one copy of the engine's modules and a ChannelManager from a second copy
 * (a fresh `require` cache) cannot share the branch readers, which are
 * keyed by the store's module instance. For a store that can convert asset
 * channels the constructor refuses, with or without the chain-backed input
 * verifier (`verifyRemoteFundingInput`); a
 * store of an earlier generation is unaffected.
 */
import path from 'path';
import { expect } from 'chai';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { scratch } from './helpers/channel-type-pairs';
import { conversionPair } from './helpers/conversion-managers';
import { fundingPair } from './helpers/conversion-funding';
import { LOCK_TEXTS, outcome } from './helpers/conversion-lock';

const SRC = path.resolve(__dirname, '..', '..', 'src');

/** The ChannelManager class from a second copy of every module under src/. */
function secondManagerClass(): new (config: unknown) => ChannelManager {
	const ours = Object.keys(require.cache).filter((k) => k.startsWith(SRC));
	const saved = new Map(ours.map((k) => [k, require.cache[k]]));
	for (const k of ours) delete require.cache[k];
	try {
		const mod = require(path.join(
			SRC,
			'lightning',
			'channel',
			'channel-manager'
		)) as {
			ChannelManager: new (config: unknown) => ChannelManager;
		};
		return mod.ChannelManager;
	} finally {
		for (const k of Object.keys(require.cache))
			if (k.startsWith(SRC)) delete require.cache[k];
		for (const [k, v] of saved) if (v) require.cache[k] = v;
	}
}

/** The config side i's manager was built with. */
const configOf = (m: ChannelManager): Record<string, unknown> =>
	(m as unknown as { config: Record<string, unknown> }).config;

describe('Asset conversion two copies (#2151 Step 5a, section 9)', function () {
	this.timeout(180000);
	const s = scratch('conversion-copies-');
	after(() => s.release());

	let Second: (new (config: unknown) => ChannelManager) | undefined;
	const second = (): new (config: unknown) => ChannelManager =>
		(Second ??= secondManagerClass());

	it('C1. the second copy is a different class (guard of the set-up)', () => {
		const { ChannelManager: First } = require(path.join(
			SRC,
			'lightning',
			'channel',
			'channel-manager'
		)) as { ChannelManager: unknown };
		expect(second()).to.not.equal(First);
	});

	it("C2. a conversion wallet's store with a manager from the second copy, without the chain-backed verifier, refuses with the copies text", async () => {
		const p = await fundingPair(s, 'plain');
		// No chain-backed input verifier: no final transport is built.
		const config = { ...configOf(p.managers[0]) };
		delete config.verifyRemoteFundingInput;
		expect(outcome(() => new (second())(config))).to.equal(
			'throws: ' + LOCK_TEXTS.copies
		);
	});

	it('C3. the same, with the chain-backed input verifier in the config', async () => {
		const p = await fundingPair(s, 'asset');
		const config = configOf(p.managers[1]);
		expect(config.verifyRemoteFundingInput, 'the verifier').to.be.a('function');
		expect(outcome(() => new (second())(config))).to.equal(
			'throws: ' + LOCK_TEXTS.copies
		);
	});

	it('C4 (pin). the same config with the first copy builds', async () => {
		const p = await fundingPair(s, 'plain');
		const First = p.managers[0].constructor as new (
			config: unknown
		) => ChannelManager;
		const config = configOf(p.managers[0]);
		let built: ChannelManager | undefined;
		expect(outcome(() => (built = new First(config)))).to.equal('ok');
		built?.stopAssetOpenings();
	});

	it('C5 (pin). a store of an earlier generation is unaffected by the second copy', async () => {
		const p = await conversionPair(s, 'plain', { generations: [5, 5] });
		let built: ChannelManager | undefined;
		expect(
			outcome(() => (built = new (second())(configOf(p.managers[0]))))
		).to.equal('ok');
		built?.stopAssetOpenings();
	});
});
