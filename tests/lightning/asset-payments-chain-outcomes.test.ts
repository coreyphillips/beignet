/**
 * #2187 Step 6b, contract section 12 with v1.1: the host hears each chain
 * end of an HTLC of the private splice profile (section 6), as it hears a
 * round's outcome, on the test chain (helpers/asset-payments-sponsor.ts).
 * S pays R's hold invoices over 1,000 and 1,100 sat carriers; R's
 * commitment mined.
 *
 * - H1: a stand-in spend of HTLC 1 with the preimage: S's host told
 *   fulfilled, OFFERED; S's timeout of HTLC 0 6 deep: failed, OFFERED,
 *   once each; one end record and one ack each.
 * - H2: S's host down at the end: one report a pass with the outcome
 *   text, told again each block; a `crash()` before the ack tells again;
 *   up, told once and acked.
 * - H3: a host without onHtlcResolved: the end acked at once, nothing told.
 * - H4 (guard, green at base; control H1): an HTLC a delivered round
 *   removed, its output on a revoked commitment spent: no chain end.
 * - H5 (v1.1 SHOULD-5): an untold chain end counts in the channel info's
 *   undeliveredOutcomes.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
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
	OUTCOME_TEXT,
	chainEndText,
	expiryOf,
	outcomeText,
	pay,
	sponsorWorld,
	type ISponsorWorld,
	type ISponsorWorldOptions
} from './helpers/asset-payments-sponsor';

/** S's host outcomes of offered HTLCs, as text. */
const offered = (c: ISponsorWorld): string[] =>
	c.outcomes[c.S]
		.filter((x) => x.direction === 'OFFERED')
		.map((x) => outcomeText(x));

/** HTLC 0 held, R's commitment mined; S's timeout of HTLC 0 stood in at E. Returns its height. */
async function timedOut(
	s: ReturnType<typeof scratch>,
	o: Omit<ISponsorWorldOptions, 'generation'>,
	at: (c: ISponsorWorld) => void = (): void => undefined
): Promise<{ c: ISponsorWorld; h: number }> {
	const c = await sponsorWorld(s, { generation: 5, ...o });
	await pay(c, 0, true);
	const E = expiryOf(c, 0);
	const parent = c.exit(c.R);
	await c.mine(parent);
	await c.advanceTo(E);
	at(c);
	const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)));
	return { c, h };
}

describe('Routed asset payments: the host hears the chain ends of the private splice profile (#2187 Step 6b, section 12 with v1.1, H1 to H5)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-chain-outcomes-');
	let c: ISponsorWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("H1. HTLC 1 stood in with the preimage: S's host told fulfilled, OFFERED; HTLC 0 timed out 6 deep: failed, OFFERED; once each, one end and one ack each", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const S = c.S;
			await pay(c, 0, true);
			const one = await pay(c, 1, true);
			const E = expiryOf(c, 0);
			const parent = c.exit(c.R);
			await c.mine(parent);
			const before = offered(c).length;
			const p = await c.standIn(parent, outputOfValue(parent, carrierSat(1)), {
				preimage: one.preimage
			});
			await c.advanceTo(p + 1);
			expect(c.chainEnds(S).map(chainEndText)).to.deep.equal([
				'local 1 fulfilled revealed=undefined'
			]);
			expect(offered(c).slice(before)).to.deep.equal([
				'OFFERED fulfilled 1 revealed=undefined'
			]);
			await c.advanceTo(E);
			const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)));
			await c.advanceTo(h + 5);
			expect(c.chainEnds(S)).to.have.length(1);
			await c.advanceTo(h + 6);
			await c.advanceTo(h + 7);
			expect(c.chainEnds(S).map(chainEndText)).to.deep.equal([
				'local 1 fulfilled revealed=undefined',
				'local 0 failed revealed=undefined'
			]);
			expect(c.told(S)).to.have.length(2);
			expect(offered(c).slice(before)).to.deep.equal([
				'OFFERED fulfilled 1 revealed=undefined',
				'OFFERED failed 0 revealed=undefined'
			]);
		});
	});

	it("H2. S's host down at the end: one report a pass, told again each block; crash() before the ack tells again; up, told once and acked", async () => {
		await withPaymentsSwitch(async () => {
			const x = await timedOut(s, {}, (w) => {
				w.down[w.S] = true;
			});
			c = x.c;
			const S = c.S;
			const reports = (): string[] =>
				c!.w.managerErrors[S].filter((m) => m.includes(OUTCOME_TEXT));
			await c.advanceTo(x.h + 6);
			expect(c.chainEnds(S)).to.have.length(1);
			expect(reports()).to.deep.equal(['Error: ' + OUTCOME_TEXT + 'host down']);
			await c.advanceTo(x.h + 7);
			expect(reports()).to.have.length(2);
			expect(c.told(S)).to.deep.equal([]);
			await c.crash(S);
			expect(reports().length).to.be.at.least(3);
			c.down[S] = false;
			await c.advanceTo(x.h + 8);
			expect(offered(c)).to.deep.equal(['OFFERED failed 0 revealed=undefined']);
			expect(c.told(S)).to.have.length(1);
			await c.advanceTo(x.h + 9);
			expect(offered(c)).to.have.length(1);
		});
	});

	it('H3. a host without onHtlcResolved: the end acked at once, nothing told', async () => {
		await withPaymentsSwitch(async () => {
			const x = await timedOut(s, { noOutcomes: 'S' });
			c = x.c;
			const S = c.S;
			await c.advanceTo(x.h + 6);
			expect(c.chainEnds(S)).to.have.length(1);
			expect(c.told(S)).to.have.length(1);
			expect(offered(c)).to.deep.equal([]);
		});
	});

	it('H4 (guard; control H1). an HTLC a delivered round removed, its output on a revoked commitment spent: no chain end', async () => {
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
			const h = await c.standIn(revoked, outputOfValue(revoked, carrierSat(0)));
			await c.advanceTo(h + 7);
			expect(c.chainEnds(S)).to.deep.equal([]);
			expect(c.chainEnds(c.R)).to.deep.equal([]);
		});
	});

	it("H5 (v1.1 SHOULD-5). an untold chain end counts in the channel info's undeliveredOutcomes", async () => {
		await withPaymentsSwitch(async () => {
			const x = await timedOut(s, {}, (w) => {
				w.down[w.S] = true;
			});
			c = x.c;
			const S = c.S;
			const info = (): Record<string, unknown> | undefined =>
				c!.node(S).getAuxiliaryChannelInfo(c!.w.p.channelId) as unknown as
					| Record<string, unknown>
					| undefined;
			await c.advanceTo(x.h + 5);
			expect(info()?.undeliveredOutcomes).to.equal(undefined);
			await c.advanceTo(x.h + 6);
			expect(info()?.undeliveredOutcomes).to.equal(1);
			c.down[S] = false;
			await c.advanceTo(x.h + 7);
			expect(info()?.undeliveredOutcomes).to.equal(undefined);
		});
	});
});
