/**
 * #2151 E1b, contract B6 U1 (sections B2 and B3, with v1.1's M1, S4, S5 and
 * S6 and v1.2's R3): the channel listing's `conversion` status, read
 * through `finalOpeningInfo(...)[0].conversion`, from the live attempt, the
 * memory end and the store's rows.
 *
 * On a tree without the field every row reads `undefined`, so each case
 * that expects a status fails on it. Every expected value is a literal or
 * is read from the rows the engine already writes.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import type { IAssetConversionContext } from '../../src/lightning/channel';
import { BEIGNET_CUSTOM_MESSAGE_TYPE } from '../../src/lightning/message/custom';
import { FinalDeviceJournal } from '../../src/lightning/storage/final-device-journal';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch } from './helpers/channel-type-pairs';
import {
	attemptEvents,
	attemptRowCount,
	conversionQuiet
} from './helpers/conversion-attempts';
import {
	agreeOnTerms,
	conversionDeps,
	conversionPair,
	conversionTransportOf,
	FENCE,
	gateBarrier,
	readReply,
	replyMessage,
	roleOf,
	sentTerms,
	sharedPair,
	startConversion,
	STUB_COIN,
	storeTerms,
	termsFrames,
	termsIdentity,
	track,
	type ConversionHostStub,
	type IConversionPair
} from './helpers/conversion-managers';
import {
	fundingPair,
	giverSide,
	plant,
	REF
} from './helpers/conversion-funding';
import { bumped, bumpPair } from './helpers/conversion-bump';
import { cancelled, cancelPair } from './helpers/conversion-cancel';
import { factsOf, writeConflict } from './helpers/conversion-conflict';
import { adoptBoth, lockRun, lockRunOf } from './helpers/conversion-lock';
import { digestOf } from './helpers/conversion-revert';
import { settleLong, type IExitPair } from './helpers/conversion-two-exits';

type Status = Record<string, unknown>;

const TEXTS = {
	declined: 'Asset conversion host declined the terms',
	otherAttempt: 'Another conversion of this channel is in progress',
	busy: 'Asset conversion requires no pending splice',
	notRecorded: 'Conversion attempt was not recorded'
} as const;

/** The transport members a status read must never call (S5). */
const SIDE_EFFECTING = [
	'releasedFor',
	'count',
	'quiet',
	'recordOpen',
	'orphan'
] as const;

const CONVERSION_SCOPES = ['conversion-attempt', 'conversion', 'channel-type'];

/** Side i's listed status of the pair's channel. */
function statusOf(p: IConversionPair, i: 0 | 1): Status | undefined {
	const rows = p.managers[i].finalOpeningInfo(p.channelId);
	expect(rows, 'side ' + i + ' lists the channel').to.have.length(1);
	return (rows[0] as unknown as { conversion?: Status }).conversion;
}

/** The fields the store's last attempt record of side i gives the status (B2, call 3). */
function recordFields(p: IConversionPair, i: 0 | 1): Status {
	const r = [...attemptEvents(p.stores[i], p.id)]
		.reverse()
		.find((e) => e.kind === 'conversion-attempt') as unknown as
		| Record<string, unknown>
		| undefined;
	expect(r, 'side ' + i + ' has a record').to.not.equal(undefined);
	return {
		attempt: r!.attempt,
		direction: r!.direction,
		giver: r!.giver,
		isInitiator: r!.isInitiator,
		agreementDigest: r!.agreement
	};
}

/** The release fields of side i of a released pair: its record's, and the candidate. */
const released = (x: IExitPair, i: 0 | 1): Status => ({
	...recordFields(x.p, i),
	candidateTxid: x.cand
});

/** Hold a host member until `release`, which also puts the member back. */
function gateMember(
	host: ConversionHostStub,
	member: 'terms' | 'verify' | 'consent'
): { reached: () => boolean; release: () => void } {
	const h = host as unknown as Record<string, (...a: unknown[]) => unknown>;
	const run = h[member];
	let reached = false;
	let open!: () => void;
	const gate = new Promise<void>((done) => (open = done));
	h[member] = (...args: unknown[]): unknown => {
		reached = true;
		return gate.then(() => run(...args));
	};
	return {
		reached: (): boolean => reached,
		release: (): void => {
			h[member] = run;
			open();
		}
	};
}

