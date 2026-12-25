/**
 * Issue #2239: a primary whose funding provider keeps no fixed output fee
 * pool takes part in the private splice profile. It does not advertise bit
 * 451, its peer does, and ordinary wallet coins pay its claims on the chain.
 * The primary B runs on the real `WalletFundingProvider` with no fee policy,
 * over a wallet on the test chain. The live opening of such a channel is in
 * dual-funded-assets-open.test.ts.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { IAuxiliaryDualFunding } from '../../src/lightning/channel/asset-opening-provider';
import type { IFundingProvider } from '../../src/lightning/node/types';
import { FixedOutputFeeError } from '../../src/lightning/wallet/fixed-output-fees';
import {
	completeRecoveryHost,
	finalTestNode,
	type ProviderOf
} from './helpers/asset-conversion-node';
import {
	exitTx,
	onChainWorld,
	outputOfValue,
	refuseFulfilsOf,
	type ChainBook
} from './helpers/asset-payments-chain';
import {
	profileForwardWorld,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	feeOf,
	payingHost,
	type IPayingHost
} from './helpers/asset-payments-sponsor';
import type { TestChainBackend } from './helpers/auxiliary-chain';
import { chainWallet, type IChainWallet } from './helpers/auxiliary-fee-wallet';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch } from './helpers/channel-type-pairs';

/** The profile's carrier in these worlds, and one coin of B's wallet, in sat. */
const CARRIER = 1_000;
const COIN = 50_000;
/** temporary_channel_failure. */
const TCF = 0x1000 | 7;
/** The asset channel bits: the overlay's modes and the profile's block. */
const ASSET_BITS = [450, 451, 452, 453].concat(
	Array.from({ length: 12 }, (_, i) => 456 + i)
);
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);

