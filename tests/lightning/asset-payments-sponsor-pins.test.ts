/**
 * #2187 Step 6b, pins of the coin path's mutants (the worker's
 * mutants-<head>.log names each), on the test chain
 * (helpers/asset-payments-sponsor.ts). R's decided HTLC 0 (1,000 sat) on
 * S's commitment, at the watcher's default 10 sat/vB.
 *
 * - S2: a host that changes input 1's sequence, or output 1's script,
 *   before `signSweep`: it throws "Invalid Bitcoin asset HTLC payout
 *   template", nothing broadcast (the template's checks of the coin and
 *   the change).
 * - P2: R's only coin unconfirmed: the claim waits, the coin untaken
 *   (`confirmedOnly`).
 * - W3 (v1.1 SHOULD-3): a fee wallet without `restoreFeeBumpInputs`: T4,
 *   the wallet never asked.
 * - R5 (v1.1 SHOULD-3): `crash()` after the retain, the renewal of the
 *   retained payout throwing once: reported with T1, the payout broadcast
 *   again byte for byte; the payout itself pledged again. The host's copy
 *   had input 0's witness empty.
 * - H6 (v1.1 SHOULD-5): nine untold chain ends and a host refusing all:
 *   the next pass starts behind the eighth it tried.
 * - H7: a revoked commitment carrying an HTLC a later delivered round
 *   fulfilled, its output stood in with the preimage: no chain end and no
 *   fault.
 * - D1 (diff review MUST-1): the funding lineage read throws once, right
 *   after the selection: the claim is still broadcast within the next
 *   blocks (the coin path's one-call mark is not left set).
 * - D2 (diff review SHOULD-3): S's offered HTLC 0 timed out 6 deep, the
 *   chain-end append throwing once: the fault is reported and the send
 *   still reads FAILED (the leg's fail back is not skipped).
 * - D5 (diff review recheck R-1): a held HTLC on S's commitment timed out
 *   6 deep while the manager's received read throws once: the chain end
 *   is still written, read as revealed (round 3's F-3).
 *
 * Texts are literals.
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	carrierSat,
	outputOfValue,
	PERMISSIVE
} from './helpers/asset-payments-chain';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import {
	INVALID_TEMPLATE,
	T1,
	T4,
	chainEndText,
	expiryOf,
	outpointOf,
	pay,
	sponsorWorld,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// The lineage reader, replaced by D1 for one throw.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const view = require('../../src/lightning/chain/asset-splice-output-view') as {
	retainedAssetFundingLineage: (...a: unknown[]) => unknown;
};

describe('Routed asset payments: pins of the coin path (#2187 Step 6b, S2, P2, W3, R5, H6, H7, D1, D2, D5)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-sponsor-pins-');
	let c: ISponsorWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("S2. a host that changes input 1's sequence or output 1's script before signSweep: it throws the template text, nothing broadcast", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const changes: ((tx: Transaction) => void)[] = [
				(tx): void => {
					tx.ins[1].sequence = 0xffffffff;
				},
				(tx): void => {
					tx.outs[1].script = Buffer.concat([
						Buffer.of(0x00, 20),
						Buffer.alloc(20, 9)
					]);
				}
			];
			let h = 0;
			for (const [n, change] of changes.entries()) {
				c.host[R].kept.clear();
				c.host[R].onContext = (ctx): void => change(ctx.transaction);
				const before = c.w.nodeErrors[R].length;
				if (n === 0) h = await c.mine(parent);
				else await c.advanceTo(h + n);
				expect(
					c.w.nodeErrors[R].slice(before).filter((m) =>
						m.includes(INVALID_TEMPLATE)
					),
					'change ' + n
				).to.have.length(1);
				expect(c.spends(R, at)).to.deep.equal([]);
			}
		});
	});

	it("P2. R's only coin unconfirmed: the claim waits, the coin untaken", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			await c.mine(parent);
			// A confirmed output of no wallet, spent to R's wallet in the mempool.
			const source = new Transaction();
			source.version = 2;
			source.addInput(createHash('sha256').update('pin source').digest(), 0);
			source.addOutput(Buffer.from('0014' + 'ab'.repeat(20), 'hex'), 60_000);
			c.book.confirmed.push({ tx: source, height: c.book.tip });
			for (const chain of c.book.chains.values())
				(c.book as Any).seedAt(chain, source, c.book.tip);
			const coin = new Transaction();
			coin.version = 2;
			coin.addInput(source.getHash(), 0);
			coin.addOutput(c.wallet[R].script, 50_000);
			coin.setWitness(0, [Buffer.alloc(72), Buffer.alloc(33, 2)]);
			c.book.admit(coin, PERMISSIVE);
			expect(c.wallet[R].coins().map((x) => x.height)).to.deep.equal([0]);
			const claim = c
				.claimsOf(R, parent, 10)
				.find((x) => x.outputIndex === at.index)!;
			const answer = await claim.recover!().then(
				(tx) => 'payout ' + String(tx?.ins.length),
				(e: Error) => e.message
			);
			expect(answer.startsWith(T1)).to.equal(true);
			expect(answer).to.not.include(T4);
			expect(c.selections(R)).to.deep.equal([]);
		});
	});

	it('W3 (v1.1 SHOULD-3). a fee wallet without restoreFeeBumpInputs: T4, the wallet never asked', async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			(c.node(R) as Any).fundingProvider.restoreFeeBumpInputs = undefined;
			await c.mine(parent);
			expect(c.waits(R)).to.deep.equal([
				`${T1}${T4} (channel ${c.w.p.id}, output ${at.txid}:${at.index})`
			]);
			expect(c.selects[R]).to.deep.equal([]);
			expect(c.spends(R, at)).to.deep.equal([]);
		});
	});

	it('R5 (v1.1 SHOULD-3). crash() after the retain, its renewal throwing once: reported with T1, the payout again byte for byte, the payout pledged again', async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			await c.mine(parent);
			const first = c.spends(R, at);
			expect(first).to.have.length(1);
			const payout = first[0].toHex();
			c.failPledge[R] = (raw): boolean => raw === payout;
			const before = c.w.nodeErrors[R].length;
			await c.crash(R);
			expect(c.failPledge[R], 'the payout renewed').to.equal(undefined);
			expect(
				c.w.nodeErrors[R].slice(before).filter((m) => m.startsWith(T1))
			).to.deep.equal([
				`${T1}test: no pledge (channel ${c.w.p.id}, output ${at.txid}:${at.index})`
			]);
			expect(c.spends(R, at).map((t) => t.toHex())).to.deep.equal([
				payout,
				payout
			]);
			expect(c.pledges[R].filter((raw) => raw === payout)).to.have.length(1);
			expect(
				c.host[R].contexts.map(
					(x) => Transaction.fromHex(x.hex).ins[0].witness.length
				)
			).to.deep.equal([0]);
		});
	});

	it('H6 (v1.1 SHOULD-5). nine untold chain ends and a host refusing all: the next pass starts behind the eighth it tried', async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const S = c.S;
			const id = c.w.p.id;
			const store = c.store(S);
			for (let n = 0; n < 9; n++)
				store.appendAssetSpliceEvent(id, store.readAssetSpliceJournal(id), {
					kind: 'asset-update-chain-end',
					offeredBy: 'local',
					htlcId: String(100 + n),
					paymentHash: 'ee'.repeat(32),
					outcome: 'failed',
					allocations: []
				} as never);
			const asked: string[] = [];
			(c.manager(S) as Any).config.auxiliaryChannels.onHtlcResolved = (x: {
				htlcId: bigint;
			}): void => {
				asked.push(String(x.htlcId));
				throw new Error('host down');
			};
			(c.manager(S) as Any).assetUpdates.deliver(id);
			await c.w.settle();
			expect(asked).to.deep.equal([
				'100',
				'101',
				'102',
				'103',
				'104',
				'105',
				'106',
				'107'
			]);
			await c.w.block();
			expect(asked.slice(8)).to.deep.equal([
				'108',
				'100',
				'101',
				'102',
				'103',
				'104',
				'105',
				'106'
			]);
		});
	});

	it('H7. a revoked commitment carrying an HTLC a later delivered round fulfilled, stood in with the preimage: no chain end and no fault', async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const S = c.S;
			const x = await pay(c, 0, true);
			expect(c.w.receiver.node.settleHeldHtlc(x.hash)).to.equal(true);
			await c.w.settle();
			await c.w.block();
			const history = assetUpdateHistory(c.store(S), c.w.p.id);
			const n = [...history.states.keys()].find((k) =>
				history.states.get(k)!.htlcs.some((h) => h.offeredBy === 'local')
			)!;
			const revoked = Transaction.fromHex(
				history.states.get(n)!.members[0].remoteCommitment
			);
			await c.mine(revoked, PERMISSIVE);
			const before = c.w.nodeErrors[S].length;
			const h = await c.standIn(
				revoked,
				outputOfValue(revoked, carrierSat(0)),
				{
					preimage: x.preimage
				}
			);
			await c.advanceTo(h + 7);
			expect(c.chainEnds(S)).to.deep.equal([]);
			// The stub host's balance claims fail as at the base; nothing else.
			expect(
				c.w.nodeErrors[S].slice(before).filter(
					(m) => !m.startsWith('Stub asset host')
				)
			).to.deep.equal([]);
		});
	});

	it('D1 (diff review MUST-1). the lineage read throws once right after the selection: the claim is still broadcast within the next blocks', async () => {
		const real = view.retainedAssetFundingLineage;
		try {
			await withPaymentsSwitch(async () => {
				c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
				const R = c.R;
				c.refuseFulfils(R);
				await pay(c, 0);
				const p = (c.node(R) as Any).fundingProvider;
				const select = p.selectFeeBumpInputs.bind(p);
				let armed = false;
				p.selectFeeBumpInputs = async (...a: unknown[]): Promise<unknown> => {
					const r = await select(...a);
					armed = true;
					return r;
				};
				let thrown = 0;
				view.retainedAssetFundingLineage = (...a: unknown[]): unknown => {
					if (armed) {
						armed = false;
						thrown++;
						throw new Error('test: lineage read failed once');
					}
					return real(...a);
				};
				const parent = c.exit(c.S);
				const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
				const h = await c.mine(parent);
				for (let k = 1; k <= 3; k++) await c.advanceTo(h + k);
				expect(thrown).to.equal(1);
				expect(c.selections(R)).to.have.length(1);
				expect(c.host[R].contexts).to.have.length(1);
				expect(
					c.spends(R, at),
					'the claim is broadcast'
				).to.have.length.at.least(1);
			});
		} finally {
			view.retainedAssetFundingLineage = real;
		}
	});

	it('D2 (diff review SHOULD-3). the chain-end append throws once at the timeout 6 deep: reported, and the send still reads FAILED', async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const S = c.S;
			const x = await pay(c, 0, true);
			const E = expiryOf(c, 0);
			const parent = c.exit(c.R);
			await c.mine(parent);
			const store = c.store(S) as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const append = store.appendAssetSpliceEvent.bind(store);
			let thrown = 0;
			store.appendAssetSpliceEvent = (...a: unknown[]): unknown => {
				if (
					!thrown &&
					(a[2] as { kind?: string }).kind === 'asset-update-chain-end'
				) {
					thrown++;
					throw new Error('test: store fault');
				}
				return append(...a);
			};
			try {
				await c.advanceTo(E);
				const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)));
				await c.advanceTo(h + 7);
			} finally {
				delete store.appendAssetSpliceEvent;
			}
			expect(thrown).to.equal(1);
			expect(c.w.nodeErrors[S]).to.include('test: store fault');
			expect(c.w.sender.node.getPayment(x.hash)?.status).to.equal('FAILED');
		});
	});

	it("D5 (diff review recheck R-1). a held HTLC timed out 6 deep while the manager's received read throws once: the chain end is still written, revealed", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const R = c.R;
			await pay(c, 0, true);
			const E = expiryOf(c, 0);
			const parent = c.exit(c.S);
			await c.mine(parent);
			await c.advanceTo(E);
			const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)));
			await c.advanceTo(h + 5);
			expect(c.chainEnds(R)).to.deep.equal([]);
			const m = c.manager(R) as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			let thrown = 0;
			m.assetPaymentsReceivedHtlc = (): never => {
				delete m.assetPaymentsReceivedHtlc;
				thrown++;
				throw new Error('test: received read fails once');
			};
			try {
				await c.advanceTo(h + 6);
			} finally {
				delete m.assetPaymentsReceivedHtlc;
			}
			expect(thrown).to.equal(1);
			expect(c.chainEnds(R).map(chainEndText)).to.deep.equal([
				'peer 0 failed revealed=true'
			]);
		});
	});
});
