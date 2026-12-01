/**
 * #2151 Step 5c2b1, contract section 7 with amendment v1.1 item 7: claims
 * of the commitments on an in-era asset splice child at the splice's own
 * state, which only the splice's receipt holds, on the P3 and P4 shapes,
 * live and as a past era after a later conversion over the child. Claims
 * are built by each wallet's claim dispatcher, as the chain watcher is
 * given it.
 *
 * - L2 (a): with no round since the splice, the peer's current commitment
 *   on the child is claimed (our output of it), and our own is claimed
 *   (our delayed output).
 * - L2 (b) (v1.1 item 7): an HTLC pending at the splice's state: our
 *   commitment on the child claims the HTLC, with the peer's signatures
 *   from the splice's frame; after the HTLC's fulfil round, the peer's
 *   commitment on the child at the splice's state is revoked and punished
 *   on every value output, the HTLC output among them. Our own commitment
 *   at that state is revoked by the same round, before any later
 *   conversion can start (a conversion needs a channel with no HTLC), so
 *   its HTLC claim is pinned live only.
 * - V2 and V3 (the 5c2b1 mutation checks, P3): the payout view of a
 *   commitment on the child at the splice's state, ours and the peer's
 *   current one, names the splice's receipt (its digest and state, the
 *   candidate generation and the child's outpoint) and no round update,
 *   live and as a past era: a host looks the proofs up by the receipt,
 *   and no round of that state has a member on the child.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { valueOutputs } from './helpers/channel-type-record';
import { STUB_COIN } from './helpers/conversion-managers';
import { dispatcher, SCRIPT } from './helpers/conversion-two-exits';
import type { IAssetSpliceExitProofs } from '../../src/lightning/storage/asset-splice-exit-proofs';
import { matchedAssetPayoutViews } from '../../src/lightning/chain/asset-splice-output-view';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import {
	addAssetHtlc,
	adoptBoth,
	assetEraSplice,
	convertAgain,
	expectPayment,
	lockRun,
	settleLong,
	spliceReceiptsOf,
	type IAssetEraChild,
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
			[...new Set(xs)].sort((a, b) => a - b);
		return {
			outputs: sorted(claims.map((c) => c.outputIndex)),
			delayed: sorted(
				claims.filter((c) => c.relativeDelay > 0).map((c) => c.outputIndex)
			),
			htlcs: claims.flatMap((c) =>
				c.htlcId === undefined ? [] : [String(c.htlcId)]
			)
		};
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** Side i's receipt of `child`. */
function receiptOn(
	r: ILockRun,
	i: 0 | 1,
	child: IAssetEraChild
): IAssetSpliceExitProofs {
	const receipt = spliceReceiptsOf(r, i).find(
		(e) => e.candidate.fundingTxid === child.txid
	);
	expect(receipt, 'side ' + i + "'s receipt of the child").to.not.equal(
		undefined
	);
	return receipt!;
}

/** The P3 or P4 asset record, adopted. */
async function shape(
	s: Scratch,
	kind: 'P3' | 'P4',
	label: string
): Promise<ILockRun> {
	const r = await lockRun(s, kind === 'P3' ? 'plain' : 'asset');
	await adoptBoth(r);
	if (kind === 'P3') return r;
	const { r2 } = await convertAgain(r, ' ' + label);
	await adoptBoth(r2);
	return r2;
}

/** A later conversion over the child, adopted: the asset record's era is a past era. */
async function laterOver(
	r: ILockRun,
	child: IAssetEraChild,
	label: string
): Promise<void> {
	const { r2 } = await convertAgain(r, ' ' + label + ' later');
	expect(
		r2.parent + ':' + r2.parentIndex,
		label + ": G's later conversion parent is the child"
	).to.equal(child.outpoint);
	await adoptBoth(r2);
}

/** L2 (a) on `r`: no round since the splice; the peer's current and our own commitment on the child are claimed, live and as a past era. */
async function claimsWithNoRound(r: ILockRun, label: string): Promise<void> {
	await expectPayment(r, r.G, label + ' a round in the era');
	const child = await assetEraSplice(r, label);
	const mine = receiptOn(r, ME, child);
	const peerCurrent = Transaction.fromHex(
		receiptOn(r, PEER, child).candidate.localCommitment
	);
	const ours = Transaction.fromHex(mine.candidate.localCommitment);
	const ourOutput = mine.candidate.remoteRecovery.ownedOutputIndex;
	const ourDelayed = mine.candidate.localRecovery.ownedOutputIndex;
	expect(
		[ourOutput, ourDelayed].every((x) => typeof x === 'number'),
		label + ': our outputs of both commitments on the child are known'
	).to.equal(true);
	const check = (when: string): void => {
		const peer = claimsOf(r, ME, peerCurrent);
		expect(
			typeof peer === 'string' ? peer : peer.outputs,
			label +
				', ' +
				when +
				": side 0 claims its output of the peer's current commitment on the child"
		).to.include(ourOutput);
		const own = claimsOf(r, ME, ours);
		expect(
			typeof own === 'string' ? own : own.delayed,
			label +
				', ' +
				when +
				': side 0 claims its delayed output of its own commitment on the child'
		).to.include(ourDelayed);
	};
	check('live');
	await laterOver(r, child, label);
	check('as a past era');
}