describe('A node with no fixed output fee pool in the private splice profile (#2239)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-profile-no-fee-pool-');
	let close: (() => void) | undefined;
	afterEach(() => {
		close?.();
		close = undefined;
		s.release();
	});

	describe('what it advertises', () => {
		const PROFILE = [457, 459, 461, 465];
		const bitsOf = (generation: 5 | 6, provider?: ProviderOf): number[] => {
			const n = finalTestNode(generation, {
				host: {
					...completeRecoveryHost(),
					assetSplicePaymentsVersion: 1,
					checkAssetUpdate: (): void => undefined,
					retireHtlcPayout: (): void => undefined
				} as unknown as IAuxiliaryDualFunding,
				auxiliary: { valueIncomingHtlc: (): undefined => undefined },
				provider
			});
			try {
				return n.node
					.getLocalFeatures()
					.listSetBits()
					.filter((bit) => ASSET_BITS.includes(bit));
			} finally {
				n.close();
			}
		};
		const wallet =
			(pool: boolean): ProviderOf =>
			(chain): IFundingProvider =>
				chainWallet(chain, 'features').provider(pool);

		for (const generation of [5, 6] as const)
			it(`the profile's bits without 451 in generation ${generation}, and the same bits with it for a node with a pool`, () => {
				const profile = generation === 6 ? [...PROFILE, 463] : PROFILE;
				expect(bitsOf(generation, wallet(false))).to.have.members(profile);
				expect(bitsOf(generation, wallet(true))).to.have.members([
					451,
					...profile
				]);
			});

		it('none of them when its wallet cannot pay a claim', () => {
			for (const call of [
				'selectFeeBumpInputs',
				'pledgeTransactionInputs',
				'restoreFeeBumpInputs'
			] as const)
				expect(
					bitsOf(5, (chain, backend) =>
						Object.assign(wallet(false)(chain, backend), { [call]: undefined })
					),
					'without ' + call
				).to.deep.equal([]);
		});

		it('none of them when its wallet refused the fee policy it was given', () => {
			expect(
				bitsOf(5, (chain, backend) =>
					Object.assign(wallet(false)(chain, backend), {
						getFixedOutputFeeStatus: () => ({
							available: false,
							error: new FixedOutputFeeError(
								'FEE_POLICY_REFUSED',
								'operator',
								'refused'
							)
						})
					})
				)
			).to.deep.equal([]);
		});
	});

	interface IPrimary {
		w: IProfileForwardWorld;
		book: ChainBook;
		host: IPayingHost;
		/** Give B's wallet `n` confirmed coins. */
		fund(n: number): void;
		/** B's one claim of `parent`'s HTLC output, which the chain took. */
		claimOf(parent: Transaction): Transaction;
	}
	/** The bitcoin lanes and the profile channel on the chain, B with no pool. */
	const primary = async (): Promise<IPrimary> => {
		let wallet!: IChainWallet;
		let backend!: TestChainBackend;
		const { w, book } = await onChainWorld((beforeRestore) =>
			profileForwardWorld(s, {
				generation: 5,
				outLane: true,
				beforeRestore,
				openerProvider: (chain, own) => {
					backend = own;
					wallet = chainWallet(chain, 'primary');
					wallet.attach(own);
					return wallet.provider(false);
				}
			})
		);
		close = (): void => w.close();
		const own = w.B.node.getLocalFeatures();
		expect([451, 459, 465].map((b) => own.hasBit(b))).to.deep.equal([
			false,
			true,
			true
		]);
		expect(w.C.node.getLocalFeatures().hasBit(451)).to.equal(true);
		expect(w.B.node.getFixedOutputFeeStatus()).to.equal(undefined);
		return {
			w,
			book,
			host: payingHost(w.p.dualFunding[w.B.side]),
			fund(n): void {
				for (let k = 0; k < n; k++) {
					const coin = wallet.fund(COIN);
					for (const chain of book.chains.values())
						if (chain !== backend.chain) chain.seed(coin);
				}
			},
			claimOf(parent): Transaction {
				const txid = backend.chain.spender(
					parent.getId(),
					outputOfValue(parent, CARRIER)
				);
				expect(txid, 'the spend of the HTLC output').to.be.a('string');
				const claim = backend.chain.transaction(txid!)!;
				expect(
					backend.published.map((raw) => Transaction.fromHex(raw).getId())
				).to.include(txid);
				// The carrier whole, and a coin of B's wallet that pays the fee.
				expect([claim.ins.length, claim.outs.length]).to.deep.equal([2, 2]);
				expect(claim.outs[0].value).to.equal(CARRIER);
				const coin = backend.chain.transaction(
					Buffer.from(claim.ins[1].hash).reverse().toString('hex')
				)!.outs[claim.ins[1].index];
				for (const out of [coin, claim.outs[1]])
					expect(out.script.equals(wallet.script)).to.equal(true);
				expect(feeOf(claim, [CARRIER, coin.value])).to.be.at.least(
					10 * claim.virtualSize()
				);
				return claim;
			}
		};
	};

	it('forwards the profile in to bitcoin and bitcoin in to the profile once its wallet holds the coins, and before that refuses for the coins, not the pool', async () => {
		await withPaymentsSwitch(async () => {
			const { w, fund } = await primary();
			const refused = w.cAdd({
				scid: w.outLane.alias,
				preimage: preimageOf(20)
			});
			await w.settle();
			expect(w.cFailed).to.deep.equal([`${refused.id} origin 0 code ${TCF}`]);
			expect(
				w.logs
					.filter((l) => l.action === 'asset_forward_declined')
					.map((l) => l.data.reason)
			).to.deep.equal([
				'the sponsor coins ready are 0 and the forward would leave the node needing 4'
			]);

			fund(8);
			const preimage = preimageOf(21);
			const add = w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			expect(w.outLane.adds.map((a) => a.answer)).to.deep.equal(['ok']);
			w.outLane.fulfil(0n, preimage);
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([`${add.id} ${hex8(preimage)}`]);

			const inv = w.invoice();
			w.lane.add({
				scid: w.alias(),
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			expect(w.lane.failed).to.deep.equal([]);
			expect(w.lane.fulfilled).to.have.length(1);
			expect(w.history()).to.have.length(2);
		});
	});

	it("claims a forward's incoming HTLC from its peer's commitment with a wallet coin", async () => {
		await withPaymentsSwitch(async () => {
			const { w, book, host, fund, claimOf } = await primary();
			fund(8);
			refuseFulfilsOf(w.pair, w.B.side);
			const preimage = preimageOf(22);
			w.cAdd({ scid: w.outLane.alias, preimage });
			await w.settle();
			w.outLane.fulfil(0n, preimage);
			await w.settle();
			expect(w.cFulfilled).to.deep.equal([]);
			const parent = exitTx(w.C.store, w.p.id);
			await book.mine(parent);
			await book.advanceTo(book.tip + 1);
			const claim = claimOf(parent);
			expect(host.contexts.map((c) => c.kind)).to.deep.equal(['htlc_success']);
			expect(claim.ins[0].witness.some((x) => x.equals(preimage))).to.equal(
				true
			);
		});
	});

	it("times out a forward's outgoing HTLC on its peer's commitment with a wallet coin, and fails the payer back", async () => {
		await withPaymentsSwitch(async () => {
			const { w, book, host, fund, claimOf } = await primary();
			fund(8);
			const inv = w.invoice({ hold: true });
			w.lane.add({
				scid: w.alias(),
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			const E = w.B.manager.assetPaymentsOffered(w.p.channelId)!.htlcs[0]
				.cltvExpiry;
			const parent = exitTx(w.C.store, w.p.id);
			await book.mine(parent);
			await book.advanceTo(E);
			const claim = claimOf(parent);
			expect(claim.locktime).to.equal(E);
			expect(host.contexts.map((c) => c.kind)).to.deep.equal(['htlc_timeout']);
			const h = await book.mine(claim);
			await book.advanceTo(h + 5);
			expect(w.lane.failed).to.deep.equal([]);
			await book.advanceTo(h + 6);
			expect(w.lane.failed.map((f) => f.split(' ')[0])).to.deep.equal(['0']);
		});
	});
});
