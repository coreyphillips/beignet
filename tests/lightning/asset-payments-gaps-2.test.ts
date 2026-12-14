/**
 * #2187 Step 6d, contract section 11 with v1.1: K21, the checks list's
 * "carriers with no coin, each kind" (section 18), on 6b's test chain
 * (helpers/asset-payments-sponsor.ts). Each of 6b's five claim kinds (K1
 * to K5 of asset-payments-sponsor.test.ts and -sponsor-2.test.ts) on a
 * 1,000 sat carrier at the watcher's default 10 sat/vB, with no wallet
 * coin: the claim waits with its text (T1 with the wallet's refusal; K3
 * below with the refusal alone), nothing of it broadcast, and the
 * claimant's status is short. Each pins
 * behaviour that stands at the base (pin, green at base; control: the
 * kind's own case in 6b, which takes a coin).
 *
 * - K21 (K1, 5): R's decided HTLC on S's commitment: the success claim.
 * - K21 (K2, 6): S's offered HTLC on R's commitment at E: S's timeout
 *   claim waits; S's own payment's timeout has no deadline, so S's status
 *   counts none and is not short (6c4's rule).
 * - K21 (K3, 5): R's own commitment: the second-level success, which
 *   takes its coin through the base's `sponsorFinalClaim`, waits with the
 *   wallet's own refusal ("insufficient wallet funds for fee-bump: ..."),
 *   reported at each pass without T1.
 * - K21 (K4, 6): S's revoked commitment: R's penalty of the HTLC output.
 * - K21 (K5, 5): S's second-level timeout of that output mined: R's
 *   penalty of its output. R's coin is funded only so its host is asked
 *   for the first penalty (answering nothing), whose context carries S's
 *   second-level template; the coin is then hidden from the wallet's
 *   listing.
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
import {
	T1,
	expiryOf,
	outpointOf,
	pay,
	sponsorWorld,
	type IOutpoint,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';
import { hideCoins } from './helpers/asset-payments-retire';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';

interface IStatus {
	needed: number;
	ready: number;
	shortfall: number;
}
const statusOf = (c: ISponsorWorld, i: 0 | 1): IStatus =>
	(
		c.node(i) as unknown as { getFinalSponsorStatus(): IStatus }
	).getFinalSponsorStatus();
/**
 * The wallet's own refusal, which the base's `sponsorFinalClaim` path of a
 * second-level spend from this node's own commitment reports as it is.
 */
const WALLET_REFUSAL = 'insufficient wallet funds for fee-bump: ';
const suffix = (c: ISponsorWorld, at: IOutpoint): string =>
	` (channel ${c.w.p.id}, output ${at.txid}:${at.index})`;
/** The status of a claimant with a deadline and no coin: ready 0, short by all it needs. */
const short = (st: IStatus): [number, boolean, number] => [
	st.ready,
	st.needed > 0,
	st.shortfall - st.needed
];

/** R's view of S's commitment at the state that holds HTLC 0 alone. */
function revokedOfS(c: ISponsorWorld): Transaction {
	const history = assetUpdateHistory(c.store(c.R), c.w.p.id);
	const n = [...history.states.keys()].find((k) => {
		const htlcs = history.states.get(k)!.htlcs;
		return htlcs.length === 1 && htlcs[0].id === '0';
	})!;
	return Transaction.fromHex(
		history.states.get(n)!.members[0].remoteCommitment
	);
}

/**
 * Side i's waits on `at` since `from`: at least one, each T1 with a
 * reason and the output's suffix, and nothing of `at` broadcast.
 */
function waitsOn(c: ISponsorWorld, i: 0 | 1, at: IOutpoint, from = 0): void {
	const lines = c
		.waits(i)
		.slice(from)
		.filter((x) => x.endsWith(suffix(c, at)));
	expect(lines.length, 'one T1 a pass').to.be.at.least(1);
	for (const line of lines)
		expect(line.length, 'with a reason: ' + line).to.be.above(
			T1.length + suffix(c, at).length
		);
	expect(c.spends(i, at), 'nothing broadcast').to.deep.equal([]);
}