/** Side I starts under REF and the link runs until idle. */
async function runStart(
	p: IConversionPair,
	I: 0 | 1
): Promise<ReturnType<typeof track>> {
	const t = track(
		startConversion(p.managers[I], p.channelId, { reference: REF })
	);
	await p.settle();
	await t.done;
	await settleLong(p);
	return t;
}

/** The side-effecting members on side i's transport, each wrapped to note its calls; returns the undo. */
function watchMembers(
	p: IConversionPair,
	i: 0 | 1,
	calls: string[]
): () => void {
	const t = conversionTransportOf(p.managers[i]) as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	for (const name of SIDE_EFFECTING) {
		const original = t[name];
		expect(original, 'the transport has ' + name).to.be.a('function');
		t[name] = function (this: unknown, ...args: unknown[]): unknown {
			calls.push(i + ':' + name);
			return original.apply(this, args);
		};
	}
	return (): void => {
		for (const name of SIDE_EFFECTING) delete t[name];
	};
}

/** Terms of side `from`'s store as it would send them, delivered raw to the other side; returns the receiver's replies. */
async function peerTerms(
	p: IConversionPair,
	from: 0 | 1
): Promise<ReturnType<typeof readReply>[]> {
	const id = termsIdentity(
		storeTerms(p.stores[from], p.id, { reference: Buffer.alloc(8, 0x77) }),
		undefined,
		roleOf(p.stores[from], p.id),
		Buffer.alloc(32, 0x31 + from)
	);
	const mark = p.link.sent.length;
	for (const raw of termsFrames(id.attempt, id.object))
		p.link.inject(from, BEIGNET_CUSTOM_MESSAGE_TYPE, raw);
	await p.settle();
	return p.link.sent
		.slice(mark)
		.filter((m) => m.from === 1 - from && m.name === 'conversion_reply')
		.map(readReply);
}

/** Reads of the three conversion scopes during `run`. */
function scopeReads(list: () => void): string[] {
	const spy = sinon.spy(FinalDeviceJournal.prototype, 'read');
	try {
		list();
		return spy.args
			.map((a: unknown[]): string => String(a[0]))
			.filter((scope: string): boolean => CONVERSION_SCOPES.includes(scope));
	} finally {
		spy.restore();
	}
}

/** Append a raw event to a scope through the store's own journal, past the writers. */
function plantRaw(
	store: SqliteStorage,
	scope: string,
	id: string,
	event: unknown
): void {
	const journal = (
		store as unknown as {
			finalJournal(): {
				read<T>(
					scope: string,
					id: string
				): { sequence: number; hash: string; records: T[] };
				append(
					scope: string,
					id: string,
					head: { sequence: number; hash: string },
					event: unknown
				): unknown;
			};
		}
	).finalJournal();
	const { sequence, hash } = journal.read<unknown>(scope, id);
	journal.append(scope, id, { sequence, hash }, event);
}

