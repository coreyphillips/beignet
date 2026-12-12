/**
 * A raise of a block, waiting for its spend check, does nothing once a
 * later header has come, even when that header's block hooks throw before
 * the monitors take it: the later block's own pass reads and raises what
 * is due then. The block counter is taken before the hooks for that.
 */
import { expect } from 'chai';
import crypto from 'crypto';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import type { IChannelState } from '../../src/lightning/channel/channel-state';
import type { ITrackedOutput } from '../../src/lightning/chain/types';
import { configOf, seedFor } from './helpers/taproot-revoked-fixture';

type Check = (what: {
	outputs: ReadonlyArray<{ txid: string; outputIndex: number }>;
	channels: ReadonlyArray<Buffer>;
}) => Promise<void>;

const settle = async (): Promise<void> => {
	for (let turn = 0; turn < 8; turn++) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
};

describe('A pending raise and the block hooks', function () {
	this.timeout(20_000);

	it('a block hook that throws at the next header leaves the earlier pending raise undone', async () => {
		const manager = new ChannelManager(configOf(seedFor(4403), false));
		const id = crypto.createHash('sha256').update('raise hooks').digest();
		let release: () => void = () => undefined;
		const read = new Promise<void>((resolve) => {
			release = resolve;
		});
		const raisedAt: number[] = [];
		const stub = {
			isFullyResolved: (): boolean => false,
			isCommitmentConfirmed: (): boolean => true,
			handleNewBlock: (): [] => [],
			stuckSpendsDue: (): Array<{ txid: string; outputIndex: number }> => [
				{ txid: '22'.repeat(32), outputIndex: 0 }
			],
			raiseStuckSpends: (tip: number): [] => {
				raisedAt.push(tip);
				return [];
			},
			getChannelState: (): Partial<IChannelState> => ({}),
			getTrackedOutputs: (): ITrackedOutput[] => [],
			getFullState: (): Record<string, never> => ({})
		};
		const inner = manager as unknown as {
			monitors: Map<string, unknown>;
			conversionConflict?: { block: (height: number) => void };
			setSpendCheck: (check: Check) => void;
		};
		inner.monitors.set(id.toString('hex'), stub);
		inner.setSpendCheck(() => read);
		manager.on('error', () => undefined);
		manager.handleNewBlock(500);
		// The next header's first hook throws before the monitors take it.
		inner.conversionConflict = {
			block: (): void => {
				throw new Error('a hook that throws');
			}
		};
		expect(() => manager.handleNewBlock(501)).to.throw('a hook that throws');
		release();
		await settle();
		expect(raisedAt, 'raised by the pass of 500').to.deep.equal([]);
	});
});
