/**
 * #2187 Step 6c1, contract section 10 with v1.1: 6b2's `raiseWorld`
 * (helpers/asset-payments-raise.ts) with each provider's sponsor rule read
 * through a spy, the provider's held and kept sets, the ended key and the
 * node's sponsor status. Code that does not exist on the base is reached
 * by name and fails with "not implemented: <name>".
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import * as claims from '../../../src/lightning/chain/asset-htlc-claims';
import { Transaction } from 'bitcoinjs-lib';
import type { Scratch } from './channel-type-pairs';
import {
	expiryOf,
	notImplemented,
	outpointOf,
	pay,
	type IOutpoint,
	type ISponsorWorld,
	type ISponsorWorldOptions
} from './asset-payments-sponsor';
import {
	children,
	measured,
	raiseWorld,
	stall,
	stalledClaim,
	type IRaiseWorld
} from './asset-payments-raise';
import { carrierSat, outputOfValue, PERMISSIVE } from './asset-payments-chain';
import type { TestChain } from './auxiliary-chain';
import { assetUpdateHistory } from '../../../src/lightning/storage/asset-update-history';
import { preimageOf, withPaymentsSwitch } from './asset-payments-round';
import { acrossWorld } from './asset-payments-forward-across';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** The texts of section 5 with v1.1, as literals. */
export const T1 = 'SPONSOR_COINS_RESERVED: the wallet keeps ';
export const T2 = 'Asset HTLC claim end could not be recorded: ';
export const T3 = 'Sponsor coins could not be counted: ';

/** The rule a provider reads (section 3.1). */
export interface ISponsorRule {
	held: ReadonlySet<string>;
	spends: number;
	coinSatoshis: bigint;
}

/** The node's sponsor status (section 1.1). */
export interface ISponsorStatus {
	needed: number;
	ready: number;
	shortfall: number;
	coinSatoshis: bigint;
	ratePerVbyte: number;
}

/** An export of the claims module that the base does not have, by name. */
export function claimsExport<T>(name: string): T {
	const found = (claims as Any)[name];
	if (found === undefined) notImplemented(name);
	return found as T;
}

/** A member of `target` that the base does not have, by name. */
export function member<T>(target: Any, name: string): T {
	const found = target?.[name];
	if (found === undefined) notImplemented(name);
	return (typeof found === 'function' ? found.bind(target) : found) as T;
}

/** sha256 of `text`, hex. */
const sha = (text: string): string =>
	createHash('sha256').update(text).digest('hex');

/** The `output-claim` key of an HTLC output's end (section 2.1). */
export const endedKey = (txid: string, index: number): string =>
	sha('asset-htlc-ended/' + txid + ':' + index);

/** An outpoint as `txid:vout`. */
export const text = (o: IOutpoint): string => o.txid + ':' + o.index;

export interface IHeldWorld extends IRaiseWorld {
	/** Each side's last rule answer its provider read: null before any read. */
	rules: [ISponsorRule | undefined | null, ISponsorRule | undefined | null];
	/** Each side's rule reads, across providers. */
	reads: [number, number];
	/** Each side's rule answers, in read order, across providers. */
	answers: [(ISponsorRule | undefined)[], (ISponsorRule | undefined)[]];
}

/** 6b2's `raiseWorld` with each provider's rule reads recorded. */
export async function heldWorld(
	s: Scratch,
	o: ISponsorWorldOptions
): Promise<IHeldWorld> {
	const rules: IHeldWorld['rules'] = [null, null];
	const reads: IHeldWorld['reads'] = [0, 0];
	const answers: IHeldWorld['answers'] = [[], []];
	const c = await raiseWorld(s, {
		...o,
		wrap: (p: Any, i): void => {
			o.wrap?.(p, i);
			const keep = p.keepSponsorCoins?.bind(p);
			if (keep)
				p.keepSponsorCoins = (given: () => ISponsorRule | undefined): void =>
					keep((): ISponsorRule | undefined => {
						const answer = given();
						reads[i]++;
						rules[i] = answer;
						answers[i].push(answer);
						return answer;
					});
		}
	});
	return Object.assign(c, { rules, reads, answers });
}