describe('Asset conversion status 1 (#2151 E1b, B6 U1: the listing field)', function () {
	this.timeout(120000);
	const s = scratch('conversion-status-1-');
	const pairs = { plain: sharedPair(s, 'plain') };
	after(() => s.release());
	afterEach(() => sinon.restore());

	it('no field without an attempt row, on either side (B3 step 3)', async () => {
		const p = await pairs.plain();
		for (const i of [0, 1] as const) {
			const row = p.managers[i].finalOpeningInfo(p.channelId)[0];
			expect('conversion' in row, 'side ' + i).to.equal(false);
		}
	});

	it('pending during a live start: nothing before the parent read, then the direction, then the attempt with its giver and role, and the agreement digest once recorded (B3 step 1, R3); withdrawn with the recorded reason and digest after the fence', async () => {
		const p = await pairs.plain();
		agreeOnTerms(p);
		const terms = gateMember(p.hosts[0], 'terms');
		const verify = gateMember(p.hosts[0], 'verify');
		const consent = gateMember(p.hosts[0], 'consent');
		const barrier = gateBarrier(p, 0);
		const start = track(
			startConversion(p.managers[0], p.channelId, { reference: REF })
		);
		await p.settle();
		expect(
			statusOf(p, 0),
			'at the barrier, before the parent read'
		).to.deep.equal({ state: 'pending' });
		expect(statusOf(p, 1), 'the peer has nothing').to.equal(undefined);
		barrier();
		await p.settle();
		expect(terms.reached(), 'at the host terms').to.equal(true);
		expect(
			statusOf(p, 0),
			'after the parent read, before the terms'
		).to.deep.equal({ state: 'pending', direction: 'to-asset' });
		terms.release();
		await p.settle();
		expect(verify.reached(), 'at the verify').to.equal(true);
		const ctx = p.hosts[0].calls('verifyConversionTerms').at(-1)!
			.args[0] as IAssetConversionContext;
		const attempt = Buffer.from(ctx.attempt).toString('hex');
		expect(statusOf(p, 0), 'the attempt id exists').to.deep.equal({
			state: 'pending',
			attempt,
			direction: 'to-asset',
			giver: 'opener',
			isInitiator: true
		});
		verify.release();
		await p.settle();
		await start.done;
		expect(start.error, 'the start').to.equal(undefined);
		expect(consent.reached(), 'past the layout_ack, at the consent').to.equal(
			true
		);
		expect(statusOf(p, 0), 'recorded, still live').to.deep.equal({
			state: 'pending',
			...recordFields(p, 0)
		});
		expect(recordFields(p, 0).attempt).to.equal(attempt);
		const peer = statusOf(p, 1)!;
		expect(
			[peer.state, peer.attempt, peer.isInitiator, peer.giver],
			'the acceptor, live'
		).to.deep.equal(['pending', attempt, false, 'opener']);
		consent.release();
		await settleLong(p);
		for (const i of [0, 1] as const)
			expect(statusOf(p, i), 'side ' + i + ' after the fence').to.deep.equal({
				state: 'withdrawn',
				...recordFields(p, i),
				reason: FENCE
			});
	});

	it("M1: the peer's decline of this side's start before its layout_ack reads withdrawn with the end text, and the acceptor's end sets nothing; a restart forgets it, and the next start's open clears it", async () => {
		const p = await conversionPair(s, 'plain');
		const decline = async (): Promise<string> => {
			agreeOnTerms(p);
			p.hosts[1].verify = (): boolean => false;
			const t = await runStart(p, 0);
			expect(t.error, 'the start resolved once its terms were sent').to.equal(
				undefined
			);
			p.hosts[1].verify = (): boolean => true;
			const ctx = p.hosts[0].calls('verifyConversionTerms').at(-1)!
				.args[0] as IAssetConversionContext;
			return Buffer.from(ctx.attempt).toString('hex');
		};
		const first = await decline();
		expect(statusOf(p, 0), 'the memory end').to.deep.equal({
			state: 'withdrawn',
			attempt: first,
			direction: 'to-asset',
			giver: 'opener',
			isInitiator: true,
			reason: TEXTS.declined
		});
		expect(statusOf(p, 1), "the acceptor's end sets nothing").to.equal(
			undefined
		);
		expect(attemptRowCount(p.stores[0], p.id), 'no record').to.equal(0);
		await p.restart(0);
		expect(statusOf(p, 0), 'gone after a restart').to.equal(undefined);
		const second = await decline();
		expect(second, 'a new attempt').to.not.equal(first);
		expect(statusOf(p, 0)?.attempt, 'the memory end again').to.equal(second);
		agreeOnTerms(p);
		const t = await runStart(p, 0);
		expect(t.error, 'the next start').to.equal(undefined);
		expect(statusOf(p, 0), "the store's, not the memory end").to.deep.equal({
			state: 'withdrawn',
			...recordFields(p, 0),
			reason: FENCE
		});
		expect(recordFields(p, 0).attempt).to.not.equal(second);
		// B3 step 2 ranks above the store's own withdrawn record.
		const third = await decline();
		expect(statusOf(p, 0), 'the memory end over the store').to.deep.equal({
			state: 'withdrawn',
			attempt: third,
			direction: 'to-asset',
			giver: 'opener',
			isInitiator: true,
			reason: TEXTS.declined
		});
	});

	it("N4: a peer's decline reason is kept in the canonical form, as the store's reasons are", async () => {
		const p = await conversionPair(s, 'plain');
		agreeOnTerms(p);
		p.link.hold({ from: 0, name: 'conversion_terms' });
		const mark = p.link.sent.length;
		const t = await runStart(p, 0);
		expect(t.error, 'the terms were sent').to.equal(undefined);
		const wire = sentTerms(p, 0, mark);
		p.link.clearRules();
		p.link.held.splice(0);
		p.link.inject(
			1,
			BEIGNET_CUSTOM_MESSAGE_TYPE,
			replyMessage(
				Buffer.from(wire.attempt, 'hex'),
				Buffer.alloc(32),
				'Peer says \u00e9 \\'
			)
		);
		await settleLong(p);
		expect(statusOf(p, 0), 'the decline, escaped').to.deep.equal({
			state: 'withdrawn',
			attempt: wire.attempt,
			direction: 'to-asset',
			giver: 'opener',
			isInitiator: true,
			reason: 'Peer says \\xc3\\xa9 \\x5c'
		});
	});

	it("R3: the acceptor's live attempt shows no attempt, giver or role at its barrier, while its id is still the peer's", async () => {
		const p = await conversionPair(s, 'plain');
		agreeOnTerms(p);
		const barrier = gateBarrier(p, 1);
		const start = track(
			startConversion(p.managers[0], p.channelId, { reference: REF })
		);
		await p.settle();
		await start.done;
		expect(start.error, 'the terms were sent').to.equal(undefined);
		expect(statusOf(p, 1), 'the acceptor at its barrier').to.deep.equal({
			state: 'pending'
		});
		barrier();
		await settleLong(p);
		expect(statusOf(p, 1)?.state, 'it went on').to.equal('withdrawn');
	});

	it('R3: a live attempt whose record write failed shows no agreement digest, and neither does its memory end', async () => {
		const p = await conversionPair(s, 'plain');
		agreeOnTerms(p);
		const write = sinon
			.stub(
				p.stores[0] as unknown as {
					recordConversionAttempt: (...a: unknown[]) => number;
				},
				'recordConversionAttempt'
			)
			.throws(new Error('status probe: the record write failed'));
		p.link.hold({ from: 1, name: 'TX_ABORT' });
		const t = await runStart(p, 0);
		expect(t.error, 'the terms were sent').to.equal(undefined);
		expect(write.called, 'the record was tried').to.equal(true);
		const live = statusOf(p, 0)!;
		expect(
			[live.state, 'agreementDigest' in live, typeof live.attempt],
			'aborting, unrecorded'
		).to.deep.equal(['pending', false, 'string']);
		write.restore();
		p.link.clearRules();
		p.link.release();
		await settleLong(p);
		expect(statusOf(p, 0), 'the memory end').to.deep.equal({
			state: 'withdrawn',
			attempt: live.attempt,
			direction: 'to-asset',
			giver: 'opener',
			isInitiator: true,
			reason: TEXTS.notRecorded
		});
	});

	it("M1 and S5: the peer's terms on a released pair, at each side, leave the giver released and the taker funded; unanswered on the released giver; listing them calls none of the five side-effecting members", async () => {
		const x = await cancelPair(s, 'plain', {}, { shape: 'taker-held' });
		const expected = (): Status[] =>
			[0, 1].map((i) =>
				i === x.G
					? { state: 'released', ...released(x, x.G) }
					: { state: 'funded', ...released(x, x.K) }
			);
		const before = [statusOf(x.p, 0), statusOf(x.p, 1)];
		expect(before, 'released and funded').to.deep.equal(expected());
		for (const from of [x.K, x.G]) {
			const replies = await peerTerms(x.p, from);
			expect(
				replies.map((r) => [r.accept, r.reason]),
				'side ' + (1 - from) + ' opened and refused them'
			).to.deep.equal([[false, TEXTS.otherAttempt]]);
			expect(
				[statusOf(x.p, 0), statusOf(x.p, 1)],
				"the store's status stands"
			).to.deep.equal(expected());
		}
		plant(x.p.stores[x.G], x.p.id, {
			kind: 'conversion-unanswered',
			digest: digestOf(x, x.G)
		});
		expect(statusOf(x.p, x.G), 'unanswered').to.deep.equal({
			state: 'released',
			...released(x, x.G),
			unanswered: true
		});
		// The taker's late packet funds the giver: unanswered is shown on
		// released only.
		x.p.link.clearRules();
		x.p.link.release();
		await settleLong(x.p);
		expect(statusOf(x.p, x.G), 'funded, not unanswered').to.deep.equal({
			state: 'funded',
			...released(x, x.G)
		});
		const calls: string[] = [];
		const undo = [watchMembers(x.p, 0, calls), watchMembers(x.p, 1, calls)];
		try {
			for (const i of [0, 1] as const) statusOf(x.p, i);
			x.p.managers[0].finalOpeningInfo();
		} finally {
			for (const u of undo) u();
		}
		expect(calls, 'S5').to.deep.equal([]);
	});

	it('M1: a local start refused at a precondition after its open, on an adopted channel, leaves adopted', async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const expected = [0, 1].map((i) => ({
			state: 'adopted',
			...released(r, i as 0 | 1)
		}));
		expect([statusOf(r.p, 0), statusOf(r.p, 1)], 'adopted').to.deep.equal(
			expected
		);
		agreeOnTerms(r.p, {});
		for (const i of [0, 1] as const) {
			const deps = conversionDeps(r.p.managers[i]);
			const busy = deps.busy;
			deps.busy = (): boolean => true;
			const mark = r.p.hostLog.length;
			try {
				const t = await runStart(r.p, i);
				expect(t.error, 'side ' + i + ' refused').to.equal(TEXTS.busy);
			} finally {
				deps.busy = busy;
			}
			expect(
				r.p.hostLog.slice(mark).filter((c) => c.side === i),
				'before its id: no host call'
			).to.deep.equal([]);
			expect(statusOf(r.p, i), 'side ' + i + ' still adopted').to.deep.equal(
				expected[i]
			);
		}
		// A later attempt that records and ends at the fence is the one named,
		// not the adopted conversion of an earlier attempt.
		STUB_COIN.salt = ' E1b status fence';
		for (const h of r.p.hosts) h.fundingSigner = 'decline';
		try {
			expect((await runStart(r.p, 0)).error, 'the later start').to.equal(
				undefined
			);
		} finally {
			STUB_COIN.salt = '';
		}
		for (const i of [0, 1] as const)
			expect(statusOf(r.p, i), 'side ' + i + ' names it').to.deep.equal({
				state: 'withdrawn',
				...recordFields(r.p, i),
				reason: FENCE
			});
		expect(recordFields(r.p, 0).attempt).to.not.equal(
			(expected[0] as Status).attempt
		);
	});

	it('funded at both roles; the bump child; a conflict verdict on a funded side; cancelled with its txid, also conflicted (B3 step 3.1, call 3, R2)', async () => {
		const x = await bumpPair(s, 'plain');
		for (const i of [x.G, x.K])
			expect(statusOf(x.p, i), 'side ' + i + ' funded').to.deep.equal({
				state: 'funded',
				...released(x, i)
			});
		const child = await bumped(x, x.G);
		expect(child.childTxid, 'fixture: a child').to.not.equal(x.cand);
		expect(statusOf(x.p, x.G), 'the bump child').to.deep.equal({
			state: 'funded',
			...released(x, x.G),
			bumpTxid: child.childTxid
		});
		const verdict = (i: 0 | 1): string => {
			const f = factsOf(x, i);
			return writeConflict(x, i, {
				txid: 'c1'.repeat(32),
				inputIndex: [...f.localInputs, ...f.peerInputs].filter(
					(n) => n !== f.sharedIndex
				)[0],
				height: 600_005
			});
		};
		expect(verdict(x.K), 'fixture: the taker verdict').to.equal('ok: true');
		expect(statusOf(x.p, x.K), 'conflicted on funded').to.deep.equal({
			state: 'funded',
			...released(x, x.K),
			conflicted: true
		});
		const cancel = await cancelled(x, x.G);
		expect(statusOf(x.p, x.G), 'cancelled').to.deep.equal({
			state: 'cancelled',
			...released(x, x.G),
			bumpTxid: child.childTxid,
			cancelTxid: cancel.cancelTxid
		});
		expect(verdict(x.G), 'fixture: the giver verdict').to.equal('ok: true');
		expect(statusOf(x.p, x.G), 'conflicted on cancelled').to.deep.equal({
			state: 'cancelled',
			...released(x, x.G),
			conflicted: true,
			bumpTxid: child.childTxid,
			cancelTxid: cancel.cancelTxid
		});
	});

	it('S4, S5 and S6: an orphan left by a failed withdrawal write reads pending with orphan, listing it calls none of the five members and changes no row; its later withdrawal, the only new row, reads withdrawn', async () => {
		const p = await conversionPair(s, 'plain');
		agreeOnTerms(p);
		// The attempt ends after both records and before any exits: no
		// `conversion` row, so the withdrawal is the only row that follows.
		p.hosts[1].consent = (): never => {
			throw new Error('status probe: no consent');
		};
		const write = sinon
			.stub(
				p.stores[0] as unknown as {
					withdrawConversionAttempt: (...a: unknown[]) => void;
				},
				'withdrawConversionAttempt'
			)
			.throws(new Error('status probe: the write failed'));
		expect((await runStart(p, 0)).error, 'the start').to.equal(undefined);
		expect(write.called, 'the withdrawal was tried').to.equal(true);
		write.restore();
		const count = attemptRowCount(p.stores[0], p.id);
		expect(count % 2, 'fixture: the record is open').to.equal(1);
		const calls: string[] = [];
		const undo = watchMembers(p, 0, calls);
		let listed: (Status | undefined)[];
		try {
			listed = [statusOf(p, 0), statusOf(p, 0)];
		} finally {
			undo();
		}
		const orphan: Status = {
			state: 'pending',
			...recordFields(p, 0),
			orphan: true
		};
		expect(listed, 'pending with orphan').to.deep.equal([orphan, orphan]);
		expect(calls, 'S5').to.deep.equal([]);
		expect(attemptRowCount(p.stores[0], p.id), 'no row changed').to.equal(
			count
		);
		// The orphan rule at a quiet read withdraws it: one attempt row, and
		// no other conversion scope moves (S6's per-scope key).
		expect(conversionQuiet(p.managers[0], p.id), 'not quiet').to.equal(false);
		expect(attemptRowCount(p.stores[0], p.id), 'withdrawn').to.equal(count + 1);
		const status = statusOf(p, 0)!;
		expect(
			[status.state, status.attempt, status.orphan],
			'the withdrawal read'
		).to.deep.equal(['withdrawn', orphan.attempt, undefined]);
	});

	it('S6: one pair walked through pending, released, funded and adopted reads each state with no stale value, and a listing with no new row reads no scope', async () => {
		const p = await fundingPair(s, 'plain');
		const G = giverSide(p);
		const K = (1 - G) as 0 | 1;
		agreeOnTerms(p);
		p.link.hold({ from: K, name: 'TX_SIGNATURES' });
		const consent = gateMember(p.hosts[0], 'consent');
		const start = track(
			startConversion(p.managers[0], p.channelId, { reference: REF })
		);
		await p.settle();
		await start.done;
		expect(consent.reached(), 'fixture: at the consent').to.equal(true);
		for (const i of [0, 1] as const)
			expect(statusOf(p, i)?.state, 'side ' + i + ' pending').to.equal(
				'pending'
			);
		consent.release();
		await settleLong(p);
		const x = await lockRunOf(p);
		const walk: [string, Status, Status][] = [];
		const read = (label: string): void => {
			walk.push([label, statusOf(p, G)!, statusOf(p, K)!]);
		};
		read('released');
		expect(walk[0], 'released at the giver, funded at the taker').to.deep.equal(
			[
				'released',
				{ state: 'released', ...released(x, G) },
				{ state: 'funded', ...released(x, K) }
			]
		);
		expect(
			scopeReads(() => {
				statusOf(p, G);
				statusOf(p, K);
			}),
			'no new row: no scope read'
		).to.deep.equal([]);
		p.link.clearRules();
		p.link.release();
		await settleLong(p);
		read('funded');
		expect(walk[1]).to.deep.equal([
			'funded',
			{ state: 'funded', ...released(x, G) },
			{ state: 'funded', ...released(x, K) }
		]);
		await adoptBoth(x);
		read('adopted');
		expect(walk[2]).to.deep.equal([
			'adopted',
			{ state: 'adopted', ...released(x, G) },
			{ state: 'adopted', ...released(x, K) }
		]);
		expect(
			scopeReads(() => {
				statusOf(p, G);
				statusOf(p, K);
			}),
			'adopted, no new row: no scope read'
		).to.deep.equal([]);
	});

	it('unreadable: an attempt scope that does not read gives unreadable, and the listing still answers', async () => {
		const p = await conversionPair(s, 'plain');
		plantRaw(p.stores[0], 'conversion-attempt', p.id, {
			kind: 'conversion-other'
		});
		let rows: unknown[] = [];
		expect(() => {
			rows = p.managers[0].finalOpeningInfo();
		}, 'the listing').to.not.throw();
		expect(rows, 'still listed').to.have.length(1);
		expect(statusOf(p, 0)).to.deep.equal({ state: 'unreadable' });
		expect(statusOf(p, 1), 'the other side').to.equal(undefined);
	});
});
