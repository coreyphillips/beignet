/**
 * #2151 Step 6b, contract section 13 V1 to V9 as amended by v1.1 items 1,
 * 3, 7 and 18: the receiver's refusals (section 3), each by its text, each
 * changing nothing. Each case runs on both pairs: the plain parent (a
 * conversion to an asset) and the asset parent (to bitcoin).
 *
 * The requester is the giver, scripted by hand: each request is put on the
 * link in its name, and the taker's answer is read off the link. The
 * receiver's fake chain port answers `verify` as each case programs it.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { decodeCustomMessage } from '../../src/lightning/message/custom';
import { BeignetCustomSubtype } from '../../src/lightning/message/custom';
import { encodeSpliceConflict } from '../../src/lightning/message/splice-conflict';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { scratch } from './helpers/channel-type-pairs';
import { eventOf, plant } from './helpers/conversion-funding';
import { conversionPair, PAIR_HEIGHT } from './helpers/conversion-managers';
import { report, settleLong } from './helpers/conversion-two-exits';
import { DIRECTION, PAIRS, quietOf } from './helpers/conversion-lock';
import {
	acksFrom,
	CONFLICT_BASE_TEXTS,
	CONFLICT_HEIGHT,
	CONFLICT_TEXTS,
	conflictPair,
	conflictTx,
	deep,
	factsOf,
	injectRequest,
	inputsOf,
	marksNow,
	portOf,
	requestPayload,
	revertedRows,
	type IAckView,
	type IConflictPair
} from './helpers/conversion-conflict';

const STRANGER = '02' + '5e'.repeat(32);

/** The answer the ack should carry, as the cases compare it. */
const answer = (
	candidate: string,
	agreed: boolean,
	reason: string
): Pick<IAckView, 'candidate' | 'agreed' | 'reason'> => ({
	candidate,
	agreed,
	reason
});
const view = (
	a: IAckView
): Pick<IAckView, 'candidate' | 'agreed' | 'reason'> => ({
	candidate: a.candidate,
	agreed: a.agreed,
	reason: a.reason
});

/**
 * The giver asks the taker about `conflict` on input `index` naming
 * `candidate` (the released candidate by default); the taker's answers
 * since the request, and the taker's state is asserted unchanged.
 */
async function ask(
	x: IConflictPair,
	conflict: string,
	index: number,
	candidate = x.cand
): Promise<IAckView[]> {
	const mark = marksNow(x);
	injectRequest(x, x.G, candidate, conflict, index);
	await settleLong(x.p);
	expect(quietOf(x, x.K), 'the taker is still released').to.equal(true);
	expect(revertedRows(x, x.K), 'the taker wrote no revert').to.deep.equal([]);
	return acksFrom(x, x.K, mark.sent);
}

