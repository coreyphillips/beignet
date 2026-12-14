/**
 * #2151 attempt-id nonce (before Step 5): the initiator draws a 32-byte
 * nonce per attempt, sends it in front of its terms in the conversion_terms
 * object, and folds it into the attempt id under a v2 tag. The acceptor
 * refuses an id its conversion-attempt scope already names (REPEATED) and
 * fails closed when that read throws (RECORDS_UNREAD). Cases N1 to N9.
 *
 * The seams: `nonceSeam` wraps the transport instance's `drawNonce`, and
 * `wrapAttemptRecorded` the store instance's `conversionAttemptRecorded`
 * (helpers/conversion-managers.ts). Cases marked "pin" hold on the tree
 * before the nonce too.
 */
import { createHash } from 'crypto';
import { expect } from 'chai';
import type sinon from 'sinon';
import { setCryptoProvider } from '../../src/lightning/crypto/provider';
import { decodeAssetOpenFrame } from '../../src/lightning/message/asset-open';
import { BEIGNET_CUSTOM_MESSAGE_TYPE } from '../../src/lightning/message/custom';
import { scratch } from './helpers/channel-type-pairs';
import { attemptEvents, attemptRowCount } from './helpers/conversion-attempts';
import {
	DECLINED,
	fakeClock,
	WITHDRAWN
} from './helpers/conversion-failures-suite';
import {
	fundingPair,
	kindsOf,
	startFunding
} from './helpers/conversion-funding';
import {
	abandoned,
	agreeOnTerms,
	CONVERSION_TERMS_PHASE,
	conversionPair,
	customPayload,
	FENCE,
	held,
	nonceSeam,
	rawFrame,
	readReply,
	readTerms,
	replyMessage,
	roleOf,
	sentTerms,
	sharedPair,
	startConversion,
	storeTerms,
	termsFrames,
	termsIdentity,
	tick,
	track,
	wrapAttemptRecorded,
	type IConversionPair,
	type IWireMessage
} from './helpers/conversion-managers';
import { conversionRowCount, gate } from './helpers/conversion-signing';
import { createCountingCryptoProvider } from './helpers/counting-crypto-provider';

const REPEATED = 'Asset conversion attempt id was already used on this channel';
const RECORDS_UNREAD = 'Asset conversion attempt records cannot be read';
const TOO_SOON = 'Asset conversion repeats a withdrawn attempt too soon';
const INVALID = 'Invalid asset conversion terms';
const OTHER_ATTEMPT = 'Another conversion of this channel is in progress';
const KINDS = ['plain', 'asset'] as const;
const REFERENCE = Buffer.alloc(8, 0x3a);

const sha256 = (...parts: Buffer[]): Buffer =>
	createHash('sha256').update(Buffer.concat(parts)).digest();
const hex = (b: Buffer): string => b.toString('hex');
/** D over terms bytes, from the terms domain (3a, section 3). */
const termsDigest = (bytes: Buffer): Buffer =>
	sha256(Buffer.from('beignet/asset-conversion/terms/v1\0', 'ascii'), bytes);

/** Side i's recorded attempt ids, in scope order. */
const recordedIds = (p: IConversionPair, i: 0 | 1): string[] =>
	attemptEvents(p.stores[i], p.id)
		.filter((e) => e.kind === 'conversion-attempt')
		.map((e) => (e as unknown as { attempt: string }).attempt);
/** Side i's attempt scope by kind. */
const attemptKinds = (p: IConversionPair, i: 0 | 1): string[] =>
	attemptEvents(p.stores[i], p.id).map((e) => e.kind);
/** Each side's row counts: the attempt scope, then the conversion scope. */
const rowsOf = (p: IConversionPair): number[][] =>
	p.stores.map((st) => [
		attemptRowCount(st, p.id),
		conversionRowCount(st, p.id)
	]);
/** Each side's host calls so far. */
const hostCalls = (p: IConversionPair): number[] =>
	p.hosts.map((h) => h.calls().length);
/** The conversion_terms messages side `from` put on the link since `mark`. */
const termsFrom = (
	p: IConversionPair,
	from: 0 | 1,
	mark: number
): IWireMessage[] =>
	p.link.sent
		.slice(mark)
		.filter((m) => m.from === from && m.name === 'conversion_terms');