/** L2 (b) on `r`: an HTLC at the splice's state; ours claims it live, the peer's revoked one is punished on every value output live and as a past era. */
async function claimsWithHtlc(r: ILockRun, label: string): Promise<void> {
	await expectPayment(r, r.G, label + ' a round in the era');
	const htlc = await addAssetHtlc(r, ME, label + ' HTLC');
	const child = await assetEraSplice(r, label);
	const mine = receiptOn(r, ME, child);
	expect(
		mine.stateNumber,
		label + ": side 0's splice binds the HTLC's state"
	).to.equal(r.p.stores[ME].assetSpliceUpdateHead(r.p.id).committed?.height);
	const ours = Transaction.fromHex(mine.candidate.localCommitment);
	const own = claimsOf(r, ME, ours);
	expect(
		typeof own === 'string' ? own : own.htlcs,
		label +
			": live: side 0's own commitment on the child claims the HTLC, signed by the splice's frame"
	).to.deep.equal([String(htlc.id)]);
	let fulfil: string | undefined;
	try {
		await r.p.managers[PEER].startAssetSpliceUpdate(r.p.channelId, [
			{
				kind: 'fulfill',
				offeredBy: 'peer',
				id: htlc.id,
				preimage: htlc.preimage
			}
		] as never);
	} catch (e) {
		fulfil = e instanceof Error ? e.message : String(e);
	}
	await settleLong(r.p);
	expect(fulfil, label + ': side 1 fulfils the HTLC').to.equal(undefined);
	const peerReceipt = receiptOn(r, PEER, child);
	const revoked = Transaction.fromHex(peerReceipt.candidate.localCommitment);
	const htlcOutput = peerReceipt.candidate.localRecovery.htlcs.map(
		(h) => h.outputIndex
	);
	expect(
		htlcOutput.length === 1 && valueOutputs(revoked).includes(htlcOutput[0]!),
		label + ": side 1's commitment on the child holds the HTLC's value output"
	).to.equal(true);
	const check = (when: string): void => {
		const claims = claimsOf(r, ME, revoked);
		expect(
			typeof claims === 'string' ? claims : claims.outputs,
			label +
				', ' +
				when +
				": side 0 punishes the peer's revoked commitment on the child on every value output, the HTLC's too"
		).to.deep.equal(valueOutputs(revoked));
	};
	check('live');
	await laterOver(r, child, label);
	check('as a past era');
}

/**
 * V2 and V3 on `r`: no round since the splice; side 0's payout views of
 * its own and the peer's current commitment on the child carry the
 * receipt's `splice` and no `update`, live and as a past era.
 */
async function receiptPayoutViews(r: ILockRun, label: string): Promise<void> {
	await expectPayment(r, r.G, label + ' a round in the era');
	const child = await assetEraSplice(r, label);
	const commitments: [string, 'local' | 'remote', Transaction][] = [
		[
			'our own',
			'local',
			Transaction.fromHex(receiptOn(r, ME, child).candidate.localCommitment)
		],
		[
			"the peer's current",
			'remote',
			Transaction.fromHex(receiptOn(r, PEER, child).candidate.localCommitment)
		]
	];
	const splice = {
		finalDigest: child.digest,
		stateNumber: child.state,
		generation: 'candidate',
		fundingTxid: child.txid,
		fundingOutputIndex: child.index
	};
	const check = (when: string): void => {
		const branch = finalBranchReaders(r.p.stores[ME])
			?.finalChannelFundings(r.p.id)
			.find(
				(f): boolean => f.txid === child.txid && f.outputIndex === child.index
			);
		expect(
			branch?.type,
			label + ': side 0 lists the child, of type asset'
		).to.equal('asset');
		for (const [name, holder, tx] of commitments)
			expect(
				matchedAssetPayoutViews(r.p.stores[ME], r.p.id, tx, branch).map(
					(v): Record<string, unknown> => ({
						holder: v.holder,
						state: String(v.state),
						splice: v.splice,
						update: v.update
					})
				),
				label +
					', ' +
					when +
					': side 0 views ' +
					name +
					" commitment on the child by the splice's receipt, with no round update"
			).to.deep.equal([
				{ holder, state: child.state, splice, update: undefined }
			]);
	};
	check('live');
	await laterOver(r, child, label);
	check('as a past era');
}

describe('Asset splices on a converted channel 6 (#2151 Step 5c2b1, section 7: claims at the splice state)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-era-6-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	for (const kind of ['P3', 'P4'] as const) {
		it(
			'L2 (a) (' +
				kind +
				"). with no round since the in-era splice, the peer's current commitment on the child and our own are claimed, live and as a past era after a later conversion over the child",
			async () => {
				await claimsWithNoRound(
					await shape(s, kind, 'L2 a ' + kind),
					'L2 (a) ' + kind
				);
			}
		);
		it(
			'L2 (b) (' +
				kind +
				"), v1.1 item 7. an HTLC pending at the splice's state: our commitment on the child claims it live with the peer's signatures from the splice's frame; after its fulfil the peer's revoked commitment on the child is punished on every value output, the HTLC output among them, live and as a past era",
			async () => {
				await claimsWithHtlc(
					await shape(s, kind, 'L2 b ' + kind),
					'L2 (b) ' + kind
				);
			}
		);
	}

	it("V2 and V3 (P3), the 5c2b1 mutation checks. with no round since the in-era splice, the payout views of our own and the peer's current commitment on the child carry the splice's receipt (digest, state, candidate, outpoint) and no round update, live and as a past era (v1.1 item 7)", async () => {
		await receiptPayoutViews(await shape(s, 'P3', 'V2'), 'V2');
	});
});
