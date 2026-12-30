/**
 * The fee estimate a final wallet goes by. On regtest a test may have it come
 * from the Electrum server (`estimateFeesOnRegtest`); and the chain backend
 * says how old it is, or that there is none yet.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import {
	btcPerKbToSatPerVbyte,
	EAvailableNetworks,
	err,
	IOnchainFees,
	ok,
	Result,
	Wallet
} from '../src';
import { ElectrumBackend } from '../src/lightning/chain/electrum-backend';
import { defaultFeesShape } from '../src/shapes';

const HTTP = {
	fastestFee: 40,
	halfHourFee: 30,
	hourFee: 20,
	minimumFee: 10
};
const SERVER: { [blocks: number]: number } = {
	2: 0.0002,
	6: 0.0001,
	24: 0.00005,
	144: 0.00001
};
const RATES = { fast: 20, normal: 10, slow: 5, minimum: 1 };

interface IFake {
	network?: EAvailableNetworks;
	estimateFeesOnRegtest?: boolean;
	source?: 'electrum' | 'http' | 'auto';
	connected?: boolean;
	answers?: boolean;
	fees?: IOnchainFees;
}

/** A Wallet for fee estimation only, which no test ever connects. */
function fake({
	network = EAvailableNetworks.regtest,
	estimateFeesOnRegtest,
	source = 'auto',
	connected = true,
	answers = true,
	fees = { ...defaultFeesShape }
}: IFake = {}): { wallet: Wallet; backend: ElectrumBackend; asked: number[] } {
	const asked: number[] = [];
	const wallet = Object.create(Wallet.prototype);
	const electrum = {
		wallet,
		connectedToElectrum: connected,
		getFeeEstimate: async (blocks: number): Promise<Result<number>> => {
			asked.push(blocks);
			return answers
				? ok(btcPerKbToSatPerVbyte(SERVER[blocks]))
				: err('no estimate');
		}
	};
	Object.assign(wallet, {
		_network: network,
		feeEstimationSource: source,
		feeEstimates: fees,
		electrum,
		logger: { warn: (): void => undefined },
		saveWalletData: async (): Promise<string> => ''
	});
	if (estimateFeesOnRegtest !== undefined)
		wallet.estimateFeesOnRegtest = estimateFeesOnRegtest;
	return {
		wallet,
		asked,
		backend: new ElectrumBackend(electrum as never)
	};
}