/** The conversion_reply messages side `from` put on the link since `mark`, read. */
const repliesFrom = (
	p: IConversionPair,
	from: 0 | 1,
	mark: number
): ReturnType<typeof readReply>[] =>
	p.link.sent
		.slice(mark)
		.filter((m) => m.from === from && m.name === 'conversion_reply')
		.map(readReply);
const verdicts = (
	replies: ReturnType<typeof readReply>[]
): (string | boolean | undefined)[][] =>
	replies.map((r) => [r.attempt, r.accept, r.reason]);
/** Deliver raw custom messages to side 1 as side 0 sent them. */
const inject = (p: IConversionPair, raws: Buffer[]): void => {
	for (const raw of raws) p.link.inject(0, BEIGNET_CUSTOM_MESSAGE_TYPE, raw);
};
/** Resend captured messages of side 0 to side 1. */
const replay = (p: IConversionPair, ms: IWireMessage[]): void =>
	inject(
		p,
		ms.map((m) => m.payload)
	);

/** Side I starts with the agreed terms; the link runs until idle. */
async function startAt(
	p: IConversionPair,
	I: 0 | 1,
	reference = REFERENCE
): Promise<ReturnType<typeof track>> {
	const t = track(startConversion(p.managers[I], p.channelId, { reference }));
	await p.settle();
	await t.done;
	return t;
}

/** Store-derived terms as side 0 would send them, under the test nonce. */
const rawIdentity = (
	p: IConversionPair,
	nonce?: Buffer
): ReturnType<typeof termsIdentity> =>
	termsIdentity(
		storeTerms(p.stores[0], p.id, { reference: REFERENCE }),
		undefined,
		roleOf(p.stores[0], p.id),
		nonce
	);

describe('Asset conversion attempt-id nonce: fresh ids (#2151 attempt-id nonce, N1)', function () {
	this.timeout(120000);
	const s = scratch('conversion-nonce-fresh-');
	after(() => s.release());

	for (const kind of KINDS)
		for (const order of [
			[0, 0],
			[0, 1]
		] as const)
			it(`N1. identical terms started again (side ${order[0]}, then side ${order[1]}) carry a new nonce and id, are taken up, reach the same end, and each scope names two ids (${kind})`, async () => {
				const p = await conversionPair(s, kind);
				agreeOnTerms(p);
				const sent: ReturnType<typeof readTerms>[] = [];
				for (const I of order) {
					const A = (1 - I) as 0 | 1;
					const mark = p.link.sent.length;
					const start = await startAt(p, I);
					expect(start.error, 'start at ' + I).to.equal(undefined);
					const terms = sentTerms(p, I, mark);
					sent.push(terms);
					expect(
						verdicts(repliesFrom(p, A, mark)),
						'taken up, neither REPEATED nor TOO_SOON'
					).to.deep.equal([[terms.attempt, true, undefined]]);
				}
				expect(sent[0].nonce).to.have.length(32);
				expect(sent[1].nonce).to.have.length(32);
				expect(sent[1].bytes.equals(sent[0].bytes), 'identical terms').to.equal(
					true
				);
				expect(sent[1].nonce.equals(sent[0].nonce), 'a new nonce').to.equal(
					false
				);
				expect(sent[1].attempt, 'a new id').to.not.equal(sent[0].attempt);
				for (const i of [0, 1] as const) {
					expect(abandoned(p, i), 'the same end at ' + i).to.deep.equal([
						FENCE,
						FENCE
					]);
					expect(recordedIds(p, i), 'two ids at ' + i).to.deep.equal([
						sent[0].attempt,
						sent[1].attempt
					]);
				}
			});
});