/** Side i's current provider. */
const providerOf = (c: ISponsorWorld, i: 0 | 1): Any =>
	(c.node(i) as Any).fundingProvider;

/** The last rule side i's provider read. */
export function rule(c: IHeldWorld, i: 0 | 1): ISponsorRule | undefined {
	member(providerOf(c, i), 'keepSponsorCoins');
	if (c.rules[i] === null) throw new Error('rule: never read');
	return c.rules[i]!;
}

/** Side i's provider's held set (its protected outpoints). */
export const held = (c: ISponsorWorld, i: 0 | 1): Set<string> =>
	new Set(member<Set<string>>(providerOf(c, i), 'sponsorHeld'));

/** Side i's provider's kept set. */
export const kept = (c: ISponsorWorld, i: 0 | 1): Set<string> =>
	new Set(member<Set<string>>(providerOf(c, i), 'sponsorKept'));

/** Side i's node's sponsor status. */
export const status = (c: ISponsorWorld, i: 0 | 1): ISponsorStatus =>
	member<() => ISponsorStatus>(c.node(i), 'getFinalSponsorStatus')();

/** Side i's node:error lines starting with `prefix`. */
export const linesOf = (c: ISponsorWorld, i: 0 | 1, prefix: string): string[] =>
	c.w.nodeErrors[i].filter((m) => m.startsWith(prefix));

/** Side i's ended record of `o`, raw, if written. */
export const endedOf = (
	c: ISponsorWorld,
	i: 0 | 1,
	o: IOutpoint
): string | undefined =>
	c.records(i).find((r) => r.template === endedKey(o.txid, o.index))?.raw;

/** A prune of side i's provider: the rule read and applied. */
export const prune = (c: ISponsorWorld, i: 0 | 1): Promise<void> =>
	providerOf(c, i).prunePledges();

/** Put a coin of `script` worth `sat` in `chain`'s mempool, unconfirmed. */
export function unconfirmed(
	chain: TestChain,
	script: Buffer,
	sat: number
): Transaction {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(
		createHash('sha256')
			.update('unconfirmed ' + sat)
			.digest(),
		0
	);
	tx.addOutput(script, sat);
	const c = chain as Any;
	c.index(tx, 0);
	c.mempool.set(tx.getId(), { tx, fee: 0, vsize: tx.virtualSize() });
	return tx;
}