describe('Asset conversion conflict 3 (#2151 Step 6b, V1 to V9: the receiver refuses)', function () {
	this.timeout(150000);
	const s = scratch('conversion-conflict-3-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			// One pair per kind for the cases that leave it as it was, built by
			// the first case that asks, so a set-up failure fails each on its own.
			let shared: Promise<IConflictPair> | undefined;
			const pair = (): Promise<IConflictPair> =>
				(shared ??= conflictPair(s, kind));

			it("V1. a request from another node than the channel's peer is dropped silently; the same request from the peer is answered (section 3 check 1, v1.1 item 9)", async () => {
				const x = await pair();
				const tx = conflictTx(x, undefined, 1);
				const index = inputsOf(x, x.K)[0];
				const raw = decodeCustomMessage(
					requestPayload(x, x.cand, tx.getId(), index)
				).payload;
				const mark = marksNow(x);
				const before = portOf(x, x.K).verifies.length;
				x.p.managers[x.K].handleAssetOpenFrame(
					STRANGER,
					BeignetCustomSubtype.SPLICE_CONFLICT,
					raw
				);
				await settleLong(x.p);
				expect(
					acksFrom(x, x.K, mark.sent),
					'a stranger: no answer'
				).to.deep.equal([]);
				expect(
					portOf(x, x.K).verifies.slice(before),
					'a stranger: no fetch'
				).to.deep.equal([]);
				expect(
					(await ask(x, tx.getId(), index)).map(view),
					'the peer (positive control)'
				).to.deep.equal([answer(x.cand, false, CONFLICT_TEXTS.notDeep)]);
			});

			it('V2. a request naming a candidate that is not released here answers unknown (section 3 check 2)', async () => {
				const x = await pair();
				const tx = conflictTx(x, undefined, 2);
				const index = inputsOf(x, x.K)[0];
				const before = portOf(x, x.K).verifies.length;
				for (const [what, candidate] of [
					['the parent', x.parent],
					['another transaction', conflictTx(x, undefined, 3).getId()]
				] as const)
					expect(
						(await ask(x, tx.getId(), index, candidate)).map(view),
						what
					).to.deep.equal([answer(candidate, false, CONFLICT_TEXTS.unknown)]);
				expect(portOf(x, x.K).verifies.slice(before), 'no fetch').to.deep.equal(
					[]
				);
			});

			it("V3. a released entry whose scope does not read answers ACT's unreadable text, whatever candidate the request names (section 3 check 3, v1.1 item 3)", async () => {
				const x = await conflictPair(s, kind);
				const digest = String(
					eventOf(x.p.stores[x.K], x.p.id, 'conversion-exits')!.digest
				);
				plant(x.p.stores[x.K], x.p.id, { kind: 'conversion-other', digest });
				x.p.crash(x.K);
				await x.p.reconnect();
				await settleLong(x.p);
				const tx = conflictTx(x, undefined, 4);
				const index = inputsOf(x, x.G)[0];
				const text =
					CONFLICT_BASE_TEXTS.unreadable + CONFLICT_BASE_TEXTS.invalidExits;
				for (const [what, candidate] of [
					['the released candidate', x.cand],
					['the parent', x.parent]
				] as const)
					expect(
						(await ask(x, tx.getId(), index, candidate)).map(view),
						what
					).to.deep.equal([answer(candidate, false, text)]);
			});

			it('V4. a request naming the shared input answers shared (section 3 check 4)', async () => {
				const x = await pair();
				const tx = conflictTx(x, undefined, 5);
				expect(
					(await ask(x, tx.getId(), factsOf(x, x.K).sharedIndex)).map(view)
				).to.deep.equal([answer(x.cand, false, CONFLICT_TEXTS.shared)]);
			});

			it('V5. a request naming an input the candidate lacks answers notInput (section 3 check 4)', async () => {
				const x = await pair();
				const tx = conflictTx(x, undefined, 6);
				expect((await ask(x, tx.getId(), 7)).map(view)).to.deep.equal([
					answer(x.cand, false, CONFLICT_TEXTS.notInput)
				]);
			});

			it("V6. while the receiver's own revert would be refused, it answers that refusal's 6a text verbatim before any fetch (section 3 check 5)", async () => {
				const x = await conflictPair(s, kind);
				report(x, x.K, x.cand, PAIR_HEIGHT + 1, false);
				await settleLong(x.p);
				const tx = conflictTx(x, undefined, 7);
				expect(
					(await ask(x, tx.getId(), inputsOf(x, x.K)[0])).map(view)
				).to.deep.equal([
					answer(
						x.cand,
						false,
						'Asset conversion cannot revert a candidate seen in a block'
					)
				]);
				expect(portOf(x, x.K).verifies, 'no fetch').to.deep.equal([]);
			});

			it('V7. a receiver with no chain port answers noChain (section 3 check 6, section 11)', async () => {
				const x = await conflictPair(s, kind, {}, [true, false]);
				const tx = conflictTx(x, undefined, 8);
				expect(
					(await ask(x, tx.getId(), inputsOf(x, x.K)[0])).map(view)
				).to.deep.equal([answer(x.cand, false, CONFLICT_TEXTS.noChain)]);
			});

			it('V8. a verify that throws answers chainFailed with its message, clamped to 256 UTF-8 bytes, and is not kept in the memo (section 3 check 10, v1.1 items 1 and 7)', async () => {
				const x = await pair();
				const port = portOf(x, x.K);
				const long = 'x'.repeat(400);
				port.answer = async (): Promise<never> => {
					throw new Error(long);
				};
				try {
					const tx = conflictTx(x, undefined, 9);
					const index = inputsOf(x, x.K)[0];
					const before = port.verifies.length;
					const acks = await ask(x, tx.getId(), index);
					const reason = (CONFLICT_TEXTS.chainFailed + long).slice(0, 256);
					expect(acks.map(view)).to.deep.equal([answer(x.cand, false, reason)]);
					expect(
						Buffer.byteLength(acks[0].reason, 'utf8'),
						'its bytes'
					).to.equal(256);
					await ask(x, tx.getId(), index);
					expect(
						port.verifies.length - before,
						'fetched again: not kept in the memo'
					).to.equal(2);
				} finally {
					port.answer = async (): Promise<null> => null;
				}
			});

			it('V9. a verify that finds the conflict short of its depth answers notDeep (section 3 check 10)', async () => {
				const x = await pair();
				const port = portOf(x, x.K);
				const tx = conflictTx(x, undefined, 10);
				const before = port.verifies.length;
				expect(
					(await ask(x, tx.getId(), inputsOf(x, x.K)[0])).map(view)
				).to.deep.equal([answer(x.cand, false, CONFLICT_TEXTS.notDeep)]);
				expect(
					port.verifies.slice(before),
					"the receiver's own release, the named conflict and its shared index"
				).to.deep.equal([
					{
						unsigned: factsOf(x, x.K).unsignedHex,
						conflictTxid: tx.getId(),
						sharedIndex: factsOf(x, x.K).sharedIndex
					}
				]);
			});

			it('V8b. a check that throws a message of 3-byte characters answers chainFailed cut on a character boundary, within 256 bytes (section 3 check 10, v1.1 item 7)', async () => {
				const x = await pair();
				const port = portOf(x, x.K);
				const euro = String.fromCodePoint(0x20ac);
				const long = 'x' + euro.repeat(133);
				expect(
					Buffer.byteLength(long, 'utf8'),
					'fixture: a 400-byte message'
				).to.equal(400);
				port.answer = async (): Promise<never> => {
					throw new Error(long);
				};
				try {
					const tx = conflictTx(x, undefined, 11);
					const acks = await ask(x, tx.getId(), inputsOf(x, x.K)[0]);
					const reason = CONFLICT_TEXTS.chainFailed + 'x' + euro.repeat(71);
					expect(acks.map(view)).to.deep.equal([answer(x.cand, false, reason)]);
					expect(
						Buffer.byteLength(acks[0].reason, 'utf8'),
						'its bytes: the character that would cross 256 is left out'
					).to.equal(254);
				} finally {
					port.answer = async (): Promise<null> => null;
				}
			});

			it("V16. a revert the store's writer refuses after the dry check passed answers agreed = 0 with the writer's text, and reports and writes nothing (section 3 check 12)", async () => {
				const x = await conflictPair(s, kind);
				const tx = conflictTx(x, undefined, 12);
				const index = inputsOf(x, x.K)[0];
				portOf(x, x.K).answer = deep(index, CONFLICT_HEIGHT);
				const readers = finalBranchReaders(
					x.p.stores[x.K]
				) as unknown as Record<string, unknown>;
				const original = readers.revertFinalConversion;
				readers.revertFinalConversion = (): never => {
					throw new Error('the disk is full');
				};
				const mark = marksNow(x);
				let acks: IAckView[];
				try {
					acks = await ask(x, tx.getId(), index);
				} finally {
					readers.revertFinalConversion = original;
				}
				expect(acks.map(view)).to.deep.equal([
					answer(x.cand, false, 'the disk is full')
				]);
				expect(
					x.p.errors[x.K].slice(mark.errors[x.K]),
					'no report'
				).to.deep.equal([]);
			});

			it('N13. a manager whose store cannot convert drops a request for its final channel silently; one that can answers it (section 3)', async () => {
				const request = (channelId: Buffer): Buffer =>
					encodeSpliceConflict({
						channelId,
						spliceTxid: Buffer.alloc(32, 0xc3),
						conflictTxid: Buffer.alloc(32, 0xd4),
						inputIndex: 1
					});
				const old = await conversionPair(s, kind, { generations: [5, 5] });
				const at = old.link.sent.length;
				old.managers[1].handleAssetOpenFrame(
					old.nodeIds[0],
					BeignetCustomSubtype.SPLICE_CONFLICT,
					request(old.channelId)
				);
				await old.settle();
				expect(
					old.link.sent.slice(at).filter((m): boolean => m.from === 1),
					'a store that cannot convert: nothing answered'
				).to.deep.equal([]);
				const x = await pair();
				const mark = marksNow(x);
				x.p.managers[x.K].handleAssetOpenFrame(
					x.p.nodeIds[x.G],
					BeignetCustomSubtype.SPLICE_CONFLICT,
					request(x.p.channelId)
				);
				await settleLong(x.p);
				expect(
					acksFrom(x, x.K, mark.sent).map((a): [boolean, string] => [
						a.agreed,
						a.reason
					]),
					'a store that can convert answers (positive control)'
				).to.deep.equal([[false, CONFLICT_TEXTS.unknown]]);
			});
		});
});