describe('Asset conversion attempt-id nonce: the wire (#2151 attempt-id nonce, N2, N3 and N6)', function () {
	this.timeout(120000);
	const s = scratch('conversion-nonce-wire-');
	const pairs = {
		plain: sharedPair(s, 'plain'),
		asset: sharedPair(s, 'asset')
	};
	after(() => s.release());

	for (const kind of KINDS)
		for (const I of [0, 1] as const)
			it(`N2. the id on the wire is the v2 formula over the channel, the parent, D, the role and the sent nonce (${kind}, side ${I} initiating)`, async () => {
				const p = await pairs[kind]();
				agreeOnTerms(p);
				const A = (1 - I) as 0 | 1;
				// The acceptor's host declines, so the attempt ends before a record.
				p.hosts[A].verify = (): unknown => false;
				try {
					const mark = p.link.sent.length;
					const start = await startAt(p, I);
					expect(start.error).to.equal(undefined);
					const sent = sentTerms(p, I, mark);
					const terms = storeTerms(p.stores[I], p.id, {
						reference: REFERENCE
					});
					expect(sent.bytes.toString(), 'the terms after the nonce').to.equal(
						JSON.stringify(terms)
					);
					expect(sent.nonce).to.have.length(32);
					expect(sent.digest, 'the frames digest the whole object').to.equal(
						hex(sha256(sent.object))
					);
					// Section 1's formula, computed here.
					const D = termsDigest(sent.bytes);
					const index = Buffer.alloc(4);
					index.writeUInt32BE(terms.parent.outputIndex);
					const expected = sha256(
						Buffer.from('asset-conversion-attempt/v2\0', 'ascii'),
						Buffer.from(p.id, 'hex'),
						Buffer.from(terms.parent.txid, 'hex').reverse(),
						index,
						D,
						Buffer.from([roleOf(p.stores[I], p.id) === 'opener' ? 0 : 1]),
						sent.nonce
					);
					expect(sent.attempt).to.equal(hex(expected));
					// The acceptor's decline names the id and carries D.
					expect(repliesFrom(p, A, mark)).to.deep.equal([
						{
							attempt: hex(expected),
							digest: hex(D),
							accept: false,
							reason: DECLINED
						}
					]);
				} finally {
					p.hosts[A].verify = (): unknown => true;
				}
			});

	for (const kind of KINDS)
		it(`N3. terms whose id was computed with another nonce than the one sent are declined with T.invalid, and the host is not asked (${kind})`, async () => {
			const p = await pairs[kind]();
			const id = rawIdentity(p);
			const flipped = Buffer.from(id.nonce);
			flipped[31] ^= 0x01;
			const calls = hostCalls(p);
			const rows = rowsOf(p);
			const mark = p.link.sent.length;
			inject(p, termsFrames(id.attempt, Buffer.concat([flipped, id.bytes])));
			await p.settle();
			expect(repliesFrom(p, 1, mark)).to.deep.equal([
				{
					attempt: hex(id.attempt),
					digest: hex(id.digest),
					accept: false,
					reason: INVALID
				}
			]);
			expect(hostCalls(p), 'no host call').to.deep.equal(calls);
			expect(rowsOf(p), 'nothing written').to.deep.equal(rows);
			// The same terms under the nonce the id was computed with are taken
			// up; the raw peer then withdraws them.
			const next = p.link.sent.length;
			inject(p, termsFrames(id.attempt, id.object));
			await p.settle();
			expect(verdicts(repliesFrom(p, 1, next))).to.deep.equal([
				[hex(id.attempt), true, undefined]
			]);
			inject(p, [replyMessage(id.attempt, id.digest, WITHDRAWN)]);
			await p.settle();
			expect(abandoned(p, 1).at(-1)).to.equal(WITHDRAWN);
			expect(held(p.managers[1], p.id)).to.equal(false);
		});

	for (const kind of KINDS) {
		for (const size of [1, 31, 32])
			it(`N6. an object of ${size} bytes has no terms and is dropped with no reply (pin, ${kind})`, async () => {
				const p = await pairs[kind]();
				const id = rawIdentity(p);
				const calls = hostCalls(p);
				const mark = p.link.sent.length;
				inject(p, termsFrames(id.attempt, id.nonce.subarray(0, size)));
				await p.settle();
				expect(repliesFrom(p, 1, mark)).to.deep.equal([]);
				expect(hostCalls(p)).to.deep.equal(calls);
			});

		it(`N6. an object of 33 bytes (one byte of terms) is dropped as unparsable with no reply (pin, ${kind})`, async () => {
			const p = await pairs[kind]();
			const id = rawIdentity(p);
			const calls = hostCalls(p);
			const mark = p.link.sent.length;
			inject(
				p,
				termsFrames(id.attempt, Buffer.concat([id.nonce, Buffer.from('{')]))
			);
			await p.settle();
			expect(repliesFrom(p, 1, mark)).to.deep.equal([]);
			expect(hostCalls(p)).to.deep.equal(calls);
		});

		it(`N6. an object of 65,568 bytes passes the frame and receiver bounds, and its terms reach the canonical check (${kind})`, async () => {
			const p = await pairs[kind]();
			const id = rawIdentity(p);
			// Terms of 65,536 bytes: the canonical form padded with spaces, which
			// parses and names the channel but is not canonical.
			const bytes = Buffer.alloc(65536, 0x20);
			id.bytes.copy(bytes);
			const object = Buffer.concat([id.nonce, bytes]);
			expect(object).to.have.length(65568);
			const frames = termsFrames(id.attempt, object);
			expect(frames).to.have.length(3);
			for (const raw of frames)
				expect(
					decodeAssetOpenFrame(customPayload(raw).frame).total,
					'the frame decoder'
				).to.equal(65568);
			const calls = hostCalls(p);
			const mark = p.link.sent.length;
			inject(p, frames);
			await p.settle();
			// D over the terms bytes shows the receiver took the object whole.
			expect(repliesFrom(p, 1, mark)).to.deep.equal([
				{
					attempt: hex(id.attempt),
					digest: hex(termsDigest(bytes)),
					accept: false,
					reason: INVALID
				}
			]);
			expect(hostCalls(p)).to.deep.equal(calls);
		});

		it(`N6. an object of 65,569 bytes is refused by the frame decoder, with no reply (pin, ${kind})`, async () => {
			const p = await pairs[kind]();
			const id = rawIdentity(p);
			const object = Buffer.alloc(65569, 0x20);
			id.object.copy(object);
			const frames = termsFrames(id.attempt, object);
			for (const raw of frames)
				expect(() => decodeAssetOpenFrame(customPayload(raw).frame)).to.throw(
					'Invalid asset conversion frame'
				);
			expect(() =>
				decodeAssetOpenFrame(
					rawFrame({
						phase: CONVERSION_TERMS_PHASE,
						attempt: id.attempt,
						digest: sha256(object),
						total: 65569,
						offset: 0,
						bytes: object.subarray(0, 32 * 1024)
					})
				)
			).to.throw('Invalid asset conversion frame');
			const calls = hostCalls(p);
			const mark = p.link.sent.length;
			inject(p, frames);
			await p.settle();
			expect(repliesFrom(p, 1, mark)).to.deep.equal([]);
			expect(hostCalls(p)).to.deep.equal(calls);
		});
	}
});

