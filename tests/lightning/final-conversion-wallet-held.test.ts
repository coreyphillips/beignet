/**
 * #2151 Step 4c1, contract 6.3 and amendment v2.3 (V2-S8): a conversion
 * scope that cannot be read holds the wallet's funding for sends, opens and
 * splices (the strict read throws), while a fee bump reads tolerantly: it
 * leaves out only that scope's reservations, still selects a coin, and the
 * store reports "Asset conversion records cannot be read; wallet funding is
 * held" once.
 *
 * The store is the real `SqliteStorage` code (`loadFinalSpliceWalletOutpoints`
 * and its conversion reservations) over a stub journal, so no generation 6
 * fixture is needed; the provider is wired as the node wires it.
 */
import { expect } from 'chai';
import { rejects } from 'assert';
import * as crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { ECPairFactory } from 'ecpair';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { WalletFundingProvider } from '../../src/lightning/wallet/wallet-funding-provider';

bitcoin.initEccLib(ecc);
const ECPair = ECPairFactory(ecc);
const network = bitcoin.networks.regtest;
const WALLET_HELD =
	'Asset conversion records cannot be read; wallet funding is held';

interface Ok<T> {
	isErr: () => boolean;
	isOk: () => boolean;
	value: T;
}
function ok<T>(value: T): Ok<T> {
	return { isErr: () => false, isOk: () => true, value };
}

/** A wallet of three confirmed P2WPKH coins with freeze bookkeeping. */
function makeWallet(): {
	wallet: unknown;
	coins: { tx_hash: string; tx_pos: number; value: number }[];
} {
	const key = ECPair.makeRandom({ network });
	const pubkey = Buffer.from(key.publicKey);
	const payment = bitcoin.payments.p2wpkh({ pubkey, network });
	const txs = [60_000, 50_000, 40_000].map((v) => {
		const tx = new bitcoin.Transaction();
		tx.version = 2;
		tx.addInput(crypto.randomBytes(32), 0);
		tx.addOutput(payment.output!, v);
		return tx;
	});
	const coins = txs.map((tx, i) => ({
		address: payment.address!,
		path: "m/84'/0/0",
		tx_hash: tx.getId(),
		tx_pos: 0,
		value: tx.outs[0].value,
		height: 100 + i,
		publicKey: pubkey.toString('hex')
	}));
	const hex = new Map(txs.map((tx) => [tx.getId(), tx.toHex()]));
	const frozen = new Map<string, { tx_hash: string; tx_pos: number }>();
	const wallet = {
		network: 'regtest',
		send: async (): Promise<Ok<string>> => ok(''),
		listUtxos: (): typeof coins => coins,
		getPrivateKey: (): string => key.toWIF(),
		getChangeAddress: async (): Promise<Ok<{ address: string }>> =>
			ok({ address: payment.address! }),
		isUtxoFrozen: (txid: string, index: number): boolean =>
			frozen.has(`${txid}:${index}`),
		freezeUtxo: async (p: {
			txid: string;
			index: number;
		}): Promise<Ok<string>> => {
			frozen.set(`${p.txid}:${p.index}`, { tx_hash: p.txid, tx_pos: p.index });
			return ok('frozen');
		},
		unfreezeUtxo: async (p: {
			txid: string;
			index: number;
		}): Promise<Ok<string>> => {
			frozen.delete(`${p.txid}:${p.index}`);
			return ok('unfrozen');
		},
		listFrozenUtxos: (): { tx_hash: string; tx_pos: number }[] => [
			...frozen.values()
		],
		electrum: {
			getTransactions: async (params: {
				txHashes: { tx_hash: string }[];
			}): Promise<Ok<unknown>> =>
				ok({
					data: params.txHashes.map((t) => ({
						data: { tx_hash: t.tx_hash },
						result: { txid: t.tx_hash, hex: hex.get(t.tx_hash) }
					}))
				})
		}
	};
	return { wallet, coins };
}

/**
 * The real store code over a stub journal: channel `aa..` reserves `held`
 * through a well-formed `funding-reserved`, channel `bb..` does not read.
 */
function storeWith(held: string): SqliteStorage {
	const store = Object.create(SqliteStorage.prototype) as Record<
		string,
		unknown
	>;
	Object.defineProperty(store, 'supportsAssetConversion', { value: true });
	const digest = 'cc'.repeat(32);
	Object.assign(store, {
		walletHeldReported: new Set<string>(),
		spliceWalletOutpoints: (): Set<string> => new Set<string>(),
		conversionChannels: (): string[] => ['aa'.repeat(32), 'bb'.repeat(32)],
		finalJournal: (): unknown => ({
			read: (_scope: string, id: string): { records: unknown[] } => ({
				records:
					id === 'aa'.repeat(32)
						? [
								{
									kind: 'conversion-exits',
									digest,
									stateNumber: '0',
									parent: {},
									candidate: {}
								},
								{ kind: 'funding-reserved', digest, localOutpoints: [held] }
						  ]
						: [{ kind: 'conversion-other', digest }]
			})
		})
	});
	return store as unknown as SqliteStorage;
}

describe('Conversion wallet funding held (#2151 Step 4c1, 6.3, v2.3)', () => {
	it('a fee bump with an unreadable conversion scope still selects a coin, leaves out only the readable reservation, and reports T.walletHeld once; a splice-in fails closed', async () => {
		const { wallet, coins } = makeWallet();
		const held = coins[0].tx_hash + ':0';
		const store = storeWith(held);
		const reports: string[] = [];
		const asked: unknown[] = [];
		const provider = new WalletFundingProvider(wallet as never, {
			finalOpeningCandidates: (): never[] => [],
			// As the node wires it.
			finalSpliceOutpoints: (options): ReadonlySet<string> => {
				asked.push(options);
				return store.loadFinalSpliceWalletOutpoints(
					options?.tolerant
						? { tolerant: true, report: (text) => reports.push(text) }
						: undefined
				);
			}
		});
		expect(() => store.loadFinalSpliceWalletOutpoints()).to.throw(WALLET_HELD);

		// Each bump pledges the coin it selects, so the second takes the third.
		for (const round of [1, 2]) {
			const bump = await provider.selectFeeBumpInputs(1_000n, 1_000);
			expect(bump.inputs, 'a coin is selected').to.have.length(1);
			expect(
				bitcoin.Transaction.fromBuffer(bump.inputs[0].prevTx).getId(),
				'the coin the readable reservation does not hold'
			).to.equal(coins[round].tx_hash);
		}
		expect(reports, 'reported once').to.deep.equal([WALLET_HELD]);
		expect(asked.some((o) => (o as { tolerant?: boolean })?.tolerant)).to.equal(
			true
		);

		await rejects(
			() => provider.selectSpliceInputs(1_000n, 1_000),
			(e: Error) => e.message === WALLET_HELD
		);
	});
});