/** R's view of S's commitment at the state that holds HTLC 0 alone (6b's K4). */
export function revokedOfS(c: ISponsorWorld): Transaction {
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
 * S1 at `generation` (section 10 with v1.1 MUST-1 and MUST-5): with
 * `refuseFulfils(R)`, R's decided HTLC counts 2, a second 4, an undecided
 * hold nothing; S's own offered HTLC 0. From #2187 Step 6c4 (5.2) the
 * ledger adds the anchor child's 2 to a channel's count above 0: 4, 6
 * and 6. R's coins 2,000, 5,000 and 50,000 (4,000 is below the coin size
 * of 4,030 at 10 sat/vB): ready 2, shortfall 2 at 4 and 4 at 6. A forward
 * across B (5b2's `acrossWorld`) counts 8 at B, each channel's leg and
 * its anchor child.
 */
export async function s1Case(s: Scratch, generation: 5 | 6): Promise<void> {
	await withPaymentsSwitch(async () => {
		const c = await heldWorld(s, {
			generation,
			coins: { R: [2_000, 5_000, 50_000] }
		});
		try {
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const one = status(c, R);
			// #2187 Step 6c4 (5.2): with the anchor child's 2.
			expect([one.needed, one.ready, one.shortfall]).to.deep.equal([4, 2, 2]);
			expect([one.coinSatoshis, one.ratePerVbyte]).to.deep.equal([4_030n, 10]);
			expect(status(c, c.S).needed, "S's own payment").to.equal(0);
			await pay(c, 1);
			const two = status(c, R);
			expect([two.needed, two.ready, two.shortfall]).to.deep.equal([6, 2, 4]);
			await pay(c, 2, true);
			expect(status(c, R).needed, 'an undecided hold').to.equal(6);
		} finally {
			c.close();
		}
	});
	await withPaymentsSwitch(async () => {
		const w = await acrossWorld(s, { generation });
		try {
			const T = w.tip();
			const added = w.cAdd({
				scid: w.second.alias(),
				preimage: preimageOf(101),
				outgoingCltv: T + 144
			});
			expect(added.ok).to.equal(true);
			await w.settle();
			expect(
				member<() => ISponsorStatus>(w.B.node, 'getFinalSponsorStatus')()
					.needed,
				'a forward across B'
			).to.equal(8);
		} finally {
			w.close();
		}
	});
}

/** The last of side i's published spends of `o`. */
function lastSpend(c: ISponsorWorld, i: 0 | 1, o: IOutpoint): Transaction {
	const all = c.spends(i, o);
	if (!all.length) throw new Error('sizes: no spend of ' + text(o));
	return all[all.length - 1];
}

/**
 * F2 at `generation` (section 10 with v1.1 MUST-5): each sponsored spend
 * with a coin and its change, measured in vbytes, in five worlds: R's
 * success claim, R's own commitment's second-level success and the
 * delayed claim of its output (6b's K3), R's penalty of S's revoked
 * commitment (6b's K4) and of S's second-level output (6b's K5), and S's
 * timeout claim on R's commitment.
 */
export async function measureSponsored(
	s: Scratch,
	generation: 5 | 6
): Promise<Record<string, number>> {
	const sizes: Record<string, number> = {};
	const world = async (
		coins: { S?: number[]; R?: number[] },
		fn: (c: IHeldWorld) => Promise<void>
	): Promise<void> =>
		withPaymentsSwitch(async () => {
			const c = await heldWorld(s, { generation, coins });
			try {
				await fn(c);
			} finally {
				c.close();
				s.release();
			}
		});
	const two = (tx: Transaction, name: string): void => {
		expect([tx.ins.length, tx.outs.length], name).to.deep.equal([2, 2]);
		sizes[name] = tx.virtualSize();
	};
	await world({ R: [50_000] }, async (c) => {
		c.refuseFulfils(c.R);
		await pay(c, 0);
		const parent = c.exit(c.S);
		const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
		await c.mine(parent);
		two(lastSpend(c, c.R, at), 'htlc_success');
	});
	await world({ R: [50_000, 40_000] }, async (c) => {
		c.refuseFulfils(c.R);
		await pay(c, 0);
		const parent = c.exit(c.R);
		const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
		const h = await c.mine(parent);
		await c.advanceTo(h + 1);
		const second = lastSpend(c, c.R, at);
		two(second, 'htlc_second_level_success');
		const h2 = await c.mineSpend(c.R, at);
		const delay = c.store(c.R).loadFinalDaemonOpening(c.w.p.id)!.session.terms
			.remoteToSelfDelay;
		await c.advanceTo(h2 + delay - 1);
		two(lastSpend(c, c.R, outpointOf(second, 0)), 'second_level_delayed');
	});
	await world({ R: [50_000] }, async (c) => {
		await pay(c, 0, true);
		await pay(c, 1, true);
		const revoked = revokedOfS(c);
		const at = outpointOf(revoked, outputOfValue(revoked, carrierSat(0)));
		const h = await c.mine(revoked, PERMISSIVE);
		await c.advanceTo(h + 1);
		two(lastSpend(c, c.R, at), 'htlc_revocation');
	});
	await world({ R: [50_000, 40_000] }, async (c) => {
		await pay(c, 0, true);
		await pay(c, 1, true);
		const E = expiryOf(c, 0);
		const revoked = revokedOfS(c);
		const at = outpointOf(revoked, outputOfValue(revoked, carrierSat(0)));
		c.host[c.R].nullWhen = (x): boolean =>
			x.outpoint === `${at.txid}:${at.index}`;
		await c.mine(revoked, PERMISSIVE);
		const asked = c.host[c.R].contexts.find(
			(x) => x.outpoint === `${at.txid}:${at.index}`
		)!;
		await c.advanceTo(E);
		const timeout = Transaction.fromHex(asked.secondLevel!);
		const fee = c.fund(c.S, 10_000);
		timeout.addInput(fee.getHash(), 0, 0xffffffff);
		timeout.setWitness(0, [
			Buffer.alloc(64),
			Buffer.alloc(64),
			Buffer.of(0x51),
			Buffer.alloc(33, 0xc0)
		]);
		timeout.setWitness(1, [Buffer.alloc(72), Buffer.alloc(33, 2)]);
		const h2 = await c.mine(timeout, PERMISSIVE);
		await c.advanceTo(h2 + 1);
		two(lastSpend(c, c.R, outpointOf(timeout, 0)), 'second_level_revocation');
	});
	await world({ S: [50_000], R: [50_000] }, async (c) => {
		await pay(c, 0, true);
		const E = expiryOf(c, 0);
		const parent = c.exit(c.R);
		const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
		await c.mine(parent);
		await c.advanceTo(E + 1);
		two(lastSpend(c, c.S, at), 'htlc_timeout');
	});
	return sizes;
}

/**
 * F2's check: the largest sponsored spend S and the child of the change
 * alone K (110 vB) against ASSET_SPONSOR_COIN_VBYTES (MUST-5).
 */
export function checkSizes(sizes: Record<string, number>): void {
	const S = Math.max(...Object.values(sizes));
	const K = measured(1);
	let vbytes: number;
	try {
		vbytes = claimsExport<number>('ASSET_SPONSOR_COIN_VBYTES');
	} catch (e) {
		throw new Error(
			(e as Error).message + ' (measured ' + JSON.stringify(sizes) + ')'
		);
	}
	const shown = JSON.stringify(sizes);
	expect(K).to.equal(110);
	expect(S, 'S ' + shown).to.be.at.most(vbytes);
	expect(
		Math.ceil(0.75 * (S + K + 99)),
		'the first raise ' + shown
	).to.be.at.most(vbytes);
	expect(vbytes % 10).to.equal(0);
}

/** An outpoint read from `txid:vout`. */
export const point = (s: string): IOutpoint => {
	const [txid, index] = s.split(':');
	return { txid, index: Number(index) };
};

/** A few turns of the event loop, for a renewal the end mark fires and forgets. */
export async function turns(): Promise<void> {
	for (let n = 0; n < 5; n++)
		await new Promise<void>((r): void => {
			setImmediate(r);
		});
}

/**
 * H2's world: R's sponsored claim stalled to child 0 at h + 6, then the
 * claim and child 0 mined at h + 7 through the book. The group: the claim
 * coin, the change and child 0's output 0.
 */
export async function minedAtSeven(c: IHeldWorld): Promise<{
	claim: Transaction;
	h: number;
	at: IOutpoint;
	k0: Transaction;
	group: string[];
}> {
	const R = c.R;
	const { claim, h, at, change } = await stalledClaim(c);
	await stall(c, h + 6, { skip: true });
	const [k0] = children(c, R, claim);
	if (!k0) throw new Error('held: no child 0');
	expect(await c.mineSpend(R, at)).to.equal(h + 7);
	expect(await c.mineSpend(R, change)).to.equal(h + 7);
	const coin = claim.ins[1];
	const group = [
		Buffer.from(coin.hash).reverse().toString('hex') + ':' + coin.index,
		text(change),
		k0.getId() + ':0'
	];
	return { claim, h, at, k0, group };
}