describe('Asset conversion attempt-id nonce: the recorded-id refusal (#2151 attempt-id nonce, N4)', function () {
	this.timeout(180000);
	const s = scratch('conversion-nonce-repeated-');
	after(() => s.release());

	const ENDS = [
		'a withdrawal after its record',
		'a withdrawal after its retain',
		'a restart of the acceptor'
	] as const;
	for (const kind of KINDS)
		for (const end of ENDS)
			it(`N4. a replay of a recorded id after ${end} is declined with REPEATED, unverified, with no host call and no row, and a new nonce on the same terms is then taken up (${kind})`, async () => {
				const p = await conversionPair(s, kind);
				agreeOnTerms(p);
				const mark = p.link.sent.length;
				if (end === 'a withdrawal after its record') {
					// Both layout_acks wait on the link, so both records are on
					// disk; the disconnect withdraws them before any retain.
					p.link.hold('asset_splice:4');
					expect((await startAt(p, 0)).error).to.equal(undefined);
					expect(p.link.held.map((m) => m.name)).to.deep.equal([
						'asset_splice:4',
						'asset_splice:4'
					]);
					p.link.clearRules();
					p.link.held.splice(0);
					p.disconnect();
					await p.reconnect();
					for (const i of [0, 1] as const) {
						expect(attemptKinds(p, i), 'side ' + i).to.deep.equal([
							'conversion-attempt',
							'conversion-withdrawn'
						]);
						expect(kindsOf(p, i), 'no retain at ' + i).to.deep.equal([]);
					}
				} else {
					expect((await startAt(p, 0)).error).to.equal(undefined);
					expect(abandoned(p, 1)).to.deep.equal([FENCE]);
					expect(kindsOf(p, 1), 'retained and dropped').to.include.members([
						'conversion-exits',
						'conversion-dropped'
					]);
					if (end === 'a restart of the acceptor') {
						p.crash(1, { reopen: true });
						await p.settle();
						await p.reconnect();
						await p.settle();
					}
				}
				const first = termsFrom(p, 0, mark);
				const id = readTerms(first).attempt;
				expect(recordedIds(p, 1), 'recorded at the acceptor').to.deep.equal([
					id
				]);
				const calls = hostCalls(p);
				const rows = rowsOf(p);
				const r = p.link.sent.length;
				replay(p, first);
				await p.settle();
				expect(verdicts(repliesFrom(p, 1, r))).to.deep.equal([
					[id, false, REPEATED]
				]);
				expect(hostCalls(p), 'no host call').to.deep.equal(calls);
				expect(rowsOf(p), 'nothing written').to.deep.equal(rows);
				expect(held(p.managers[1], p.id), 'nothing held').to.equal(false);
				// The engine's next start draws a new nonce for the same terms.
				const m2 = p.link.sent.length;
				expect((await startAt(p, 0)).error).to.equal(undefined);
				const second = sentTerms(p, 0, m2);
				expect(second.bytes.equals(readTerms(first).bytes)).to.equal(true);
				expect(second.nonce.equals(readTerms(first).nonce)).to.equal(false);
				expect(verdicts(repliesFrom(p, 1, m2))).to.deep.equal([
					[second.attempt, true, undefined]
				]);
			});
});