describe('The fee estimate of a final wallet', () => {
	const realFetch = global.fetch;
	let fetched: string[] = [];
	let http: unknown = HTTP;
	beforeEach((): void => {
		fetched = [];
		http = HTTP;
		global.fetch = (async (url: string) => {
			fetched.push(String(url));
			if (!http) throw new Error('down');
			return { json: async (): Promise<unknown> => http };
		}) as unknown as typeof fetch;
	});
	afterEach((): void => {
		global.fetch = realFetch;
	});
	const rates = ({ timestamp: _, ...rest }: IOnchainFees): unknown => rest;

	describe('on regtest, with estimateFeesOnRegtest', () => {
		for (const source of ['electrum', 'http', 'auto'] as const) {
			it(`comes from the Electrum server and never over HTTP (${source})`, async () => {
				const { wallet, asked } = fake({ estimateFeesOnRegtest: true, source });
				const before = Date.now();
				const fees = await wallet.fetchFeeEstimates();
				expect(rates(fees)).to.deep.equal(RATES);
				expect(fees.timestamp).to.be.within(before, Date.now());
				expect(asked).to.deep.equal([2, 6, 24, 144]);
				expect(fetched).to.deep.equal([]);
			});

			it(`stays as it was when the server cannot say (${source})`, async () => {
				for (const over of [{ connected: false }, { answers: false }]) {
					const fees = { ...RATES, timestamp: 5 };
					const { wallet } = fake({
						estimateFeesOnRegtest: true,
						source,
						fees,
						...over
					});
					expect(await wallet.fetchFeeEstimates()).to.deep.equal(fees);
					expect(fetched).to.deep.equal([]);
				}
			});
		}
	});

	it('on regtest is made up without the option, and no server is asked', async () => {
		for (const estimateFeesOnRegtest of [undefined, false]) {
			const { wallet, asked } = fake({ estimateFeesOnRegtest });
			expect(rates(await wallet.fetchFeeEstimates())).to.deep.equal(
				rates(defaultFeesShape)
			);
			expect([asked, fetched]).to.deep.equal([[], []]);
		}
	});

	for (const network of [
		EAvailableNetworks.bitcoin,
		EAvailableNetworks.testnet,
		EAvailableNetworks.signet
	])
		it(`on ${network} comes from the same places whatever the option says`, async () => {
			for (const source of ['electrum', 'http', 'auto'] as const)
				for (const connected of [true, false]) {
					const seen: unknown[] = [];
					for (const estimateFeesOnRegtest of [undefined, true]) {
						const { wallet, asked } = fake({
							network,
							source,
							connected,
							estimateFeesOnRegtest,
							fees: { ...RATES, timestamp: 5 }
						});
						fetched = [];
						const fees = rates(await wallet.fetchFeeEstimates());
						seen.push({ fees, asked, fetched });
					}
					expect(seen[1], `${source} ${connected}`).to.deep.equal(seen[0]);
				}
		});

	describe("the chain backend's last estimate", () => {
		it('has its time, by the target', async () => {
			const { wallet, backend } = fake({ estimateFeesOnRegtest: true });
			await wallet.updateFeeEstimates(true);
			const { timestamp } = wallet.feeEstimates;
			for (const [blocks, satPerVbyte] of [
				[1, 20],
				[2, 20],
				[3, 10],
				[6, 10],
				[7, 5],
				[144, 5]
			])
				expect(backend.lastEstimate(blocks)).to.deep.equal({
					satPerVbyte,
					timestamp
				});
		});

		it('is none until a server has answered, and stays the old one with its old time after that', async () => {
			for (const network of [
				EAvailableNetworks.bitcoin,
				EAvailableNetworks.testnet,
				EAvailableNetworks.regtest
			]) {
				http = undefined;
				const { wallet, backend } = fake({
					network,
					estimateFeesOnRegtest: true,
					answers: false
				});
				expect(backend.lastEstimate(6), `${network} at the start`).to.equal(
					null
				);
				await wallet.updateFeeEstimates(true);
				expect(backend.lastEstimate(6), `${network} all failed`).to.equal(null);
			}
			const old = { ...RATES, timestamp: Date.now() - 5 * 60 * 60 * 1000 };
			const { wallet, backend } = fake({
				network: EAvailableNetworks.bitcoin,
				answers: false,
				fees: old
			});
			await wallet.updateFeeEstimates(true);
			expect(backend.lastEstimate(6)).to.deep.equal({
				satPerVbyte: 10,
				timestamp: old.timestamp
			});
		});

		it('is asked for again when the clock was set back, and is a new one then', async () => {
			const { wallet, backend, asked } = fake({ estimateFeesOnRegtest: true });
			await wallet.updateFeeEstimates(true);
			await wallet.updateFeeEstimates();
			expect(asked, 'once a minute at most').to.have.length(4);
			const now = Date.now() - 60 * 60 * 1000;
			const clock = sinon.stub(Date, 'now').returns(now);
			try {
				for (let n = 0; n < 2; n++) await wallet.updateFeeEstimates();
				expect(asked).to.have.length(8);
				expect(backend.lastEstimate(6)).to.deep.equal({
					satPerVbyte: 10,
					timestamp: now
				});
			} finally {
				clock.restore();
			}
		});

		it('is none on regtest without the option, since that number is made up at every look', async () => {
			const { wallet, backend } = fake();
			await wallet.updateFeeEstimates(true);
			expect(wallet.feeEstimates.normal).to.equal(3);
			expect(backend.lastEstimate(6)).to.equal(null);
		});

		it('is none without a wallet, and for a rate that is none', () => {
			expect(new ElectrumBackend({} as never).lastEstimate(6)).to.equal(null);
			for (const normal of [0, -1, NaN]) {
				const { backend } = fake({
					network: EAvailableNetworks.bitcoin,
					fees: { ...RATES, normal, timestamp: Date.now() }
				});
				expect(backend.lastEstimate(6)).to.equal(null);
			}
		});
	});
});
