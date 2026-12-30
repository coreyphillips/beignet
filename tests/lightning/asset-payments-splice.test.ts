/**
 * #2187 Step 6d, contract section 11 with v1.1 and section 18 ("Interplay:
 * an asset splice with routed HTLCs settled across it"): an asset splice
 * of a channel of the private splice profile while a routed HTLC is
 * committed, on the test chain (helpers/asset-payments-anchor-6d.ts: the
 * record splice host with a host's HTLC additions, its coin seeded, and
 * each node's backend proving the splice's inclusion from a header chain
 * that follows the world's tip). S pays R HTLC 0, settled (the splice's
 * parent member is a committed round's), then HTLC 1 to a hold invoice of
 * R: committed and held.
 *
 * - S1 (5, 6) (pin, green at base; control: the round members and the
 *   records below, which a fulfil committed on the old funding or never
 *   would break): S starts an asset splice of the channel; both sides hold
 *   its assembled child; it is mined and locks at its depth (3): both
 *   sides' active funding is the child's output. R settles the hold: the
 *   fulfil commits in a round whose one member is the child's output (the
 *   one live funding), both payment records are COMPLETED, no side keeps a
 *   link of the hash, both views hold no HTLC, outbox, delivery or
 *   outcome, both hosts were told the HTLC's end once each, and the
 *   balances mirror across the sides, S's up by its splice-in and down by
 *   the two carriers.
 * - K20 (6) (pin, green at base; control: S's outbox count): a second
 *   HTLC (HTLC 2, an invoice R settles at once) paid while the splice is
 *   being built is admitted within `maxHtlcs` and waits in S's outbox
 *   while the candidate is pending; once the splice locks it commits on
 *   the child, R settles it, and both records are COMPLETED.
 * - S2 (6) (#2347): R's revocation of S's fee round on the locked child is
 *   lost, then R's funding recheck fails its inclusion lookup and the next
 *   one proves it again: R still holds `reconnect` and recycles S, until a
 *   reestablish of S shows it has the revocation.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import type { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	channelViewOf,
	internals,
	payInvoice
} from './helpers/asset-payments-node';
import { carrierOf } from './helpers/asset-payments-chain';
import {
	outcomeText,
	pay,
	sponsorWorld,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';
import { block } from './helpers/asset-payments-anchor';
import {
	countRecycles,
	drainOf,
	holdsOf,
	recycled,
	wrapResume
} from './helpers/asset-payments-drain';
import { assetFundingOf, roundMembersOf } from './helpers/conversion-lock';
import { HeaderChain } from './helpers/conversion-two-exits';
import { RECORD_SPLICE, spliceCoin } from './helpers/record-splice-host';
import {
	assembled,
	installHtlcSplice,
	seedBook,
	splicedChild,
	startSplice
} from './helpers/asset-payments-anchor-6d';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Each node's backend proves a splice's inclusion from `hc`, grown to the world's tip. */
function proveFrom(c: ISponsorWorld, hc: HeaderChain): void {
	for (const i of [0, 1] as const)
		(c.node(i) as Any)._chainBackend.getAssetSpliceInclusion = (
			txid: string,
			height: number,
			recovery: unknown
		): Promise<unknown> => {
			hc.extend(c.book.tip);
			return hc.prove(txid, height, recovery as never);
		};
}

/** The splice child mined at the next block and taken to its lock (3 deep). */
async function lock(c: ISponsorWorld, child: Transaction): Promise<void> {
	const hc = new HeaderChain();
	hc.include(child.getId(), c.book.tip + 1);
	proveFrom(c, hc);
	const H = await c.mine(child);
	await block(c, H + 2);
	await block(c, H + 3);
}

/** Side i's payment record of `hash`. */
const recordOf = (
	c: ISponsorWorld,
	i: 0 | 1,
	hash: Buffer
): Record<string, unknown> | undefined =>
	internals(c.node(i)).payments.get(hash.toString('hex')) as
		| Record<string, unknown>
		| undefined;

