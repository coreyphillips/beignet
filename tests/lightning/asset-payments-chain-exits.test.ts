/**
 * #2187 Step 6a, contract section 13 with v1.1: the asset deadline arm of
 * `checkFinalHtlcDeadlines` (section 2) for a channel of the private
 * splice profile, in 4b's node pair: the opener S sends, the acceptor R
 * receives. Carriers are told apart by value (helpers/asset-payments-chain.ts).
 *
 * - G1 (guard, green at base; control X3): with the switch off, an HTLC
 *   between the stores past E + 6 gives no exit, and with the asset splice
 *   arm stubbed for the call the deadline pass reads no asset journal
 *   (v1.1 MUST-3).
 * - X1 (5, 6): R's decided HTLC, its fulfil refused by S's host: no exit at
 *   E - 19; at E - 18 R's exit, one broadcast, R's latest secured local
 *   commitment; none again at the next block.
 * - X2 (guard, green at base; control X1): R's undecided hold: its fail by
 *   time is in R's outbox from E - 19, and no exit at E - 18, E or E + 30.
 * - X3 (5, 6): S's offered HTLC that R holds, R away from E - 19 on (v1.1
 *   NIT-5): no exit at E + 5; at E + 6 S's exit.
 * - X4: S's add past S's offer and its signature of R's commitment, R's
 *   revocation dropped, so the add is in no acknowledged state: S's exit
 *   at E - 18, by the stalled round (section 2 c), before b's E + 6.
 * - X5: S's fee round past S's offer, R's commitment and revocation held:
 *   S's exit at the height where HTLC 0 is within 18, before E + 6; R,
 *   whose offer of the round is written too, exits by the same rule.
 * - X6 (5, 6; #2348): X1's exit, its request on R's device but refused by
 *   R's wallet: nothing sent while writes fail; the first scan after they
 *   recover saves the request and hands the exit to the watcher, once.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import { scratch } from './helpers/channel-type-pairs';
import {
	fee,
	paymentsSwitch,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { changeText, outboxOf } from './helpers/asset-payments-outbox';
import {
	payInvoice,
	profileNodePair,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	broadcastsOf,
	carrierOf,
	profileChainWorld,
	refuseFulfilsOf
} from './helpers/asset-payments-chain';

const COMMITMENT_SIGNED = 132;
const REVOKE_AND_ACK = 133;

const exitOf = (w: IProfileNodePair, i: 0 | 1): Buffer | undefined =>
	w.p.stores[i].loadFinalDaemonOpening(w.p.id)?.exitToBroadcast;
const exits = (w: IProfileNodePair): string =>
	`S ${exitOf(w, w.sender.side) ? 'exit' : '-'} R ${
		exitOf(w, w.receiver.side) ? 'exit' : '-'
	}`;
/** S's offered HTLC n's expiry. */
const expiryOf = (w: IProfileNodePair, n: bigint): number =>
	w.sender.manager
		.assetPaymentsOffered(w.p.channelId)!
		.htlcs.find((h) => h.id === n)!.cltvExpiry;

/** S pays R's invoice (a hold with `hold`) over HTLC n's carrier. */
async function pay(
	w: IProfileNodePair,
	n: number,
	o: { hold?: boolean } = {}
): Promise<Buffer> {
	const inv = w.receiver.node.createInvoice({
		amountMsat: 5000n,
		description: 'chain exits ' + n,
		...(o.hold && { hold: true })
	});
	payInvoice(w, inv, { wireAmountMsat: carrierOf(n) });
	await w.settle();
	return inv.paymentHash;
}

