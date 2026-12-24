/**
 * Issue #2168: the replies of the blocking pay routes said "failed: unknown"
 * for a payment that failed with no onion failure code, dropping the reason
 * the engine keeps in failureReason.
 *
 * Offline suite: the daemon boots against an unreachable Electrum server. The
 * expired invoice is refused by the real engine. The other cases stub the
 * engine's senders to leave a PENDING record and then fail it.
 *
 * Issue #2291: POST /keysend also dropped the failure code itself, so a
 * permanent failure answered a retryable 502.
 */

import { expect } from 'chai';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { BeignetNode } from '../../src/cli/beignet-node';
import { startDaemon } from '../../src/cli/daemon';
import { describeFailureCode } from '../../src/cli/errors';
import { encode as encodeInvoice } from '../../src/lightning/invoice/encode';
import {
	DEFAULT_MIN_FINAL_CLTV_EXPIRY,
	Network
} from '../../src/lightning/invoice/types';
import {
	IPaymentInfo,
	PaymentDirection,
	PaymentStatus
} from '../../src/lightning/node/types';

// Same rationale as tests/cli/pay-offer-limits.test.ts: a refused loopback
// connect returns instantly, where the regtest default is a public host.
const OFFLINE_ELECTRUM = {
	electrumHost: '127.0.0.1',
	electrumPort: 65529,
	electrumTls: false
};

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const PUBKEY = '02' + '11'.repeat(32);

const REASON = 'Insufficient balance: the peer reserve is not met';

/** UPDATE|7 */
const TEMPORARY_CHANNEL_FAILURE = 0x1007;

/** PERM|15 */
const INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS = 0x400f;

type Failure = Pick<IPaymentInfo, 'failureCode' | 'failureReason'>;

type Engine = {
	payments: Map<string, IPaymentInfo>;
	sendPayment: (...args: unknown[]) => unknown;
	sendKeysend: (...args: unknown[]) => unknown;
	requestInvoice: (...args: unknown[]) => Promise<unknown>;
	payBolt12Invoice: (...args: unknown[]) => unknown;
	emit: (event: string, info: unknown) => boolean;
};

type Reply = {
	status: number;
	error: { code: string; message: string; failureCode?: number };
};

const invoice = (paymentHash: Buffer, timestamp: number): string =>
	encodeInvoice({
		network: Network.REGTEST,
		amountMsat: 1_000_000n,
		timestamp,
		paymentHash,
		paymentSecret: crypto.randomBytes(32),
		description: 'failure reason',
		expiry: 3600,
		minFinalCltvExpiry: DEFAULT_MIN_FINAL_CLTV_EXPIRY,
		privateKey: crypto.createHash('sha256').update('payee').digest()
	});

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