/** Side i's listing balances, local then remote, in msat. */
function balancesOf(c: ISponsorWorld, i: 0 | 1): [bigint, bigint] {
	const row = c.manager(i).finalOpeningInfo(c.w.p.channelId)[0] as unknown as {
		localBalanceMsat: bigint;
		remoteBalanceMsat: bigint;
	};
	return [BigInt(row.localBalanceMsat), BigInt(row.remoteBalanceMsat)];
}

/** Side i's view as the tests compare it. */
function viewText(c: ISponsorWorld, i: 0 | 1): Record<string, unknown> {
	const v = channelViewOf(c.store(i), c.w.p.id);
	return {
		htlcs: v.htlcs.length,
		outbox: v.outbox,
		undelivered: v.undelivered,
		outcomes: v.outcomes,
		roundInProgress: v.roundInProgress
	};
}

/** S pays R HTLC 0, settled, then HTLC 1 to a hold invoice; the splice built. */
async function heldSplice(
	c: ISponsorWorld,
	label: string,
	during?: () => Promise<void>
): Promise<{ hash: Buffer; child: Transaction }> {
	await pay(c, 0);
	const { hash } = await pay(c, 1, true);
	expect(recordOf(c, c.S, hash)?.status, 'HTLC 1 sent').to.equal('PENDING');
	seedBook(c, spliceCoin(label));
	installHtlcSplice(c, label);
	expect(
		await startSplice(c.manager(c.S), c.w.p.channelId),
		'S starts the asset splice'
	).to.equal('ok');
	await during?.();
	const child = await assembled(c);
	expect(child, 'both sides hold the assembled child').to.not.equal(undefined);
	return { hash, child: child! };
}

