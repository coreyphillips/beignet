/**
 * #2151 Step 5c2b2, contract sections 3 and 6 with amendment v1.1 item 1:
 * claims of the commitments on a seed splice's child at the seed's own
 * state, which only the splice's receipt holds. Claims are built by each
 * wallet's claim dispatcher, as the chain watcher is given it.
 *
 * - M7 at N = 0 on P3 and P4 (the receipt arm's seed rule, v1.1 item 1),
 *   and at N = 2 on P3 (a regression pin): with no round since the seed
 *   splice, side 0 claims its output of the peer's current commitment on
 *   the child and its delayed output of its own, with no HTLC claim (the
 *   seed has no HTLC, section 3). After the first round the peer's
 *   commitment on the child at the seed's state is revoked, and side 0
 *   punishes it on every value output, live and as a past era after a
 *   later conversion over the child.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { valueOutputs } from './helpers/channel-type-record';
import { STUB_COIN } from './helpers/conversion-managers';
import { dispatcher, SCRIPT } from './helpers/conversion-two-exits';
import {
	adoptBoth,
	assetEraSplice,
	childReceiptOf,
	convertAgain,
	expectPayment,
	seedRun,
	type ILockRun
} from './helpers/conversion-lock';

const ME = 0 as const;
const PEER = 1 as const;

/** Side i's claims of `tx`: the outputs claimed, the delayed ones and the HTLC ids, or the builder's throw. */
function claimsOf(
	r: ILockRun,
	i: 0 | 1,
	tx: Transaction
): { outputs: number[]; delayed: number[]; htlcs: string[] } | string {
	try {
		const claims = dispatcher(r.p.stores[i], r.p.roots[i])(
			r.p.channelId,
			tx,
			SCRIPT,
			2
		);
		const sorted = (xs: number[]): number[] =>
			[...new Set(xs)].sort((a, b): number => a - b);
		return {
			outputs: sorted(claims.map((c): number => c.outputIndex)),
			delayed: sorted(
				claims
					.filter((c): boolean => c.relativeDelay > 0)
					.map((c): number => c.outputIndex)
			),
			htlcs: claims.flatMap((c): string[] =>
				c.htlcId === undefined ? [] : [String(c.htlcId)]
			)
		};
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** M7 on `r` at its seed of N = `n`. */
async function claimsAtSeed(
	r: ILockRun,
	n: number,
	label: string
): Promise<void> {
	const child = await assetEraSplice(r, label);
	expect(
		child.state,
		label + ": side 0's splice binds the seed state, " + n
	).to.equal(String(n));
	const mine = childReceiptOf(r, ME, child);
	const peerCommitment = Transaction.fromHex(
		childReceiptOf(r, PEER, child).candidate.localCommitment
	);
	const ours = Transaction.fromHex(mine.candidate.localCommitment);
	const ourOutput = mine.candidate.remoteRecovery.ownedOutputIndex;
	const ourDelayed = mine.candidate.localRecovery.ownedOutputIndex;
	expect(
		[ourOutput, ourDelayed].every((x): boolean => typeof x === 'number'),
		label + ': our outputs of both commitments on the child are known'
	).to.equal(true);
	const peer = claimsOf(r, ME, peerCommitment);
	expect(
		typeof peer === 'string'
			? peer
			: { has: peer.outputs.includes(ourOutput!), htlcs: peer.htlcs },
		label +
			": side 0 claims its output of the peer's current commitment on the child, with no HTLC claim"
	).to.deep.equal({ has: true, htlcs: [] });
	const own = claimsOf(r, ME, ours);
	expect(
		typeof own === 'string'
			? own
			: { has: own.delayed.includes(ourDelayed!), htlcs: own.htlcs },
		label +
			': side 0 claims its delayed output of its own commitment on the child, with no HTLC claim'
	).to.deep.equal({ has: true, htlcs: [] });
	await expectPayment(r, r.G, label + ' the first round after the record');
	const punished = (when: string): void => {
		const claims = claimsOf(r, ME, peerCommitment);
		expect(
			typeof claims === 'string' ? claims : claims.outputs,
			label +
				', ' +
				when +
				": side 0 punishes the peer's revoked commitment on the child at the seed's state on every value output"
		).to.deep.equal(valueOutputs(peerCommitment));
	};
	punished('live');
	const { r2 } = await convertAgain(r, ' ' + label + ' later');
	expect(
		r2.parent + ':' + r2.parentIndex,
		label + ": G's later conversion parent is the child"
	).to.equal(child.outpoint);
	await adoptBoth(r2);
	punished('as a past era');
}

describe('Asset splices at an asset record seed 5 (#2151 Step 5c2b2, sections 3 and 6: claims at the seed state)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-seed-5-');
	after((): void => s.release());
	afterEach((): void => {
		STUB_COIN.salt = '';
	});

	for (const [shape, n] of [
		['P3', 0],
		['P4', 0],
		['P3', 2]
	] as const)
		it(
			'M7 (' +
				shape +
				', N = ' +
				n +
				(n
					? ', a regression pin'
					: ", the receipt arm's seed rule, v1.1 item 1") +
				"). with no round since the seed splice, side 0 claims its output of the peer's current commitment on the child and its delayed output of its own, with no HTLC claim; after the first round the peer's revoked commitment there is punished on every value output, live and as a past era",
			async (): Promise<void> => {
				const label = 'M7 ' + shape + ' N = ' + n;
				await claimsAtSeed(await seedRun(s, shape, label, n), n, label);
			}
		);
});
