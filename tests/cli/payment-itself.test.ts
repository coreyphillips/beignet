/**
 * What the daemon says of a payment of the node to itself: a word of its own
 * in place of sent or received, both ways in its row, its fee alone against
 * the daily limit, and no part in any total.
 *
 * Offline: the node boots against an Electrum server that is not there, and
 * the records are put where the engine has them.
 */
import { expect } from 'chai';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BeignetNode } from '../../src/cli/beignet-node';
import { getRelayedEvents } from '../../src/cli/daemon';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import {
	PaymentDirection,
	PaymentStatus,
	type AuxiliaryPaymentGate,
	type IPaymentInfo
} from '../../src/lightning/node/types';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';

const GOLD = 'a1'.repeat(32);
const OUT = '11'.repeat(32);
const IN = '22'.repeat(32);

describe('A payment of the node to itself, as the daemon says it', function () {
	this.timeout(30_000);
	let dir: string;
	let node: BeignetNode;
	let engine: LightningNode;
	let storage: SqliteStorage;
	before(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beignet-itself-'));
		node = await BeignetNode.create({
			mnemonic:
				'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
			network: 'regtest',
			dataDir: dir,
			logLevel: 'silent',
			rapidGossipSync: false,
			autoGossipSync: false,
			electrumHost: '127.0.0.1',
			electrumPort: 65528,
			electrumTls: false,
			dailySpendLimitSats: 1_000
		});
		({ node: engine, storage } = node as unknown as {
			node: LightningNode;
			storage: SqliteStorage;
		});
	});
	after(async () => {
		await node?.destroy();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	let at = 1_700_000_000_000;
	/** A record, in the engine's memory as well unless it is `pruned`. */
	const keep = (extra: Partial<IPaymentInfo>, pruned = false): string => {
		const record: IPaymentInfo = {
			paymentHash: crypto.randomBytes(32),
			amountMsat: 5_001_005n,
			status: PaymentStatus.COMPLETED,
			direction: PaymentDirection.OUTGOING,
			createdAt: ++at,
			...extra
		};
		const hash = record.paymentHash.toString('hex');
		storage.savePayment(hash, record);
		if (!pruned) engine['payments'].set(hash, record);
		return hash;
	};
	/** Five thousand sats go out and seven units come in. */
	const swap: Partial<IPaymentInfo> = {
		itself: {
			out: { channelId: OUT, msat: 5_001_005n },
			in: {
				channelId: IN,
				msat: 1_000_000n,
				units: [{ assetId: GOLD, units: 7n }]
			},
			feeMsat: 1_005n
		}
	};

	it('has both ways in its row, and a word of its own', () => {
		const said = {
			amountSats: 5_002,
			feeSats: 2,
			direction: 'ITSELF',
			itself: {
				out: { channelId: OUT, msat: '5001005' },
				in: {
					channelId: IN,
					msat: '1000000',
					units: [{ assetId: GOLD, units: '7' }]
				},
				feeMsat: '1005'
			}
		};
		for (const pruned of [false, true]) {
			const { paymentHash, status, createdAt, ...row } = node.getPayment(
				keep(swap, pruned)
			)!;
			expect([paymentHash.length, status, createdAt]).to.deep.equal([
				64,
				'COMPLETED',
				at
			]);
			expect(row).to.deep.equal(said);
		}
		// Units that go out: the bitcoin of their HTLC is what went.
		const back = node.getPayment(
			keep({
				status: PaymentStatus.FAILED,
				failureCode: 0x1007,
				amountMsat: 1_000_000n,
				auxiliary: true,
				auxiliaryValueMsat: 5_001_005n,
				itself: {
					out: {
						channelId: IN,
						msat: 1_000_000n,
						units: [{ assetId: GOLD, units: 7n }]
					},
					feeMsat: 1_005n,
					failed: 'in'
				}
			})
		)!;
		expect([
			back.direction,
			back.status,
			back.failureCode,
			back.amountSats,
			back.itself
		]).to.deep.equal([
			'ITSELF',
			'FAILED',
			0x1007,
			1_000,
			{
				out: {
					channelId: IN,
					msat: '1000000',
					units: [{ assetId: GOLD, units: '7' }]
				},
				feeMsat: '1005',
				failed: 'in'
			}
		]);
	});

	it('is listed by that word, and not among what was sent or received', () => {
		const since = at + 1;
		const hashes: Record<string, string[]> = {};
		for (const pruned of [false, true])
			for (const [word, extra] of [
				['OUTGOING', {}],
				['INCOMING', { direction: PaymentDirection.INCOMING }],
				['ITSELF', swap]
			] as const)
				(hashes[word] ??= []).unshift(keep(extra, pruned));
		for (const [direction, wanted] of Object.entries(hashes))
			expect(
				node
					.listPayments({ since, direction: direction as 'OUTGOING' })
					.map((p) => p.paymentHash),
				direction
			).to.deep.equal(wanted);
		expect(node.listPayments({ since })).to.have.length(6);
	});

	it('is in no total', () => {
		const before = node.getStats();
		keep(swap);
		keep({
			status: PaymentStatus.FAILED,
			itself: { ...swap.itself!, in: undefined, failed: 'out' }
		});
		const { uptimeMs: _, ...now } = node.getStats();
		const { uptimeMs: __, ...was } = before;
		expect(now).to.deep.equal(was);
	});

	it('pays its invoice', () => {
		for (const pruned of [false, true]) {
			const { paymentHash } = engine.createInvoice({
				amountMsat: 5_000_000n,
				description: 'swap'
			});
			const hash = paymentHash.toString('hex');
			const statusOf = (): unknown[] => [
				node.getInvoice(hash)!.status,
				node.listInvoices().find((i) => i.paymentHash === hash)!.status
			];
			expect(statusOf()).to.deep.equal(['PENDING', 'PENDING']);
			keep({ ...swap, paymentHash }, pruned);
			if (pruned) engine['payments'].delete(hash);
			expect(statusOf()).to.deep.equal(['PAID', 'PAID']);
		}
	});

	it('is charged its fee alone, and told once', () => {
		const spent = (): number[] => {
			const { spentSats } = node.getDailySpendInfo();
			return [spentSats, node['_pendingSpendSats']];
		};
		const told: unknown[] = [];
		for (const event of [
			'payment:itself',
			'payment:sent',
			'payment:received',
			'payment:failed',
			'invoice:settled'
		] as const)
			node.on(event, (info: { paymentHash: string }): void => {
				told.push([event, info.paymentHash]);
			});
		const paymentHash = crypto.randomBytes(32);
		const gate = (
			node as unknown as { admitAssetPayment: AuxiliaryPaymentGate }
		).admitAssetPayment.bind(node);
		const asked = {
			paymentHash,
			channelId: Buffer.alloc(32, 1),
			amountMsat: 5_000_000n,
			wireAmountMsat: 1_000_000n,
			routeAmountMsat: 5_001_005n,
			totalMsat: 5_000_000n,
			htlcId: 0n
		};
		// Five thousand sats are above the day's thousand.
		expect(gate(asked)).to.have.property('reason', 'SPENDING_LIMIT_EXCEEDED');
		expect(spent()).to.deep.equal([0, 0]);
		expect(gate({ ...asked, toItself: true })).to.equal(undefined);
		expect(spent()).to.deep.equal([0, 2]);
		const hash = keep({
			...swap,
			paymentHash,
			auxiliary: true,
			metadata: {
				_auxiliaryPartsSent: JSON.stringify({
					[`${'01'.repeat(32)}:offered-0`]: {
						route: '5001005',
						wire: '1000000',
						set: 1
					}
				}),
				_auxiliaryPartAmounts: JSON.stringify({
					[`${'01'.repeat(32)}:offered-0`]: '5000000'
				})
			}
		});
		engine.emit('payment:itself', engine.getPayment(paymentHash)!);
		expect(spent()).to.deep.equal([2, 0]);
		expect(told).to.deep.equal([['payment:itself', hash]]);
	});

	it('is over or under way by its record, though its preimage is known', () => {
		for (const [status, wanted] of [
			[PaymentStatus.PENDING, 'live'],
			[PaymentStatus.FAILED, 'gone'],
			[PaymentStatus.COMPLETED, 'settled']
		] as const) {
			const { paymentHash } = engine.createInvoice({
				amountMsat: 5_000_000n,
				description: 'swap'
			});
			const hash = keep({ ...swap, paymentHash, status });
			expect(storage.loadPreimage(hash), 'its invoice').to.not.equal(null);
			expect(node.paymentOutcome(hash)).to.equal(wanted);
		}
	});

	it('reaches the event stream and the webhooks', () => {
		expect(getRelayedEvents()).to.include('payment:itself');
	});
});
