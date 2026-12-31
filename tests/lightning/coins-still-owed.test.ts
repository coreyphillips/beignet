/**
 * The coins that a node may still need for others: they stay set aside where a
 * hold of one of its transactions on the chain ends.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { LightningNode } from '../../src/lightning/node/lightning-node';

/** A transaction that spends coin `n`. */
const of = (n: number): { txid: Buffer; txHex: string } => {
	const tx = new Transaction();
	tx.addInput(Buffer.alloc(32, n), n);
	tx.addOutput(Buffer.alloc(22, n), 1000);
	return { txid: tx.getHash(), txHex: tx.toHex() };
};
const coin = (n: number): string =>
	Buffer.alloc(32, n).toString('hex') + ':' + n;
const display = (n: number): string =>
	Buffer.from(of(n).txid).reverse().toString('hex');
const splice = (n: number, fullySigned: boolean): unknown => ({
	spliceTxid: of(n).txid,
	spliceTxHex: of(n).txHex,
	fullySigned
});
const attempt = (n: number): unknown => ({ fundingTxHex: of(n).txHex });

describe('The coins that a node may still need', () => {
	const channels: { state: Record<string, unknown>; held?: string[] }[] = [
		{ state: { pendingFundingTxHex: of(1).txHex } },
		{ state: { v2InFlight: attempt(11) } },
		{
			state: {
				pendingFundingTxHex: of(2).txHex,
				v2PreviousAttempts: [attempt(12), attempt(13)]
			}
		},
		{ state: { spliceInFlight: splice(3, true) } },
		{ state: { spliceInFlight: splice(14, false) } },
		{
			state: {
				unconfirmedSpliceTxs: [of(4), of(15), { txid: of(20).txid }],
				spliceInFlight: splice(16, true)
			},
			held: [display(15), display(16)]
		}
	];
	const hour = 60 * 60_000;
	const node = Object.assign(Object.create(LightningNode.prototype), {
		pendingFundingTxs: new Map([['any', of(5)]]),
		channelManager: {
			listChannels: () =>
				channels.map(({ state, held = [] }) => ({
					getFullState: () => state,
					heldSpliceTxids: () => held
				}))
		},
		swapLedger: {
			unresolved: () => [
				{ direction: 'reverse', fundingTxHex: of(6).txHex },
				{ direction: 'submarine', fundingTxHex: of(21).txHex },
				{ direction: 'reverse' }
			]
		},
		finalClaimCoins: new Map([
			[coin(7), Date.now() - hour + 10_000],
			[coin(22), Date.now() - hour - 1]
		])
	}) as { coinsOwed(all?: boolean): Set<string> };

	const renewed = [1, 2, 3, 4, 5, 6, 7].map(coin);

	it('are those that each block sets aside again', () => {
		expect([...node.coinsOwed()]).to.have.members(renewed);
	});

	it('are also those of an attempt that nothing sets aside any more', () => {
		expect([...node.coinsOwed(true)]).to.have.members([
			...renewed,
			...[11, 12, 13, 14, 15, 16].map(coin)
		]);
	});
});