describe('Routed asset payments: carriers with no wallet coin, each claim kind (#2187 Step 6d, section 11 with v1.1, K21)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-gaps-2-');
	let c: ISponsorWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("K21 (K1, 5, pin, green at base; control: K1). R's decided HTLC on S's commitment: the success claim waits with T1, and R's status is short", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			await c.advanceTo(h + 1);
			waitsOn(c, R, at);
			expect(short(statusOf(c, R))).to.deep.equal([0, true, 0]);
		});
	});

	it("K21 (K2, 6, pin, green at base; control: K2). S's offered HTLC on R's commitment: at E S's timeout claim waits with T1; S's own payment's timeout counts none", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 6 });
			const S = c.S;
			await pay(c, 0, true);
			const E = c.w.sender.manager.assetPaymentsOffered(c.w.p.channelId)!
				.htlcs[0].cltvExpiry;
			const parent = c.exit(c.R);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			await c.mine(parent);
			await c.advanceTo(E - 1);
			expect(c.waits(S), 'nothing before E').to.deep.equal([]);
			await c.advanceTo(E);
			waitsOn(c, S, at);
			expect(statusOf(c, S)).to.include({
				needed: 0,
				ready: 0,
				shortfall: 0
			});
		});
	});

	it("K21 (K3, 5, pin, green at base; control: K3). R's own commitment: the second-level success waits with the wallet's refusal at each pass, and R's status is short", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(R);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const h = await c.mine(parent);
			await c.advanceTo(h + 1);
			const once = c.w.nodeErrors[R].filter((x) =>
				x.startsWith(WALLET_REFUSAL)
			).length;
			expect(once, 'the wallet refusal').to.be.at.least(1);
			await c.advanceTo(h + 2);
			expect(
				c.w.nodeErrors[R].filter((x) => x.startsWith(WALLET_REFUSAL)).length,
				'again at the next pass'
			).to.be.above(once);
			expect(c.spends(R, at), 'nothing broadcast').to.deep.equal([]);
			expect(short(statusOf(c, R))).to.deep.equal([0, true, 0]);
		});
	});

	it("K21 (K4, 6, pin, green at base; control: K4). S's revoked commitment: R's penalty of HTLC 0's output waits with T1, and R's status is short", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 6 });
			const R = c.R;
			await pay(c, 0, true);
			await pay(c, 1, true);
			const revoked = revokedOfS(c);
			const at = outpointOf(revoked, outputOfValue(revoked, carrierSat(0)));
			const h = await c.mine(revoked, PERMISSIVE);
			await c.advanceTo(h + 1);
			waitsOn(c, R, at);
			expect(short(statusOf(c, R))).to.deep.equal([0, true, 0]);
		});
	});

	it("K21 (K5, 5, pin, green at base; control: K5). S's second-level timeout of HTLC 0 mined: R's penalty of its output waits with T1, and R's status is short", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5, coins: { R: [50_000] } });
			const R = c.R;
			await pay(c, 0, true);
			await pay(c, 1, true);
			const E = expiryOf(c, 0);
			const revoked = revokedOfS(c);
			const at = outpointOf(revoked, outputOfValue(revoked, carrierSat(0)));
			// R's host answers nothing for HTLC 0's output, so S's spend wins
			// it; its context carries S's second-level template.
			c.host[R].nullWhen = (x): boolean =>
				x.outpoint === `${at.txid}:${at.index}`;
			await c.mine(revoked, PERMISSIVE);
			const asked = c.host[R].contexts.find(
				(x) => x.outpoint === `${at.txid}:${at.index}`
			);
			expect(asked?.kind).to.equal('htlc_revocation');
			// From here R's wallet lists no coin.
			const listed = (): { tx_hash: string; tx_pos: number }[] =>
				(
					c!.wallet[R].wallet as unknown as {
						listUtxos(): { tx_hash: string; tx_pos: number }[];
					}
				).listUtxos();
			const hidden = hideCoins(c, R);
			for (const coin of listed()) hidden.add(coin.tx_hash + ':' + coin.tx_pos);
			await c.advanceTo(E);
			const timeout = Transaction.fromHex(asked!.secondLevel!);
			const fee = c.fund(c.S, 10_000);
			timeout.addInput(fee.getHash(), 0, 0xffffffff);
			timeout.setWitness(0, [
				Buffer.alloc(64),
				Buffer.alloc(64),
				Buffer.of(0x51),
				Buffer.alloc(33, 0xc0)
			]);
			timeout.setWitness(1, [Buffer.alloc(72), Buffer.alloc(33, 2)]);
			const from = c.waits(R).length;
			const h2 = await c.mine(timeout, PERMISSIVE);
			await c.advanceTo(h2 + 1);
			expect(listed(), 'no coin listed').to.deep.equal([]);
			waitsOn(c, R, outpointOf(timeout, 0), from);
			expect(short(statusOf(c, R))).to.deep.equal([0, true, 0]);
		});
	});
});