describe('the pay routes carry a local failure reason (#2168)', function () {
	this.timeout(30_000);

	let tmpDir: string;
	let server: http.Server;
	let node: BeignetNode;
	let port: number;
	let real: Pick<
		Engine,
		'sendPayment' | 'sendKeysend' | 'requestInvoice' | 'payBolt12Invoice'
	>;

	const engine = (): Engine => (node as unknown as { node: Engine }).node;

	const post = (
		route: string,
		body: Record<string, unknown>,
		headers: Record<string, string> = {}
	): Promise<Reply> =>
		new Promise((resolve, reject) => {
			const payload = JSON.stringify(body);
			const req = http.request(
				{
					hostname: '127.0.0.1',
					port,
					path: route,
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'Content-Length': Buffer.byteLength(payload),
						...headers
					}
				},
				(res) => {
					const chunks: Buffer[] = [];
					res.on('data', (chunk: Buffer) => chunks.push(chunk));
					res.on('end', () => {
						const parsed = JSON.parse(Buffer.concat(chunks).toString());
						resolve({ status: res.statusCode!, error: parsed.error });
					});
				}
			);
			req.on('error', reject);
			req.write(payload);
			req.end();
		});

	/** A PENDING record for the hash that fails once the caller is waiting. */
	const failsLater = (paymentHash: Buffer, failure: Failure): IPaymentInfo => {
		const record: IPaymentInfo = {
			paymentHash,
			amountMsat: 1_000_000n,
			status: PaymentStatus.PENDING,
			direction: PaymentDirection.OUTGOING,
			createdAt: Date.now()
		};
		engine().payments.set(paymentHash.toString('hex'), record);
		setImmediate(() => {
			Object.assign(record, failure, {
				status: PaymentStatus.FAILED,
				completedAt: Date.now()
			});
			engine().emit('payment:failed', record);
		});
		return record;
	};

	before(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-reason-2168-'));
		({ server, node } = await startDaemon({
			mnemonic: MNEMONIC,
			network: 'regtest',
			dataDir: tmpDir,
			logLevel: 'silent',
			rapidGossipSync: false,
			autoGossipSync: false,
			daemonPort: 0,
			...OFFLINE_ELECTRUM
		}));
		port = (server.address() as AddressInfo).port;
		const { sendPayment, sendKeysend, requestInvoice, payBolt12Invoice } =
			engine();
		real = { sendPayment, sendKeysend, requestInvoice, payBolt12Invoice };
	});

	afterEach(() => {
		Object.assign(engine(), real);
	});

	after(async () => {
		server?.close();
		await node?.destroy();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('POST /invoice/pay says why the engine refused an expired invoice', async () => {
		const timestamp = nowSeconds() - 7200;
		const reply = await post('/invoice/pay', {
			bolt11: invoice(crypto.randomBytes(32), timestamp)
		});
		expect(reply.error.code).to.equal('PAYMENT_FAILED');
		expect(reply.error.message).to.equal(
			`Payment failed: Invoice expired at ${new Date(
				(timestamp + 3600) * 1000
			).toISOString()}`
		);
		expect(reply.error).to.not.have.property('failureCode');
	});

	const routes: Array<{
		route: string;
		prefix: string;
		pay: (failure: Failure) => Promise<Reply>;
	}> = [
		{
			route: '/invoice/pay',
			prefix: 'Payment failed',
			pay: (failure): Promise<Reply> => {
				const paymentHash = crypto.randomBytes(32);
				engine().sendPayment = (): unknown => failsLater(paymentHash, failure);
				return post('/invoice/pay', {
					bolt11: invoice(paymentHash, nowSeconds())
				});
			}
		},
		{
			route: '/keysend',
			prefix: 'Keysend failed',
			pay: (failure): Promise<Reply> => {
				engine().sendKeysend = (): unknown =>
					failsLater(crypto.randomBytes(32), failure);
				return post('/keysend', { pubkey: PUBKEY, amountSats: 1_000 });
			}
		},
		{
			route: '/offer/pay',
			prefix: 'Payment failed',
			pay: (failure): Promise<Reply> => {
				const paymentHash = crypto.randomBytes(32);
				engine().requestInvoice = async (): Promise<unknown> => ({
					paymentHash,
					amount: 1_000_000n
				});
				engine().payBolt12Invoice = (): unknown =>
					failsLater(paymentHash, failure);
				return post('/offer/pay', {
					offer: node.createOffer({ description: 'failure reason' }).encoded
				});
			}
		}
	];

	for (const { route, prefix, pay } of routes) {
		it(`POST ${route} carries failureReason when there is no failure code`, async () => {
			const { error } = await pay({ failureReason: REASON });
			expect(error.code).to.equal('PAYMENT_FAILED');
			expect(error.message).to.equal(`${prefix}: ${REASON}`);
			expect(error).to.not.have.property('failureCode');
		});

		it(`POST ${route} still describes an onion failure code, over any reason`, async () => {
			const { error } = await pay({
				failureCode: TEMPORARY_CHANNEL_FAILURE,
				failureReason: REASON
			});
			expect(error.message).to.equal(
				`${prefix}: ${describeFailureCode(TEMPORARY_CHANNEL_FAILURE)}`
			);
		});

		it(`POST ${route} says unknown when the engine gave neither`, async () => {
			const { error } = await pay({});
			expect(error.message).to.equal(`${prefix}: unknown`);
		});

		it(`POST ${route} answers 409 for a PERM failure code and 502 for a temporary one`, async () => {
			const permanent = await pay({
				failureCode: INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS
			});
			expect(permanent.status).to.equal(409);
			expect(permanent.error.code).to.equal('PAYMENT_FAILED');
			expect(permanent.error.failureCode).to.equal(
				INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS
			);

			const temporary = await pay({ failureCode: TEMPORARY_CHANNEL_FAILURE });
			expect(temporary.status).to.equal(502);
			expect(temporary.error.code).to.equal('PAYMENT_FAILED');
			expect(temporary.error.failureCode).to.equal(TEMPORARY_CHANNEL_FAILURE);
		});
	}

	for (const { failureCode, status } of [
		{ failureCode: INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS, status: 409 },
		{ failureCode: TEMPORARY_CHANNEL_FAILURE, status: 502 }
	]) {
		it(`a keyed POST /keysend answers ${status} with its failure code, and so does its replay`, async () => {
			let sends = 0;
			engine().sendKeysend = (): unknown => {
				sends++;
				return failsLater(crypto.randomBytes(32), { failureCode });
			};
			const send = (): Promise<Reply> =>
				post(
					'/keysend',
					{ pubkey: PUBKEY, amountSats: 1_000 },
					{ 'X-Idempotency-Key': `keysend-2291-${failureCode}` }
				);

			const first = await send();
			expect(first.status).to.equal(status);
			expect(first.error.code).to.equal('PAYMENT_FAILED');
			expect(first.error.failureCode).to.equal(failureCode);

			expect(await send()).to.deep.equal(first);
			expect(sends).to.equal(1);
		});
	}
});
