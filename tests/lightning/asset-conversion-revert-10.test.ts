/**
 * #2151 Step 6a: pins of three mutation survivors that the earlier revert
 * files could not hold within their time (the contract's section 3 and
 * v1.1 item 10). Each case runs on both pairs, the plain parent (a
 * conversion to an asset) and the asset parent (to bitcoin), except R3,
 * which needs an asset record over a plain parent.
 *
 * - R1 (ACT `revert`, its reconnect entry): a peer's next_funding_txid
 *   taken on the connection before the revert draws no tx_abort once the
 *   connection is established after it; since #2151 Step 6b the reverted
 *   side's unprompted splice_conflict_ack is all it sends there.
 * - R2 (ACT `revert`, the giver's timer): when the giver's reply timer
 *   would have fired after the revert, nothing is recorded or reported.
 * - R3 (SS `candidateOwnRevoked`, the committed number): with a later
 *   conversion adopted to an asset record past N, our own commitment on
 *   the reverted candidate counts as revoked, though the record's seed
 *   shadows every asset stage at or below its own N.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import {
	eventOf,
	fundingPair,
	giverSide,
	GIVER_REPLY_MS,
	kindsOf,
	MessageType,
	startFunding
} from './helpers/conversion-funding';
import {
	STUB_COIN,
	tick,
	type IConversionPair
} from './helpers/conversion-managers';
import {
	branchesOf,
	exitOn,
	settleLong,
	watchedAsset,
	type IExitPair
} from './helpers/conversion-two-exits';
import {
	adoptBoth,
	convertAgain,
	DIRECTION,
	expectPayment,
	lockRun,
	PAIRS
} from './helpers/conversion-lock';
import {
	claimsOnCandidate,
	revertBoth,
	revertSide
} from './helpers/conversion-revert';

/** The pair as the revert helpers read it, once both sides released. */
async function exitPair(p: IConversionPair): Promise<IExitPair> {
	const G = giverSide(p);
	const K = (1 - G) as 0 | 1;
	const x: IExitPair = {
		p,
		kind: p.kind,
		G,
		K,
		...branchesOf(p.stores[G], p.id)
	};
	if (p.kind === 'asset') for (const i of [G, K]) await watchedAsset(x, i);
	return x;
}

/** Side i's conversion transport, for the reconnect seams. */
interface IReconnectSeams {
	reconnect(
		id: string,
		peer: string,
		payload: Buffer,
		known: (txid: Buffer) => boolean
	): Buffer | null;
	reconnectEstablished(id: string, peer: string): void;
}
const seamsOf = (x: IExitPair, i: 0 | 1): IReconnectSeams =>
	(x.p.managers[i] as unknown as { assetConversion: IReconnectSeams })
		.assetConversion;

describe('Asset conversion revert 10 (#2151 Step 6a, survivor pins: the reconnect entry, the giver timer, the committed number)', function () {
	this.timeout(150000);
	const s = scratch('conversion-revert-10-');
	after(() => s.release());
	afterEach(() => {
		sinon.restore();
		STUB_COIN.salt = '';
	});

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("R1. a giver's next_funding_txid the taker took before its revert draws no tx_abort once the connection is established after it (section 3, ACT revert)", async () => {
				const p = await fundingPair(s, kind);
				const G = giverSide(p);
				const K = (1 - G) as 0 | 1;
				// An unfunded giver, as T4: the taker's tx_signatures never arrive.
				p.link.cutAt({ from: K, name: 'TX_SIGNATURES' });
				await startFunding(p, 0);
				p.link.clearRules();
				p.link.drop({ from: K, name: 'TX_SIGNATURES' });
				await p.reconnect();
				await settleLong(p);
				const x = await exitPair(p);
				p.disconnect();
				await p.settle();
				const mark = p.link.sent.length;
				await p.reconnect();
				await settleLong(p);
				const raw = p.link.sent
					.slice(mark)
					.find(
						(m): boolean =>
							m.from === G && m.type === MessageType.CHANNEL_REESTABLISH
					)?.payload;
				expect(raw, "the giver's channel_reestablish").to.not.equal(undefined);
				const seams = seamsOf(x, K);
				const peer = p.nodeIds[G];
				expect(
					seams.reconnect(p.id, peer, raw!, (): boolean => true),
					'the taker takes its next_funding_txid'
				).to.not.equal(raw);
				expect(await revertSide(x, K), 'the taker reverts').to.equal('ok');
				const at = p.link.sent.length;
				seams.reconnectEstablished(p.id, peer);
				await settleLong(p);
				// Since #2151 Step 6b (section 7 item 3, v1.4 item 5) the reverted
				// taker sends its unprompted splice_conflict_ack there, and still
				// no tx_abort.
				expect(
					p.link.sent
						.slice(at)
						.filter((m): boolean => m.from === K)
						.map((m): string => m.name),
					'the taker sends only its unprompted ack at the establishment'
				).to.deep.equal(['custom:65']);
			});

			it("R2. when the unfunded giver's reply timer would have fired after its revert, nothing is recorded or reported (section 3, ACT revert)", async () => {
				const p = await fundingPair(s, kind);
				const G = giverSide(p);
				const K = (1 - G) as 0 | 1;
				const clock = sinon.useFakeTimers({
					now: Date.now(),
					toFake: ['Date', 'setTimeout', 'clearTimeout']
				});
				p.link.drop({ from: K, name: 'TX_SIGNATURES' });
				await startFunding(p, 0);
				p.link.clearRules();
				const x = await exitPair(p);
				expect(kindsOf(p, G), 'the giver is unfunded').to.not.include(
					'conversion-funded'
				);
				expect(await revertSide(x, G), 'the giver reverts').to.equal('ok');
				await p.settle();
				const kinds = kindsOf(p, G);
				const mark = p.errors[G].length;
				await tick(p, clock, GIVER_REPLY_MS + 1000);
				expect(kindsOf(p, G), 'nothing recorded').to.deep.equal(kinds);
				expect(p.errors[G].slice(mark), 'nothing reported').to.deep.equal([]);
			});

			if (kind === 'plain')
				it('R3. after one parent round and a later conversion adopted to an asset record past N, our own commitment on the reverted candidate counts as revoked, and nothing of it is claimed as ours (v1.1 item 10)', async () => {
					const r = await lockRun(s, kind);
					const own = bitcoin.Transaction.fromBuffer(exitOn(r, r.G, r.cand));
					const n = BigInt(
						String(
							(
								eventOf(r.p.stores[r.G], r.p.id, 'conversion-exits') as {
									stateNumber?: unknown;
								}
							).stateNumber
						)
					);
					await revertBoth(r);
					await expectPayment(r, r.G, 'r3');
					const { r2 } = await convertAgain(r, 'revert-10-again');
					await adoptBoth(r2);
					STUB_COIN.salt = '';
					const record = r.p.stores[r.G]
						.loadFinalChannelTypeRecords(r.p.id)
						.at(-1);
					expect(record?.type, 'an asset record').to.equal('asset');
					expect(
						BigInt(record!.stateNumber) > n + 1n,
						"the record's N past the reverted N + 1"
					).to.equal(true);
					const c = await claimsOnCandidate(r, r.G, own);
					expect(c.handled, 'the commitment is handled').to.deep.equal([
						own.getId()
					]);
					expect(
						c.claims,
						'no claim of a revoked commitment of ours'
					).to.deep.equal([]);
				});
		});
});