describe('Asset conversion attempt-id nonce: after a release (#2151 attempt-id nonce, N4b)', function () {
	this.timeout(120000);
	const s = scratch('conversion-nonce-released-');
	after(() => s.release());

	/** R7b's shape: a recorded attempt dropped, then a second one released. */
	async function releasedSecond(): Promise<{
		p: IConversionPair;
		first: IWireMessage[];
		second: IWireMessage[];
	}> {
		const p = await fundingPair(s, 'plain', { fundingSigner: 'decline' });
		const m1 = p.link.sent.length;
		await startFunding(p, 0);
		const first = termsFrom(p, 0, m1);
		p.hosts[0].fundingSigner = 'sign';
		p.hosts[1].fundingSigner = 'sign';
		const m2 = p.link.sent.length;
		await startFunding(p, 0);
		const second = termsFrom(p, 0, m2);
		for (const i of [0, 1] as const)
			expect(kindsOf(p, i), 'side ' + i + ' released').to.include(
				'conversion-released'
			);
		return { p, first, second };
	}

	it("N4b. a replay of the released attempt's terms is dropped with no reply, no host call and no row (pin)", async () => {
		const { p, second } = await releasedSecond();
		const calls = hostCalls(p);
		const rows = rowsOf(p);
		const r = p.link.sent.length;
		replay(p, second);
		await p.settle();
		expect(repliesFrom(p, 1, r), 'no reply').to.deep.equal([]);
		expect(hostCalls(p), 'no host call').to.deep.equal(calls);
		expect(rowsOf(p), 'nothing written').to.deep.equal(rows);
	});

	it("N4b. a replay of the first recorded attempt's terms is declined with OTHER_ATTEMPT, with no host call and no row", async () => {
		const { p, first } = await releasedSecond();
		const ids = recordedIds(p, 1);
		expect(ids, 'two recorded ids at the acceptor').to.have.length(2);
		expect(ids[0], 'two different ids').to.not.equal(ids[1]);
		expect(readTerms(first).attempt).to.equal(ids[0]);
		const calls = hostCalls(p);
		const rows = rowsOf(p);
		const r = p.link.sent.length;
		replay(p, first);
		await p.settle();
		expect(verdicts(repliesFrom(p, 1, r))).to.deep.equal([
			[ids[0], false, OTHER_ATTEMPT]
		]);
		expect(hostCalls(p), 'no host call').to.deep.equal(calls);
		expect(rowsOf(p), 'nothing written').to.deep.equal(rows);
	});
});

