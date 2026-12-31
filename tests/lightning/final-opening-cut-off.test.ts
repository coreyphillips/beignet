/**
 * A final wallet that stops in the middle of a talk about an opening or a
 * splice (issue #2431): the coins that the talk had chosen are frozen on disk,
 * and nothing knows the talk after the start. They are let go at that start,
 * once, whatever the rules. A coin that something still names stays frozen.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import type { IFundingProvider } from '../../src/lightning/node/types';
import { WalletFundingProvider } from '../../src/lightning/wallet/wallet-funding-provider';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { exitWorld, idle, type ExitWorld } from './helpers/final-exit-world';

const TAG = 'funding-pledge';

/** A transaction that spends output 0 of each of `coins`. */
const spending = (...coins: Transaction[]): Transaction => {
	const tx = new Transaction();
	tx.version = 2;
	for (const coin of coins) tx.addInput(coin.getHash(), 0);
	tx.addOutput(Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 3)]), 1_000);
	return tx;
};
const pointOf = (coin: Transaction): string => coin.getId() + ':0';
const frozen = (w: ExitWorld): string[] =>
	w.fees.wallet.listFrozenUtxos!().map((u) => `${u.tx_hash}:${u.tx_pos}`);

describe('Final wallets: a stop in the middle of an opening', function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-opening-cut-off-');
	});
	afterEach((): void => s.release());

	/** The wallet's coins, all chosen by an opening's talk when the program ended. */
	const cutOff = async (rules: boolean): Promise<ExitWorld> => {
		const w = exitWorld(s, { rules, reserves: true, coins: [60_000, 50_000] });
		const { inputs } = await w.fees
			.provider(false)
			.selectDualFundingInputs(100_000n, 253, true);
		expect(inputs).to.have.length(2);
		expect(frozen(w)).to.have.length(2);
		return w;
	};
	/** The wallet has this coin under a pledge of an earlier run. */
	const left = async (w: ExitWorld, tag?: string): Promise<Transaction> => {
		const coin = w.fees.fund(70_000);
		await w.fees.wallet.freezeUtxoIfUnfrozen!({
			txid: coin.getId(),
			index: 0,
			tag: tag as string
		});
		return coin;
	};

	for (const rules of [false, true])
		it(`gives the coins back at the start${
			rules ? ", under mainnet's rules too" : ''
		}`, async () => {
			const w = await cutOff(rules);
			await w.start();
			expect(frozen(w)).to.deep.equal([]);
			const { inputs } = await w.provider.selectDualFundingInputs(
				100_000n,
				253,
				true
			);
			expect(inputs).to.have.length(2);
		});

	for (const generation of [1, 3] as const)
		it(`gives them back in a wallet of generation ${generation} too, which has no record of its claims`, async () => {
			const w = exitWorld(s, {
				rules: false,
				reserves: true,
				generation,
				coins: []
			});
			await left(w, TAG);
			await w.start();
			expect(frozen(w)).to.deep.equal([]);
		});

	it('gives them back when the wallet has loaded its coins, not before', async () => {
		const w = await cutOff(false);
		const { wallet } = w.fees;
		const list = wallet.listUtxos;
		wallet.listUtxos = (): [] => [];
		await w.start();
		expect(frozen(w)).to.have.length(2);
		wallet.listUtxos = list;
		await w.block();
		expect(frozen(w)).to.deep.equal([]);
	});

	it('tries again at the next block where the wallet refuses', async () => {
		const w = await cutOff(false);
		const { wallet } = w.fees;
		const unfreeze = wallet.unfreezeUtxoIfTagged!;
		wallet.unfreezeUtxoIfTagged = async (): Promise<never> =>
			({
				isErr: () => true,
				isOk: () => false,
				error: new Error('busy')
			}) as never;
		await w.start();
		expect(frozen(w)).to.have.length(2);
		wallet.unfreezeUtxoIfTagged = unfreeze;
		await w.block();
		expect(frozen(w)).to.deep.equal([]);
	});

	it('does so once a run: the coins of a talk of this run stay its own', async () => {
		const w = await cutOff(false);
		await w.start();
		const { fundingProvider } = w.started!.node as unknown as {
			fundingProvider: IFundingProvider;
		};
		let asked = 0;
		fundingProvider.releaseUnfinishedPledges = async (): Promise<boolean> => {
			asked++;
			return true;
		};
		await w.provider.selectDualFundingInputs(100_000n, 253, true);
		await w.block(3);
		expect(frozen(w)).to.have.length(2);
		expect(asked).to.equal(0);
	});

	it('keeps what a person or another part of the wallet froze', async () => {
		const w = exitWorld(s, { rules: false, reserves: true, coins: [] });
		const byHand = await left(w);
		const other = await left(w, 'direct-funding');
		const ours = await left(w, TAG);
		await w.start();
		expect(frozen(w)).to.have.members([byHand, other].map(pointOf));
		expect(frozen(w)).to.not.include(pointOf(ours));
	});

	it('keeps the inputs of a stored opening, of a claim and of a swap that is not settled', async () => {
		const w = exitWorld(s, { rules: false, reserves: true, coins: [] });
		const opening = w.funding.ins[0];
		const input = Buffer.from(opening.hash).reverse().toString('hex');
		await w.fees.wallet.freezeUtxoIfUnfrozen!({
			txid: input,
			index: opening.index,
			tag: TAG
		});
		const claimed = await left(w, TAG);
		const claim = spending(claimed);
		w.store.finalSponsoredClaim(w.id, claim.getId(), claim.toHex());
		const swapped = await left(w, TAG);
		w.prepare = (built): void =>
			void Object.assign(built, {
				swapLedger: {
					unresolved: () => [
						{
							direction: 'reverse',
							state: 'FUNDING',
							fundingTxHex: spending(swapped).toHex()
						}
					]
				}
			});
		const nobodys = await left(w, TAG);
		await w.start();
		expect(frozen(w)).to.have.members([
			`${input}:${opening.index}`,
			pointOf(claimed),
			pointOf(swapped)
		]);
		expect(frozen(w)).to.not.include(pointOf(nobodys));
	});

	it('keeps the coins of an ordinary funding and of ordinary splices that are signed', async () => {
		const w = exitWorld(s, { rules: false, coins: [] });
		const names = [
			'pendingFundingTxHex',
			'v2InFlight',
			'spliceInFlight',
			'unconfirmedSpliceTxs',
			'pendingFundingTxs'
		];
		const coins = new Map<string, Transaction>();
		for (const name of names) coins.set(name, await left(w, TAG));
		const spends = (name: string): Transaction => spending(coins.get(name)!);
		const hex = (name: string): string => spends(name).toHex();
		const nobodys = await left(w, TAG);
		const provider = new WalletFundingProvider(w.fees.wallet);
		const node = Object.assign(Object.create(LightningNode.prototype), {
			fundingProvider: provider,
			pendingFundingTxs: new Map([
				['00'.repeat(32), { txHex: hex('pendingFundingTxs') }]
			]),
			finalClaimCoins: new Map(),
			channelManager: {
				config: { finalOpening: { storage: w.store } },
				listChannels: () => [
					{
						getFullState: () => ({
							pendingFundingTxHex: hex('pendingFundingTxHex'),
							v2InFlight: { fundingTxHex: hex('v2InFlight') },
							spliceInFlight: {
								spliceTxid: spends('spliceInFlight').getHash(),
								spliceTxHex: hex('spliceInFlight')
							},
							unconfirmedSpliceTxs: [
								{
									txid: spends('unconfirmedSpliceTxs').getHash(),
									txHex: hex('unconfirmedSpliceTxs')
								}
							]
						})
					}
				]
			}
		});
		node.releaseUnfinishedPledges();
		await idle();
		expect(frozen(w)).to.have.members([...coins.values()].map(pointOf));
		expect(frozen(w)).to.not.include(pointOf(nobodys));
	});
});