describe('Routed asset payments: the chain exits of a channel of the private splice profile (#2187 Step 6a, section 13 with v1.1, G1, X1 to X6)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-exits-');
	let w: IProfileNodePair | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
		s.release();
	});

	it('G1 (guard; control X3). with the switch off, an HTLC between the stores past E + 6 gives no exit, and with the asset splice arm stubbed the deadline pass reads no asset journal (v1.1 MUST-3)', async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 5 });
			await pay(w, 0, { hold: true });
		});
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// turns it off itself after the build.
		await withPaymentsSwitchOff(async () => {
			const pair = w!;
			const offered = outboxOf(pair.p.stores[pair.sender.side], pair.p.id);
			const htlc = offered.entries.find((e) => e.change.kind === 'add')!
				.change as { htlc: { cltvExpiry: number } };
			expect(paymentsSwitch().enabled).to.equal(false);
			const reads = [0, 0];
			for (const i of [0, 1] as const) {
				const store = pair.p.stores[i] as unknown as Record<string, unknown>;
				const read = (
					store.readAssetSpliceJournal as (...a: unknown[]) => unknown
				).bind(pair.p.stores[i]);
				store.readAssetSpliceJournal = (...a: unknown[]): unknown => {
					reads[i]++;
					return read(...a);
				};
			}
			const at = htlc.htlc.cltvExpiry + 10;
			for (const side of [pair.sender, pair.receiver]) {
				const m = side.manager as unknown as {
					assetSplice: { checkHtlcDeadlines: (...a: unknown[]) => void };
				};
				const was = m.assetSplice.checkHtlcDeadlines;
				m.assetSplice.checkHtlcDeadlines = (): void => undefined;
				try {
					(
						side.manager.checkFinalHtlcDeadlines.bind(side.manager) as (
							...a: unknown[]
						) => void
					)(at, 18, 6, undefined, (): boolean => true);
				} finally {
					m.assetSplice.checkHtlcDeadlines = was;
				}
			}
			expect(reads).to.deep.equal([0, 0]);
			await pair.jump(at);
			expect(exits(pair)).to.equal('S - R -');
		});
	});

	for (const g of [5, 6] as const)
		it(`X1 (${g}). R's decided HTLC, its fulfil refused by S's host: no exit at E - 19; at E - 18 R's exit, one broadcast, its latest secured local commitment; none again at the next block`, async () => {
			await withPaymentsSwitch(async () => {
				w = await profileNodePair(s, { generation: g });
				refuseFulfilsOf(w, w.receiver.side);
				const hash = await pay(w, 1);
				expect(w.receiver.node.getPayment(hash)?.status).to.equal('COMPLETED');
				const E = expiryOf(w, 0n);
				const sent = broadcastsOf(w.receiver.manager);
				await w.jump(E - 19);
				expect(exits(w)).to.equal('S - R -');
				await w.jump(E - 18);
				expect(exits(w)).to.equal('S - R exit');
				const exit = exitOf(w, w.receiver.side)!;
				expect(sent).to.have.length(1);
				expect(sent[0].equals(exit)).to.equal(true);
				const latest = assetUpdateHistory(w.p.stores[w.receiver.side], w.p.id)
					.latest!;
				expect(Transaction.fromBuffer(exit).getId()).to.equal(
					Transaction.fromHex(latest.members[0].localCommitment).getId()
				);
				await w.jump(E - 17);
				expect(sent).to.have.length(1);
				expect(exits(w)).to.equal('S - R exit');
			});
		});

	it("X2 (guard; control X1). R's undecided hold: its fail by time is in R's outbox from E - 19, and no exit at E - 18, E or E + 30", async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 5 });
			await pay(w, 0, { hold: true });
			const E = expiryOf(w, 0n);
			await w.jump(E - 19);
			expect(
				outboxOf(w.p.stores[w.receiver.side], w.p.id).entries.map((e) =>
					changeText(e.change)
				)
			).to.deep.equal(['fail 0']);
			for (const h of [E - 18, E, E + 30]) {
				await w.jump(h);
				expect(exits(w)).to.equal('S - R -');
			}
		});
	});

	for (const g of [5, 6] as const)
		it(`X3 (${g}). S's offered HTLC that R holds, R away from E - 19 on: no exit at E + 5; at E + 6 S's exit`, async () => {
			await withPaymentsSwitch(async () => {
				w = await profileNodePair(s, { generation: g });
				await pay(w, 0, { hold: true });
				const E = expiryOf(w, 0n);
				await w.jump(E - 20);
				w.cut();
				await w.jump(E - 19);
				await w.jump(E + 5);
				expect(exits(w)).to.equal('S - R -');
				await w.jump(E + 6);
				expect(exits(w)).to.equal('S exit R -');
			});
		});

	it("X4. S's add past S's offer and its signature of R's commitment, R's revocation dropped: S's exit at E - 18 by the stalled round, before E + 6", async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			w.p.link.drop((m) => m.from === R && m.type === REVOKE_AND_ACK);
			await pay(w, 0, { hold: true });
			const head = w.p.stores[w.sender.side].assetSpliceUpdateHead(w.p.id);
			expect(head.inProgress).to.not.equal(undefined);
			expect(head.committed?.htlcs ?? []).to.deep.equal([]);
			const E = w.tip() + 144;
			await w.jump(E - 19);
			expect(exits(w)).to.equal('S - R -');
			await w.jump(E - 18);
			expect(exits(w)).to.equal('S exit R -');
		});
	});

	it("X5. S's fee round past S's offer, R's commitment and revocation held: S's exit where HTLC 0 is within 18, before E + 6", async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 5 });
			await pay(w, 0, { hold: true });
			const E = expiryOf(w, 0n);
			const R = w.receiver.side;
			w.p.link.hold(
				(m) =>
					m.from === R &&
					(m.type === COMMITMENT_SIGNED || m.type === REVOKE_AND_ACK)
			);
			void (
				w.sender.manager as ChannelManager & {
					startAssetSpliceUpdate(id: Buffer, c: unknown[]): Promise<unknown>;
				}
			)
				.startAssetSpliceUpdate(w.p.channelId, [fee(400)])
				.catch(() => undefined);
			await w.settle();
			const S = w.sender.side;
			const head = w.p.stores[S].assetSpliceUpdateHead(w.p.id);
			expect(head.inProgress).to.not.equal(undefined);
			expect(
				assetUpdateHistory(w.p.stores[S], w.p.id).stages.has(
					head.nextNumber + '/offer'
				)
			).to.equal(true);
			await w.jump(E - 19);
			expect(exits(w)).to.equal('S - R -');
			await w.jump(E - 18);
			// R staged its offer of the round too, so it exits by the same rule.
			expect(exits(w)).to.equal('S exit R exit');
		});
	});

	for (const g of [5, 6] as const)
		it(`X6 (${g}). R's exit at E - 18 that its wallet cannot save: nothing sent while writes fail; the first scan after they recover saves the request and sends the exit once (#2348)`, async () => {
			await withPaymentsSwitch(async () => {
				const c = await profileChainWorld(s, { generation: g });
				w = c.w;
				c.refuseFulfils(c.R);
				await pay(w, 1);
				const E = expiryOf(w, 0n);
				const store = c.store(c.R);
				const opening = (): ReturnType<typeof store.loadFinalDaemonOpening> =>
					store.loadFinalDaemonOpening(c.w.p.id);
				await c.advanceTo(E - 19);
				expect(store.loadFinalFundingExits(w.p.id)).to.have.length(1);
				const sent = broadcastsOf(c.manager(c.R));
				const closed = sinon.spy(
					(
						c.manager(c.R) as unknown as {
							finalTransport: { closed(peer: string, id: string): void };
						}
					).finalTransport,
					'closed'
				);
				const errors = w.managerErrors[c.R];
				errors.length = 0;
				store['db'].exec(
					"CREATE TEMP TRIGGER fail_write BEFORE UPDATE OF nonces_json ON final_opening_candidates BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END"
				);
				for (const h of [E - 18, E - 17, E - 16]) {
					await c.advanceTo(h);
					expect(opening()!.exitUnsaved).to.equal(true);
				}
				const exit = c.exitOf(c.R)!;
				expect(sent).to.deep.equal([]);
				expect(closed.callCount).to.equal(0);

				store['db'].exec('DROP TRIGGER fail_write');
				// Neither another funding's report nor one that finds no coin retries.
				const funding = Buffer.from(Transaction.fromBuffer(exit).ins[0].hash)
					.reverse()
					.toString('hex');
				const observe = (txid: string, height?: number): void =>
					c.manager(c.R).observeFinalFunding(c.w.p.id, txid, height, false);
				observe('ab'.repeat(32), E - 16);
				observe('ab'.repeat(32));
				observe(funding);
				expect(opening()!.exitUnsaved).to.equal(true);
				expect(sent).to.deep.equal([]);
				await c.advanceTo(E - 15);
				expect(opening()).not.to.have.property('exitUnsaved');
				expect(sent.map((raw) => raw.toString('hex'))).to.deep.equal([
					exit.toString('hex')
				]);
				expect(closed.callCount).to.equal(1);
				expect(
					c.book.chains
						.get(String(c.R))!
						.transaction(Transaction.fromBuffer(exit).getId())
				).to.not.equal(undefined);
				await c.advanceTo(E - 14);
				expect(sent).to.have.length(1);
				expect(errors).to.deep.equal([
					'simulated write failure',
					'Exit switch failed: simulated write failure'
				]);
			});
		});
});