describe('Asset conversion attempt-id nonce: a throwing read (#2151 attempt-id nonce, N5)', function () {
	this.timeout(120000);
	const s = scratch('conversion-nonce-unread-');
	after(() => s.release());
	const THROWN = 'conversion attempt scope unreadable in this test';

	for (const kind of KINDS)
		it(`N5. a recorded-id read that throws declines with RECORDS_UNREAD, reports the thrown text once per connection and asks no host (${kind})`, async () => {
			const p = await conversionPair(s, kind);
			const reader = wrapAttemptRecorded(p.stores[1], (): boolean => {
				throw new Error(THROWN);
			});
			const id = rawIdentity(p);
			const calls = hostCalls(p);
			const rows = rowsOf(p);
			const reports = (): number =>
				p.errors[1].filter((e) => e.includes(THROWN)).length;
			const send = async (): Promise<(string | boolean | undefined)[][]> => {
				const mark = p.link.sent.length;
				inject(p, termsFrames(id.attempt, id.object));
				await p.settle();
				return verdicts(repliesFrom(p, 1, mark));
			};
			const declined = [[hex(id.attempt), false, RECORDS_UNREAD]];
			expect(await send(), 'the first object').to.deep.equal(declined);
			expect(reports(), 'reported once').to.equal(1);
			expect(await send(), 'a second on the same connection').to.deep.equal(
				declined
			);
			expect(reports(), 'not reported again').to.equal(1);
			p.disconnect();
			await p.reconnect();
			expect(await send(), 'after a reconnect').to.deep.equal(declined);
			expect(reports(), 'reported again after the reconnect').to.equal(2);
			expect(reader.calls(), 'one read per object').to.equal(3);
			expect(hostCalls(p), 'no host call').to.deep.equal(calls);
			expect(rowsOf(p), 'nothing written').to.deep.equal(rows);
			reader.restore();
		});
});

describe('Asset conversion attempt-id nonce: the second line (#2151 attempt-id nonce, N7)', function () {
	this.timeout(120000);
	const s = scratch('conversion-nonce-second-line-');
	let clock: sinon.SinonFakeTimers | undefined;
	afterEach(() => {
		clock?.restore();
		clock = undefined;
	});
	after(() => s.release());

	for (const kind of KINDS) {
		it(`N7. a start that repeats a nonce inside the withdrawn tombstone's window is refused with TOO_SOON at the initiator (pin, ${kind})`, async () => {
			const p = await conversionPair(s, kind);
			agreeOnTerms(p);
			clock = fakeClock();
			// The acceptor's reply stays on the wire past the reply bound.
			p.link.hold({ from: 1, name: 'conversion_reply' });
			const mark = p.link.sent.length;
			expect((await startAt(p, 0)).error).to.equal(undefined);
			await tick(p, clock, 30_500);
			expect(abandoned(p, 0)).to.deep.equal([WITHDRAWN]);
			const log = p.hostLog.length;
			const m2 = p.link.sent.length;
			nonceSeam(p.managers[0]).next(sentTerms(p, 0, mark).nonce);
			const retry = await startAt(p, 0);
			expect(retry.error).to.equal(TOO_SOON);
			expect(termsFrom(p, 0, m2), 'nothing sent').to.deep.equal([]);
			expect(
				p.hostLog.slice(log).map((c) => c.side + ':' + c.name)
			).to.deep.equal(['0:conversionTerms']);
			p.link.clearRules();
			p.link.held.splice(0);
		});

		it(`N7. the acceptor's abandon hold refuses with TOO_SOON an id it never recorded while its host has not answered (pin, ${kind})`, async () => {
			const p = await conversionPair(s, kind);
			agreeOnTerms(p);
			const g = gate();
			// The acceptor's host declines the terms, so the attempt ends before
			// its layout_ack, and its abandon waits on the gate.
			p.hosts[1].verify = (): unknown => false;
			p.hosts[1].abandon = (): unknown => g.wait;
			const mark = p.link.sent.length;
			expect((await startAt(p, 0)).error).to.equal(undefined);
			const first = sentTerms(p, 0, mark);
			expect(abandoned(p, 0)).to.deep.equal([DECLINED]);
			expect(abandoned(p, 1)).to.deep.equal([DECLINED]);
			const pending = p.hosts[1].calls('abandonConversion').at(-1)!;
			expect(pending.settled, 'unanswered').to.not.equal(true);
			expect(recordedIds(p, 1), 'never recorded').to.deep.equal([]);
			p.hosts[1].verify = (): unknown => true;
			const verifies = p.hosts[1].calls('verifyConversionTerms').length;
			const m2 = p.link.sent.length;
			nonceSeam(p.managers[0]).next(first.nonce);
			expect((await startAt(p, 0)).error).to.equal(undefined);
			const retry = sentTerms(p, 0, m2);
			expect(retry.attempt, 'the same id').to.equal(first.attempt);
			expect(verdicts(repliesFrom(p, 1, m2))).to.deep.equal([
				[first.attempt, false, TOO_SOON]
			]);
			expect(abandoned(p, 0).at(-1)).to.equal(TOO_SOON);
			expect(
				p.hosts[1].calls('verifyConversionTerms'),
				'not verified again'
			).to.have.length(verifies);
			g.open();
			await p.settle();
			expect(pending.settled, 'answered').to.equal(true);
		});
	}
});

