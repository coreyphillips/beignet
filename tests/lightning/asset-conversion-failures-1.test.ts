/**
 * #2151 Step 3a, contract test 6: refusals in the agreement. Each ends both
 * sides with the right text and abandonConversion once where section 5 says.
 *
 * Part 1 of 2: host refusals, refusals by a scripted peer, crossing
 * terms, and disconnects and restarts in each state.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { BEIGNET_CUSTOM_MESSAGE_TYPE } from '../../src/lightning/message/custom';
import { MessageType } from '../../src/lightning/message/types';
import type { IAssetConversionTerms } from '../../src/lightning/channel';
import { scratch } from './helpers/channel-type-pairs';
import {
	abandoned,
	abortText,
	agreeOnTerms,
	attemptOf,
	conversionPair,
	decodeSpliceInit,
	encodeSpliceAck,
	encodeSpliceInit,
	FENCE,
	held,
	never,
	readReply,
	replyMessage,
	startConversion,
	stfu,
	storeTerms,
	termsFrames,
	termsIdentity,
	tick,
	track,
	txAbort,
	updateRound,
	type IConversionPair,
	type WireMatch,
	sharedPair,
	sentTerms
} from './helpers/conversion-managers';
import {
	clean,
	DECLINED,
	DISCONNECTED,
	REF,
	run,
	SPLICE_ACK_MISMATCH,
	SPLICE_INIT_MISMATCH,
	spliceAckAndLayout,
	WITHDRAWN
} from './helpers/conversion-failures-suite';

describe('Host refusals in the agreement (#2151 step 3a, test 6)', function () {
	this.timeout(60000);
	const s = scratch('conversion-host-refusals-');
	const shared = sharedPair(s, 'plain');
	let p: IConversionPair;
	let clock: sinon.SinonFakeTimers | undefined;
	afterEach(() => {
		clock?.restore();
		clock = undefined;
	});
	after(() => s.release());

	for (const [what, answer] of [
		['false', (): unknown => false],
		[
			'a throw',
			(): void => {
				throw new Error('host failure');
			}
		],
		['another value', (): unknown => 'yes'],
		['a rejection', (): unknown => Promise.reject(new Error('host failure'))]
	] as const) {
		it(`ends both sides when the acceptor's host answers ${what}`, async () => {
			p = await shared();
			clean(p);
			p.hosts[1].verify = answer;
			await run(p);
			const replies = p.link.delivered.filter(
				(m) => m.name === 'conversion_reply'
			);
			expect(readReply(replies[replies.length - 1])).to.deep.include({
				accept: false,
				reason: DECLINED
			});
			expect(abandoned(p, 1)).to.deep.equal([DECLINED]);
			expect(abandoned(p, 0)).to.deep.equal([DECLINED]);
			expect([
				held(p.managers[0], p.id),
				held(p.managers[1], p.id)
			]).to.deep.equal([false, false]);
		});
		it(`ends the initiator before any wire when its own host answers ${what}`, async () => {
			p = await shared();
			clean(p);
			p.hosts[0].verify = answer;
			const mark = p.link.sent.length;
			const start = await run(p);
			await start.done;
			expect(start.error).to.equal(DECLINED);
			expect(p.link.sent.slice(mark).map((m) => m.name)).to.deep.equal([]);
			expect(abandoned(p, 0)).to.deep.equal([DECLINED]);
			expect(p.hosts[1].calls()).to.deep.equal([]);
		});
	}

	it("declines when the hosts' terms differ by one sat or one unit", async () => {
		p = await shared();
		clean(p);
		for (const change of [
			(t: ReturnType<typeof storeTerms>): unknown =>
				(t.fees.budgets.opener = String(BigInt(t.fees.budgets.opener) + 1n)),
			(t: ReturnType<typeof storeTerms>): unknown =>
				(t.units.issuances[0].amount = String(
					BigInt(t.units.issuances[0].amount) + 1n
				))
		]) {
			clean(p);
			// The acceptor's host confirms only the digest of the terms it expects.
			p.hosts[1].verify = (_ctx, _terms, digest): boolean => {
				const own = storeTerms(p.stores[1], p.id, { reference: REF });
				change(own);
				return termsIdentity(own).digest.equals(digest);
			};
			await run(p);
			expect(abandoned(p, 1)).to.deep.equal([DECLINED]);
			expect(abandoned(p, 0)).to.deep.equal([DECLINED]);
		}
	});

	it('declines at 15 seconds when the acceptor host never answers', async () => {
		p = await shared();
		clean(p);
		clock = sinon.useFakeTimers({
			now: Date.now(),
			toFake: ['Date', 'setTimeout', 'clearTimeout']
		});
		p.hosts[1].verify = (): unknown => never();
		await run(p);
		expect(abandoned(p, 0)).to.deep.equal([]);
		await tick(p, clock, 14_000);
		expect(abandoned(p, 0)).to.deep.equal([]);
		await tick(p, clock, 1_500);
		expect(abandoned(p, 0)).to.deep.equal([DECLINED]);
		expect(abandoned(p, 1)).to.deep.equal([DECLINED]);
	});

	it('ends at the 30 second reply bound when the peer drops conversion frames', async () => {
		p = await shared();
		clean(p);
		clock = sinon.useFakeTimers({
			now: Date.now(),
			toFake: ['Date', 'setTimeout', 'clearTimeout']
		});
		p.link.drop('conversion_terms');
		await run(p);
		await tick(p, clock, 29_000);
		expect(abandoned(p, 0)).to.deep.equal([]);
		expect(held(p.managers[0], p.id)).to.equal(true);
		await tick(p, clock, 1_500);
		expect(abandoned(p, 0)).to.deep.equal([WITHDRAWN]);
		expect(held(p.managers[0], p.id)).to.equal(false);
		await updateRound(p);
	});

	it('times out at the deadline after quiescence began, on both sides', async () => {
		p = await shared();
		clean(p);
		clock = sinon.useFakeTimers({
			now: Date.now(),
			toFake: ['Date', 'setTimeout', 'clearTimeout']
		});
		// I sent stfu(1); A's stfu(0) never arrives.
		p.link.hold({ from: 1, name: 'STFU' });
		await run(p);
		await tick(p, clock, 59_000);
		expect(abandoned(p, 0)).to.deep.equal([]);
		await tick(p, clock, 1_500);
		const aborts = p.link.delivered.filter((m) => m.name === 'TX_ABORT');
		expect(abortText(aborts[0])).to.equal('Asset conversion timed out');
		expect(abandoned(p, 0)).to.deep.equal(['Asset conversion timed out']);
		expect(abandoned(p, 1)).to.deep.equal(['Asset conversion timed out']);
	});

	it('ends when the peer starts quiescence first, and the stfu goes on to the splice transport', async () => {
		p = await shared();
		clean(p);
		p.link.script(1);
		await run(p);
		p.link.send(1, MessageType.STFU, stfu(p.channelId, true));
		await p.settle();
		expect(abandoned(p, 0)).to.deep.equal(['Peer started quiescence first']);
		// Today's transport answers the peer's stfu(1) with its own stfu(0).
		expect(
			p.link.inbox[1].filter((m) => m.name === 'STFU').map((m) => m.payload)
		).to.deep.equal([stfu(p.channelId, false)]);
		p.link.scripted[1] = false;
	});
});

describe('Refusals by a scripted peer (#2151 step 3a, test 6)', function () {
	this.timeout(60000);
	const s = scratch('conversion-scripted-');
	after(() => s.release());

	/** Side 0 real initiator, side 1 scripted: accept, stfu(0), then `ack` of the splice_init. */
	async function toSpliceInit(p: IConversionPair): Promise<{
		t: IAssetConversionTerms;
		id: ReturnType<typeof termsIdentity>;
		init: ReturnType<typeof decodeSpliceInit>;
	}> {
		agreeOnTerms(p);
		p.link.script(1);
		await run(p);
		const t = storeTerms(p.stores[0], p.id, { reference: REF });
		// The scripted acceptor answers the engine's attempt: its id takes the
		// nonce from the wire (attempt-nonce S1).
		const id = termsIdentity(t, undefined, 'opener', sentTerms(p, 0).nonce);
		p.link.send(
			1,
			BEIGNET_CUSTOM_MESSAGE_TYPE,
			replyMessage(id.attempt, id.digest)
		);
		await p.settle();
		p.link.send(1, MessageType.STFU, stfu(p.channelId, false));
		await p.settle();
		const init = p.link.inbox[1].find((m) => m.name === 'SPLICE')!;
		return { t, id, init: decodeSpliceInit(init.payload) };
	}

	it('aborts on a splice_ack that omits the TLV', async () => {
		const p = await conversionPair(s, 'plain');
		const { init } = await toSpliceInit(p);
		p.link.send(
			1,
			MessageType.SPLICE_ACK,
			encodeSpliceAck({
				channelId: p.channelId,
				fundingPubkey: init.fundingPubkey,
				relativeSatoshis: 0n,
				lockDepth: 3
			})
		);
		await p.settle();
		const abort = p.link.inbox[1].find((m) => m.name === 'TX_ABORT');
		expect(abort, 'tx_abort').to.not.equal(undefined);
		expect(abortText(abort!)).to.equal(SPLICE_ACK_MISMATCH);
		p.link.send(1, MessageType.TX_ABORT, abort!.payload);
		await p.settle();
		expect(abandoned(p, 0)).to.deep.equal([SPLICE_ACK_MISMATCH]);
		expect(held(p.managers[0], p.id)).to.equal(false);
	});

	/** Side 0 scripted initiator, side 1 real acceptor, up to its stfu(0). */
	async function toAcceptorQuiesced(p: IConversionPair): Promise<{
		t: IAssetConversionTerms;
		id: ReturnType<typeof termsIdentity>;
	}> {
		agreeOnTerms(p);
		p.link.script(0);
		const t = storeTerms(p.stores[0], p.id);
		const id = termsIdentity(t);
		for (const raw of termsFrames(id.attempt, id.object))
			p.link.send(0, BEIGNET_CUSTOM_MESSAGE_TYPE, raw);
		await p.settle();
		p.link.send(0, MessageType.STFU, stfu(p.channelId, true));
		await p.settle();
		// The acceptor accepted and answered stfu(1) with its own stfu(0).
		expect(
			p.link.inbox[0]
				.filter((m) => m.name === 'conversion_reply')
				.map((m) => readReply(m).accept)
		).to.deep.equal([true]);
		expect(held(p.managers[1], p.id)).to.equal(true);
		return { t, id };
	}

	interface GoodInit {
		channelId: Buffer;
		fundingPubkey: Buffer;
		relativeSatoshis: bigint;
		fundingFeeratePerkw: number;
		locktime: number;
		lockDepth: number;
		conversion: { termsDigest: Buffer; targetType: Buffer };
	}
	const good = (
		p: IConversionPair,
		t: ReturnType<typeof storeTerms>,
		digest: Buffer
	): GoodInit => ({
		channelId: p.channelId,
		fundingPubkey: Buffer.from(
			'02' + '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
			'hex'
		),
		relativeSatoshis: BigInt(t.contributions.opener),
		fundingFeeratePerkw: t.fees.feeratePerKw,
		locktime: 600_000,
		lockDepth: 3,
		conversion: {
			termsDigest: digest,
			targetType: Buffer.from(t.targetType, 'hex')
		}
	});
	for (const [what, change] of [
		[
			'a TLV digest that differs',
			(m: ReturnType<typeof good>): unknown =>
				(m.conversion.termsDigest = Buffer.alloc(32, 1))
		],
		[
			'a TLV type that differs',
			(m: ReturnType<typeof good>): unknown =>
				(m.conversion.targetType = Buffer.from('0100000000000000000000', 'hex'))
		],
		[
			'a contribution that differs',
			(m: ReturnType<typeof good>): unknown => (m.relativeSatoshis += 1n)
		],
		[
			'a feerate that differs',
			(m: ReturnType<typeof good>): unknown => (m.fundingFeeratePerkw += 1)
		],
		[
			'a lock depth that differs',
			(m: ReturnType<typeof good>): unknown => (m.lockDepth = 4)
		],
		[
			'a locktime past the height plus one',
			(m: ReturnType<typeof good>): unknown => (m.locktime = 600_002)
		],
		[
			'an invalid key',
			(m: ReturnType<typeof good>): unknown =>
				(m.fundingPubkey = Buffer.alloc(33, 5))
		]
	] as const)
		it(`aborts at the acceptor on a splice_init with ${what}`, async () => {
			const p = await conversionPair(s, 'plain');
			const { t, id } = await toAcceptorQuiesced(p);
			expect(p.link.inbox[0].map((m) => m.name)).to.include('STFU');
			const m = good(p, t, id.digest);
			if (p.opener === 1) m.relativeSatoshis = BigInt(t.contributions.acceptor);
			change(m);
			p.link.send(0, MessageType.SPLICE, encodeSpliceInit(m));
			await p.settle();
			const abort = p.link.inbox[0].find((x) => x.name === 'TX_ABORT');
			expect(abort, 'tx_abort').to.not.equal(undefined);
			expect(abortText(abort!)).to.equal(
				what === 'a TLV type that differs'
					? 'Asset conversion names a different target type'
					: SPLICE_INIT_MISMATCH
			);
			expect(p.link.inbox[0].some((x) => x.name === 'SPLICE_ACK')).to.equal(
				false
			);
			p.link.send(0, MessageType.TX_ABORT, txAbort(p.channelId, 'echo'));
			await p.settle();
			expect(abandoned(p, 1)).to.deep.equal([abortText(abort!)]);
		});

	it('aborts at the acceptor on a splice_init that does not re-encode byte for byte', async () => {
		const p = await conversionPair(s, 'plain');
		const { t, id } = await toAcceptorQuiesced(p);
		const m = good(p, t, id.digest);
		if (p.opener === 1) m.relativeSatoshis = BigInt(t.contributions.acceptor);
		// An unknown odd TLV after the conversion record does not re-encode.
		const raw = Buffer.concat([
			encodeSpliceInit(m),
			Buffer.from('fe0001000701ff', 'hex')
		]);
		p.link.send(0, MessageType.SPLICE, raw);
		await p.settle();
		expect(
			p.link.inbox[0].filter((x) => x.name === 'TX_ABORT').map(abortText)
		).to.deep.equal([SPLICE_INIT_MISMATCH]);
		expect(p.link.inbox[0].some((x) => x.name === 'SPLICE_ACK')).to.equal(
			false
		);
	});
});

