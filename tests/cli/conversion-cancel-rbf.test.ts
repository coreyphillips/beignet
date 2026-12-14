/**
 * #2151 Step 6c1, contract section 13 L8 as v1.1 item 9 and v1.2 item 5
 * rewrite it: no boost refusal is added, since the wallet's RBF already
 * refuses a transaction with an input it does not own. This pins that
 * refusal on a candidate-shaped transaction: a conversion candidate spends
 * the channel's shared funding output (a P2TR 2-of-2 the wallet cannot
 * sign) beside the wallet's own reserved coin, so `fetchRbfData` refuses it
 * and the daemon can never replace a candidate. The positive control is an
 * RBF of a transaction spending the wallet's coin alone.
 *
 * Wallet level and fully offline, on the model of
 * tests/sweep-pricing-and-boost-guard.test.ts: the wallet is created with
 * remainOffline, and `electrum.getTransactions` answers from fixed verbose
 * results tagged with the request they answer.
 */

import { expect } from 'chai';
import net from 'net';
import tls from 'tls';
import sinon from 'sinon';
import { address as bitcoinAddress } from 'bitcoinjs-lib';
import {
	EAddressType,
	EAvailableNetworks,
	IUtxo,
	Wallet,
	createMemoryStorage,
	ok
} from '../../src';
import { ITxHash, TTxDetails } from '../../src/types/wallet';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const electrumOptions = { net, tls };

/** The channel's funding output: a P2TR output of keys the wallet does not hold. */
const SHARED = bitcoinAddress.toBech32(Buffer.alloc(32, 7), 1, 'bcrt');
/** The candidate's new funding output. */
const CANDIDATE_FUNDING = bitcoinAddress.toBech32(
	Buffer.alloc(32, 8),
	1,
	'bcrt'
);

const CANDIDATE_TXID = 'c1'.repeat(32);
const OWN_TXID = 'c2'.repeat(32);
const PARENT_TXID = 'aa'.repeat(32);
const COIN_TXID = 'bb'.repeat(32);

const REFUSAL =
	'Transaction spends an input this wallet does not own. Unable to RBF.';

describe('Conversion cancel L8 (#2151 Step 6c1, v1.2 item 5: the wallet refuses an RBF of a candidate)', function () {
	this.timeout(60000);

	let wallet: Wallet;

	const receiveAddress = (): string =>
		wallet.data.addressIndex[EAddressType.p2wpkh].address;
	const changeAddress = (): string =>
		wallet.data.changeAddressIndex[EAddressType.p2wpkh].address;

	/** Answers getTransactions from fixed verbose results, each tagged with its request. */
	const stubLookups = (results: Record<string, Partial<TTxDetails>>): void => {
		sinon.stub(wallet.electrum, 'getTransactions').callsFake(
			async ({ txHashes }: { txHashes: ITxHash[] }): Promise<never> =>
				ok({
					error: false,
					id: 0,
					method: 'getTransactions',
					network: 'regtest',
					data: txHashes.map(({ tx_hash }): unknown => ({
						id: 0,
						jsonrpc: '2.0',
						param: tx_hash,
						data: { tx_hash } as unknown as IUtxo,
						result: { txid: tx_hash, ...results[tx_hash] } as TTxDetails
					}))
				}) as never
		);
	};

	/** The parent funding output and the wallet's coin, both confirmed. */
	const parents = (): Record<string, Partial<TTxDetails>> => ({
		[PARENT_TXID]: {
			confirmations: 20,
			vout: [
				{ value: 0.01, n: 0, scriptPubKey: { address: SHARED } }
			] as unknown as TTxDetails['vout']
		},
		[COIN_TXID]: {
			confirmations: 10,
			vout: [
				{ value: 0.0001, n: 0, scriptPubKey: { address: receiveAddress() } }
			] as unknown as TTxDetails['vout']
		}
	});

	beforeEach(async (): Promise<void> => {
		const res = await Wallet.create({
			mnemonic: MNEMONIC,
			name: 'conversioncancelrbf',
			network: EAvailableNetworks.regtest,
			addressType: EAddressType.p2wpkh,
			rbf: true,
			storage: createMemoryStorage(),
			electrumOptions,
			remainOffline: true
		});
		if (res.isErr()) throw res.error;
		wallet = res.value;
		// The failed (offline) refresh still generates index-0 addresses.
		await wallet.refreshWallet({});
	});

	afterEach(async (): Promise<void> => {
		sinon.restore();
		await wallet?.stop();
	});

	it("L8. a candidate-shaped transaction (the channel's shared input and the wallet's coin) is refused by name; an RBF of the wallet's own coin is not (positive control)", async () => {
		stubLookups({
			...parents(),
			// The conversion candidate: the shared input first, as the stub
			// layout orders it, then the wallet's coin.
			[CANDIDATE_TXID]: {
				vin: [
					{ txid: PARENT_TXID, vout: 0 },
					{ txid: COIN_TXID, vout: 0 }
				] as TTxDetails['vin'],
				vout: [
					{ value: 0.0102, n: 0, scriptPubKey: { address: CANDIDATE_FUNDING } },
					{ value: 0.00008, n: 1, scriptPubKey: { address: changeAddress() } }
				] as unknown as TTxDetails['vout']
			},
			// A transaction of the wallet alone, spending the same coin.
			[OWN_TXID]: {
				vin: [{ txid: COIN_TXID, vout: 0 }] as TTxDetails['vin'],
				vout: [
					{ value: 0.00009, n: 0, scriptPubKey: { address: changeAddress() } }
				] as unknown as TTxDetails['vout']
			}
		});

		const refused = await wallet.fetchRbfData({ txid: CANDIDATE_TXID });
		expect(refused.isErr(), 'the candidate is refused').to.equal(true);
		if (refused.isOk()) return;
		expect(refused.error.message).to.equal(REFUSAL);

		const control = await wallet.fetchRbfData({ txid: OWN_TXID });
		if (control.isErr()) throw control.error;
		expect(
			control.value.inputs.map((i): string => i.tx_hash + ':' + i.index),
			"the wallet's own transaction rebuilds on its coin"
		).to.deep.equal([COIN_TXID + ':0']);
	});
});