describe('Asset conversion attempt-id nonce: the provider (#2151 attempt-id nonce, N8 and N9)', function () {
	this.timeout(120000);
	const s = scratch('conversion-nonce-provider-');
	afterEach(() => setCryptoProvider(null));
	after(() => s.release());
	const PATTERN = Buffer.alloc(32, 0xa7);

	for (const kind of KINDS)
		it(`N8. drawNonce reads the crypto provider: the one armed draw is the nonce on the wire (${kind})`, async () => {
			const p = await conversionPair(s, kind);
			agreeOnTerms(p);
			// Ended before signing: the acceptor's host declines the terms.
			p.hosts[1].verify = (): unknown => false;
			// Node's randomBytes until armed, which the provider self-test needs;
			// armed, one 32-byte draw returns the pattern, and later draws at
			// either side go back to Node.
			const { provider } = createCountingCryptoProvider();
			let armed = 0;
			setCryptoProvider({
				...provider,
				randomBytes: (size: number): Uint8Array => {
					if (armed > 0 && size === 32) {
						armed--;
						return Buffer.from(PATTERN);
					}
					return provider.randomBytes(size);
				}
			});
			armed = 1;
			const mark = p.link.sent.length;
			expect((await startAt(p, 0)).error).to.equal(undefined);
			expect(armed, 'the armed draw was taken').to.equal(0);
			const sent = sentTerms(p, 0, mark);
			expect(sent.nonce).to.deep.equal(PATTERN);
			const id = termsIdentity(
				storeTerms(p.stores[0], p.id, { reference: REFERENCE }),
				undefined,
				roleOf(p.stores[0], p.id),
				PATTERN
			);
			expect(sent.attempt).to.equal(hex(id.attempt));
			expect(abandoned(p, 0)).to.deep.equal([DECLINED]);
		});

	it('N9. a nonce draw that throws ends the start with its text before verifyConversionTerms, sends nothing and tells no host (plain)', async () => {
		const p = await conversionPair(s, 'plain');
		agreeOnTerms(p);
		// Node's randomBytes until armed (the provider self-test); armed, one
		// 32-byte draw is a short read, which the provider refuses.
		const { provider } = createCountingCryptoProvider();
		let armed = 0;
		setCryptoProvider({
			...provider,
			randomBytes: (size: number): Uint8Array => {
				if (armed > 0 && size === 32) {
					armed--;
					return provider.randomBytes(31);
				}
				return provider.randomBytes(size);
			}
		});
		armed = 1;
		const mark = p.link.sent.length;
		const log = p.hostLog.length;
		const start = await startAt(p, 0);
		expect(armed, 'the armed draw was taken').to.equal(0);
		expect(start.error).to.equal('randomBytes returned 31 of 32 bytes');
		expect(
			p.link.sent
				.slice(mark)
				.filter((m) => m.from === 0)
				.map((m) => m.name),
			'nothing sent'
		).to.deep.equal([]);
		expect(
			p.hostLog.slice(log).map((c) => c.side + ':' + c.name),
			'only the terms were asked'
		).to.deep.equal(['0:conversionTerms']);
		expect(abandoned(p, 0), 'no host told').to.deep.equal([]);
	});
});