describe('Crossing terms (#2151 step 3a, test 6, V2-S7)', function () {
	this.timeout(60000);
	const s = scratch('conversion-crossing-');
	after(() => s.release());
	it("continues the opener's attempt, whichever side is the opener", async () => {
		const p = await conversionPair(s, 'plain');
		for (const first of [0, 1] as const) {
			clean(p);
			const starts = [first, 1 - first].map((i) =>
				track(
					startConversion(p.managers[i], p.channelId, {
						reference: Buffer.alloc(8, 9 + i)
					})
				)
			);
			await p.settle();
			await Promise.all(starts.map((x) => x.done));
			const opener = p.opener,
				other = (1 - opener) as 0 | 1;
			expect(abandoned(p, opener)).to.deep.equal([FENCE]);
			const ends = abandoned(p, other);
			expect(ends).to.deep.equal([
				"Peer's conversion of this channel goes first",
				FENCE
			]);
			expect(
				p.link.delivered.filter((m) => m.name === 'SPLICE').map((m) => m.from)
			).to.include(opener);
		}
	});
});

describe('Disconnects and restarts in each state (#2151 step 3a, test 6)', function () {
	this.timeout(60000);
	const s = scratch('conversion-disconnect-');
	const shared = sharedPair(s, 'asset');
	let p: IConversionPair;
	after(() => s.release());

	// In I aborting, A has already ended at I's tx_abort with the fence text
	// (row "A laid-out | tx_abort"); only its echo is held. Step 3b: A's
	// laid-out replaces acked, and the hold that parks I in init-sent also
	// holds A's layout, which A sends with its splice_ack.
	const states: [string, WireMatch, string][] = [
		['I announced', { from: 1, name: 'conversion_reply' }, DISCONNECTED],
		['A accepted', { from: 0, name: 'STFU' }, DISCONNECTED],
		['I quiescing', { from: 1, name: 'STFU' }, DISCONNECTED],
		['A quiesced', { from: 0, name: 'SPLICE' }, DISCONNECTED],
		['I init-sent', spliceAckAndLayout, DISCONNECTED],
		['A laid-out', { from: 0, name: 'TX_ABORT' }, DISCONNECTED],
		['I aborting', { from: 1, name: 'TX_ABORT' }, FENCE]
	];
	for (const [state, at, peerEnd] of states) {
		// Z1: once I's fence left (A laid-out, I aborting), I's host was told
		// with the fence; a disconnect then tells it nothing more.
		const iEnd =
			state === 'A laid-out' || state === 'I aborting' ? FENCE : DISCONNECTED;
		it(`ends I with "${iEnd}" at ${state}, A with "${peerEnd}", and replays nothing after reconnect`, async () => {
			p = await shared();
			clean(p);
			p.link.hold(at);
			await run(p);
			p.link.held.splice(0);
			p.disconnect();
			// The disconnect itself ends both sides, even where I's host was
			// already told at its fence (Z1).
			expect(
				[attemptOf(p.managers[0], p.id), attemptOf(p.managers[1], p.id)],
				'no attempt is live after the disconnect'
			).to.deep.equal([undefined, undefined]);
			expect(held(p.managers[0], p.id), 'I holds nothing').to.equal(false);
			expect(abandoned(p, 0)).to.deep.equal([iEnd]);
			expect(abandoned(p, 1)).to.deep.equal([peerEnd]);
			p.link.clearRules();
			const mark = p.link.sent.length;
			await p.reconnect();
			expect(
				p.link.sent
					.slice(mark)
					.filter(
						(m) =>
							m.name.startsWith('conversion_') ||
							['STFU', 'SPLICE', 'SPLICE_ACK', 'TX_ABORT'].includes(m.name)
					)
			).to.deep.equal([]);
			expect(p.errors).to.deep.equal([[], []]);
		});
		it(`calls nothing on the restarted side at ${state}`, async () => {
			p = await shared();
			clean(p);
			p.link.hold(at);
			await run(p);
			p.link.held.splice(0);
			p.link.clearRules();
			// The old manager's teardown ends the attempt as a disconnect does;
			// count only what the new manager calls.
			let before = -1;
			await p.restart(0, () => {
				before = p.hosts[0].calls('abandonConversion').length;
			});
			expect(p.hosts[0].calls('abandonConversion').length).to.equal(before);
			expect(abandoned(p, 1)).to.deep.equal([peerEnd]);
			expect(held(p.managers[0], p.id)).to.equal(false);
			await updateRound(p);
		});
	}
});
