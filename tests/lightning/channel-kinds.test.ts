/**
 * What kind of channel a row of the list is: an app has to tell the bitcoin
 * channel of a wallet from one that waits for its asset, and from one that
 * carries it.
 */
import { expect } from 'chai';
import type { IChannelInfo } from '../../src/lightning/node/types';
import {
	assetHost,
	connectHosts,
	openAssetChannel,
	withAssetOpens
} from './helpers/auxiliary-nodes';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import {
	adoptBoth,
	convertAgain,
	lockRun,
	restartBoth,
	type ILockRun
} from './helpers/conversion-lock';
import {
	conversionInit,
	SAMPLE_ASSET_ID,
	STUB_COIN
} from './helpers/conversion-managers';
import { openReadyChannel } from './helpers/loopback-nodes';

describe('The kind of a final channel', function () {
	this.timeout(240_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('channel-kinds-');
	});
	afterEach((): void => {
		s.release();
		STUB_COIN.salt = '';
	});

	/** `kind` with the assets that it names, of both sides, before and after a restart. */
	const kinds = async (r: ILockRun): Promise<string[]> => {
		const read = (): string[] =>
			r.p.managers.map((manager) => {
				const [row] = manager.finalOpeningInfo(r.p.channelId) as IChannelInfo[];
				expect(row.auxiliary === true).to.equal(row.kind === 'asset');
				return [row.kind, ...(row.assetIds ?? [])].join(' ');
			});
		const before = read();
		await restartBoth(r);
		expect(read(), 'after a restart').to.deep.equal(before);
		return before;
	};
	const ASSET = 'asset ' + SAMPLE_ASSET_ID;

	it('is final, asset with what it carries, and final again over a switch and back', async () => {
		const first = await lockRun(s, 'plain');
		expect(await kinds(first), 'not switched yet').to.deep.equal([
			'final',
			'final'
		]);
		await adoptBoth(first);
		expect(await kinds(first)).to.deep.equal([ASSET, ASSET]);
		const { r2: back } = await convertAgain(first, ' back');
		expect(await kinds(back), 'on its way back').to.deep.equal([ASSET, ASSET]);
		await adoptBoth(back);
		expect(await kinds(back)).to.deep.equal(['final', 'final']);
		const { r2: again } = await convertAgain(back, ' again');
		await adoptBoth(again);
		expect(await kinds(again)).to.deep.equal([ASSET, ASSET]);
	});

	it('is asset without a name for one that was opened with its asset', async () => {
		const r = await lockRun(s, 'asset');
		expect(await kinds(r)).to.deep.equal(['asset', 'asset']);
		await adoptBoth(r);
		expect(await kinds(r)).to.deep.equal(['final', 'final']);
	});

	it('is asset without a name where an earlier release made the switch', async () => {
		const r = await lockRun(s, 'plain');
		for (const store of r.p.stores)
			for (const row of (
				store as unknown as {
					db: { prepare(sql: string): { all(): { key: string }[] } };
				}
			).db
				.prepare("SELECT key FROM metadata WHERE key LIKE 'final-assets/%'")
				.all())
				store.deleteMetadata(row.key);
		await adoptBoth(r);
		expect(await kinds(r)).to.deep.equal(['asset', 'asset']);
	});
});

describe('The kind of any other channel', function () {
	this.timeout(60_000);
	withAssetOpens();

	it('is ordinary, or asset for one that was opened as an auxiliary channel', async () => {
		const hosts = [assetHost('kinds', 1), assetHost('kinds', 2)] as const;
		try {
			connectHosts(...hosts);
			const asset = await openAssetChannel(...hosts, {
				tag: 'kinds',
				openerUnits: 900n,
				acceptorUnits: 100n
			});
			const plain = await openReadyChannel(hosts[0].node, hosts[1].node);
			for (const { node } of hosts)
				expect(
					[asset, plain].map((id) => {
						const { kind, auxiliary, assetIds } = node.getChannel(id)!;
						return [kind, auxiliary, assetIds];
					})
				).to.deep.equal([
					['asset', true, undefined],
					['ordinary', undefined, undefined]
				]);
		} finally {
			for (const { node } of hosts) node.destroy();
		}
	});
});