describe('Routed asset payments: an asset splice with a routed HTLC settled across it (#2187 Step 6d, section 11 with v1.1, S1, K20)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-splice-');
	let c: ISponsorWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	for (const gen of [5, 6] as const)
		it(`S1 (${gen}) (pin, green at base; control: the round members and the records). a held HTLC across an asset splice: once locked the hold settles in a round on the child's funding alone, and both sides' records, links, views, outcomes and balances agree`, async () => {
			await withPaymentsSwitch(async () => {
				c = await sponsorWorld(s, { generation: gen });
				const { S, R } = c;
				const before = balancesOf(c, S);
				const { hash, child } = await heldSplice(c, 's1-' + gen);
				const outcomes = [c.outcomes[S].length, c.outcomes[R].length];
				await lock(c, child);
				const funding = assetFundingOf({ p: c.w.p } as never, S).active;
				expect(funding.split(':')[0], 'S locked the child').to.equal(
					child.getId()
				);
				for (const i of [S, R])
					expect(
						assetFundingOf({ p: c.w.p } as never, i),
						'side ' + i + ' locked'
					).to.deep.equal({ active: funding, pending: [] });
				expect(c.node(R).settleHeldHtlc(hash), 'the hold settles').to.equal(
					true
				);
				await block(c, c.book.tip + 1);
				for (const i of [S, R]) {
					expect(
						roundMembersOf({ p: c.w.p } as never, i),
						'side ' + i + ': the round signs the child alone'
					).to.deep.equal([funding]);
					expect(
						recordOf(c, i, hash)?.status,
						'side ' + i + ' record'
					).to.equal('COMPLETED');
					expect(
						[...internals(c.node(i)).htlcPaymentMap.values()].includes(
							hash.toString('hex')
						),
						'side ' + i + ' keeps no link'
					).to.equal(false);
					expect(viewText(c, i), 'side ' + i + ' view').to.deep.equal({
						htlcs: 0,
						outbox: 0,
						undelivered: 0,
						outcomes: 0,
						roundInProgress: false
					});
				}
				expect(
					c.outcomes[R].slice(outcomes[1]).map(outcomeText),
					"R's host told once"
				).to.deep.equal(['RECEIVED fulfilled 1 revealed=undefined']);
				expect(
					c.outcomes[S].slice(outcomes[0]).map(outcomeText),
					"S's host told once"
				).to.deep.equal(['OFFERED fulfilled 1 revealed=undefined']);
				const [sLocal, sRemote] = balancesOf(c, S);
				expect(balancesOf(c, R), 'the balances mirror').to.deep.equal([
					sRemote,
					sLocal
				]);
				expect(
					sLocal - before[0],
					"S's up by its splice-in, down by the carriers"
				).to.equal(RECORD_SPLICE.delta * 1000n - (carrierOf(0) + carrierOf(1)));
				expect(c.w.managerErrors, 'no manager error').to.deep.equal([[], []]);
			});
		});

	it("S2 (6) (#2347). R's revocation of a fee round lost on an adopted splice: a funding recheck that takes the depth and one that returns it leave R's reconnect hold, the drain recycles S, and only a reestablish that shows S has it clears it", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 6 });
			const { S, R } = c;
			const id = c.w.p.channelId;
			const link = c.w.p.link;
			await pay(c, 0);
			await lock(c, await splicedChild(c, 's2'));
			const holds = (): string[][] =>
				[S, R].map((i): string[] => holdsOf(c!.node(i), id));
			const { committed, nextNumber } = c
				.store(S)
				.assetSpliceUpdateHead(c.w.p.id);

			link.drop((m): boolean => m.from === R && m.type === 133);
			await c
				.manager(S)
				.startAssetSpliceUpdate(id, [
					{ kind: 'fee', feeratePerKw: committed!.feerate }
				]);
			await c.w.settle();
			const lost = [['roundInProgress'], ['reconnect']];
			expect(holds(), "R's revocation lost").to.deep.equal(lost);

			// R's channel_ready at the depth's return reaches nobody either.
			link.drop((): boolean => true);
			const resumes = wrapResume(c.manager(R));
			const recheck = async (): Promise<boolean> => {
				(c!.node(R) as Any).chainWatcher.recheckAllWatches();
				await c!.w.settle();
				return (c!.manager(R) as Any).finalTransport.hasDepth(c!.w.p.id);
			};
			const backend = (c.node(R) as Any)._chainBackend;
			const prove = backend.getAssetSpliceInclusion;
			backend.getAssetSpliceInclusion = (): Promise<never> =>
				Promise.reject(new Error('test: no inclusion'));
			expect(await recheck(), 'a failed lookup takes the depth').to.equal(
				false
			);
			backend.getAssetSpliceInclusion = prove;
			expect(await recheck(), 'the next one returns it').to.equal(true);
			expect(resumes.ended, 'which resumed the channel').to.equal(1);
			expect(holds(), 'after the rechecks').to.deep.equal(lost);

			const counts = countRecycles(c.manager(R));
			drainOf(c.node(R), true);
			expect(recycled(counts), 'the drain recycles S').to.equal(1);
			link.clearRules();
			c.w.cut();
			await c.w.reconnect();
			expect(
				c.store(S).assetSpliceUpdateHead(c.w.p.id).nextNumber,
				"S's replay took R's revocation"
			).to.equal(nextNumber + 1n);
			expect(holdsOf(c.node(R), id), 'S asked for it').to.deep.equal([
				'reconnect'
			]);
			c.w.cut();
			await c.w.reconnect();
			expect(holds(), 'S showed it has it').to.deep.equal([[], []]);
		});
	});

	it("K20 (6) (pin, green at base; control: S's outbox count). a second HTLC paid while the splice is built waits in S's outbox within maxHtlcs, and commits on the child once it locks", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 6 });
			const { S, R } = c;
			let second: Buffer | undefined;
			const { child } = await heldSplice(c, 'k20', async (): Promise<void> => {
				const inv = c!.w.receiver.node.createInvoice({
					amountMsat: 5000n,
					description: 'k20'
				});
				second = inv.paymentHash;
				expect(
					payInvoice(c!.w, inv, { wireAmountMsat: carrierOf(2) }).status,
					'admitted'
				).to.equal('PENDING');
			});
			await c.w.settle();
			expect(viewText(c, S).outbox, "waits in S's outbox").to.equal(1);
			expect(recordOf(c, S, second!)?.status).to.equal('PENDING');
			await lock(c, child);
			await block(c, c.book.tip + 1);
			for (const i of [S, R])
				expect(
					recordOf(c, i, second!)?.status,
					'side ' + i + ' record'
				).to.equal('COMPLETED');
			expect(viewText(c, S).outbox, 'the outbox drained').to.equal(0);
			expect(viewText(c, R).htlcs, "R's held HTLC 1 alone").to.equal(1);
		});
	});
});
