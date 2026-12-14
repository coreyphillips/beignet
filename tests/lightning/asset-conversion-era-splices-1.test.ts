/**
 * #2151 Step 5c2a, contract sections 2, 3, 4, 6 and 7 with amendments v1.1
 * items 4 to 8, 11 and 17: plain splices on a converted channel whose
 * current type is a plain record, started through the manager (section
 * 0's probes: a stub funding provider, `startFinalSplice`, the child
 * reported at depth, both splice_locked over the pair's link).
 *
 * - G0 (section 3): an asset record refuses a plain splice session with
 *   "Final splice requires a plain final channel" (a), on a plain opening
 *   and on an asset opening. At its seed (b) it refused an asset splice
 *   with 2a's text until #2151 Step 5c2b1 and with the seed text since
 *   (5c2b1 v1.1 item 11); since #2151 Step 5c2b2 (section 1, v1.1 item 6)
 *   the start goes to the host, here the pair's stub, which refuses to
 *   propose.
 * - G1 (P1): an asset opening converted to plain splices out in the same
 *   process as the conversion. The era's attempts are read, the active
 *   funding is null while the child is pending; after the adoption the
 *   active funding, `loadFinalChannelType().funding` and the listing name
 *   the child; a payment, a restart (both TLV 5 then name the child) and a
 *   payment go. A backup copy reads the type, the records and the active
 *   funding as the original does, inside and outside a transaction (v1.1
 *   item 4).
 * - G1 (v1.1 item 8): P1 with no payment since the splice: two exits at
 *   the tie (v1.1 item 17), and after a restart a force close before any
 *   chain report broadcasts the child's exit.
 * - G2 (P2): plain to asset to plain, then the same as G1; then the
 *   peer's splice tx_signatures, retransmitted after the adoption, is
 *   absorbed (section 7, the opening transport's drop).
 * - G2 (v1.1 item 6): plain to asset, a restart, back to plain, then a
 *   splice in the same process as the second adoption.
 * - G2 (v1.1 item 11): a splice-in with one wallet input on a plain record
 *   reserves the input while its attempt is pending, and the abort of the
 *   unsigned attempt releases it.
 * - G3 (P2b): a plain opening that spliced in era 0, to asset, back to
 *   plain: a payment with no splice goes (expected green on the base, the
 *   conservation regression pin), then a splice goes.
 * - G4: an aborted in-era attempt with no candidate is placed in its era
 *   by its parent; a later conversion and the era readers ignore it, and
 *   the next plain era holds no attempt.
 * - G5: a reconnect after our splice_locked and before the peer's, on a
 *   plain record: no throw, both adopt; then a peer reestablish naming the
 *   record's funding after our adoption closes nothing (v1.1 item 5).
 * - G6 (v1.1 item 7), live and after a restart: the record's funding
 *   reported with no height and forgotten once the child spends it, the
 *   depth follows the child through parentAtDepth, our lock and the
 *   adoption; a restart with the child unconfirmed watches and
 *   rebroadcasts it; with only the child observed after a restart, the
 *   channel is at depth.
 * - Added after the code (the 5c2a mutation checks), the era's depth:
 *   G7, an adopted splice then an aborted attempt keeps the era's path
 *   (D6); G8, the record's watch alone confirms while a released child is
 *   unreported (D12); G9, after our lock only the child's own depth
 *   counts, not the record's (D14).
 */
import { expect } from 'chai';
import { Transaction, payments } from 'bitcoinjs-lib';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { typed } from './helpers/channel-type-record';
import { MessageType, startFunding } from './helpers/conversion-funding';
import { STUB_COIN, type IWireMessage } from './helpers/conversion-managers';
import {
	closeOf,
	listedState,
	SCRIPT,
	spendsOf
} from './helpers/conversion-two-exits';
import { ChannelState } from '../../src/lightning/channel/types';
import {
	activeOf,
	adoptBoth,
	backupOf,
	convertAgain,
	currentTypeOf,
	depthGates,
	depthOf,
	ERA_SPLICE_OUT,
	eraSplice,
	eraStatesOf,
	expectPayment,
	forgetFunding,
	fundEraSplice,
	fundingOutpoint,
	inTransaction,
	listedFundingOf,
	LOCK_5C2A_TEXTS,
	lockFrom,
	lockRun,
	lockRunOf,
	marksOf,
	mineChild,
	outcome,
	quietReestablish,
	recordOutpoint,
	recordsOf,
	restartBoth,
	restartOver,
	rewriteTlv5,
	setEraProvider,
	setFundingDepth,
	settleLong,
	splicedPlainPair,
	tlv5Names,
	typeFundingOf,
	updatesReadyOf,
	type IEraChild,
	type ILockRun
} from './helpers/conversion-lock';

/** No report of side i, since `mark`, names P2b's conservation failure. */
function expectConserved(r: ILockRun, label: string, marks: number[]): void {
	for (const i of [0, 1] as const)
		expect(
			r.p.errors[i]
				.slice(marks[i])
				.filter((e) => e.includes(LOCK_5C2A_TEXTS.conservation)),
			label + ': side ' + i + ' reports no conservation failure'
		).to.deep.equal([]);
}

/**
 * v1.1 item 4: a backup copy of each side reads `loadFinalChannelType`
 * (funding the child), `loadFinalChannelTypeRecords` and
 * `loadFinalActiveFunding` equal to the original's, inside and outside a
 * transaction.
 */
async function expectBackupReads(
	s: Scratch,
	r: ILockRun,
	child: IEraChild,
	label: string
): Promise<void> {
	for (const i of [0, 1] as const) {
		const store = r.p.stores[i];
		const backup = await backupOf(s, r, i);
		expect(
			backup.canSignFinalOpening,
			label + ': side ' + i + "'s copy is a backup"
		).to.equal(false);
		const reads = (st: typeof store): unknown => ({
			type: typed(st).loadFinalChannelType(r.p.id),
			records: typed(st).loadFinalChannelTypeRecords(r.p.id),
			active: st.loadFinalActiveFunding(r.p.id)
		});
		const original = reads(store) as {
			type: { funding: unknown };
			active: { fundingTxHex: string; fundingOutputIndex: number } | null;
		};
		expect(
			original.type.funding,
			label + ': side ' + i + "'s type funds the child"
		).to.deep.equal({ txid: child.txid, outputIndex: child.index });
		expect(
			original.active && fundingOutpoint(original.active),
			label + ': side ' + i + "'s active funding is the child"
		).to.equal(child.outpoint);
		expect(
			outcome(() => reads(backup)),
			label + ': side ' + i + "'s backup reads"
		).to.equal('ok');
		expect(
			reads(backup),
			label +
				': side ' +
				i +
				"'s backup reads as the original, outside a transaction"
		).to.deep.equal(original);
		expect(
			inTransaction(backup, () => reads(backup)),
			label +
				': side ' +
				i +
				"'s backup reads as the original, inside a transaction"
		).to.deep.equal(original);
		expect(
			inTransaction(store, () => reads(store)),
			label + ': side ' + i + "'s original reads the same inside a transaction"
		).to.deep.equal(original);
	}
}

/**
 * Section 0's run on a plain record, through the manager: the splice is
 * funded (the era's attempts read, the active funding null while the
 * child is pending), mined and locked by both, and adopted; the readers
 * and the listing then name the child, a payment goes, both restart (the
 * record's funding and the child reported again), both TLV 5 name the
 * child, and a payment goes.
 */
async function spliceOnRecord(
	s: Scratch,
	r: ILockRun,
	label: string,
	backup = false
): Promise<IEraChild> {
	const record = recordOutpoint(recordsOf(r, 0).at(-1)!);
	for (const i of [0, 1] as const)
		expect(
			currentTypeOf(r, i),
			label + ': side ' + i + "'s current type is a plain record"
		).to.equal('plain');
	const child = await fundEraSplice(r, label);
	for (const i of [0, 1] as const) {
		expect(
			r.p.stores[i]
				.loadFinalSpliceAttempts(r.p.id)
				.map((a) => fundingOutpoint(a.intent.parent)),
			label +
				': side ' +
				i +
				"'s era attempts are the splice alone, on the record's funding"
		).to.deep.equal([record]);
		expect(
			activeOf(r, i),
			label +
				': side ' +
				i +
				' has no active funding while the child is pending'
		).to.equal('none');
		expect(
			typeFundingOf(r, i),
			label +
				': side ' +
				i +
				"'s type still funds the record while the child is pending"
		).to.equal(record);
	}
	await mineChild(r, child);
	for (const i of [0, 1] as const) {
		expect(
			activeOf(r, i),
			label + ': side ' + i + "'s active funding is the child"
		).to.equal(child.outpoint);
		expect(
			typeFundingOf(r, i),
			label + ': side ' + i + "'s loadFinalChannelType().funding is the child"
		).to.equal(child.outpoint);
		expect(
			listedFundingOf(r, i),
			label + ': side ' + i + "'s listing names the child and its value"
		).to.deep.equal({
			outpoint: child.outpoint,
			satoshis: String(child.value)
		});
	}
	if (backup) await expectBackupReads(s, r, child, label);
	await expectPayment(r, r.G, label + ' after the splice');
	await restartOver(r, [
		[r.cand, r.height],
		[child.txid, child.height!]
	]);
	expect(
		await tlv5Names(r),
		label + ": after a restart both sides' TLV 5 name the child"
	).to.deep.equal([child.txid, child.txid]);
	await expectPayment(r, r.K, label + ' after a restart');
	return child;
}

/**
 * v1.1 item 7 and section 6 on a funded, unconfirmed child: the child is
 * seen in the mempool with its parent at depth, then the record's funding
 * is reported with no height and its depth forgotten on both sides (the
 * watcher's two calls once the child spends it). Each side stays at depth
 * through the child's parentAtDepth; side 0's lock, side 1 then by
 * parentAtDepth with side 0's lock taken; and the adoption on both.
 */
async function expectEraDepth(
	r: ILockRun,
	child: IEraChild,
	label: string
): Promise<void> {
	const depths = (): boolean[] => [depthOf(r, 0), depthOf(r, 1)];
	for (const i of [0, 1] as const)
		r.p.managers[i].observeFinalFunding(r.p.id, child.txid, 0, true);
	await settleLong(r.p);
	for (const i of [0, 1] as const) forgetFunding(r, i, r.cand);
	await settleLong(r.p);
	expect(
		depths(),
		label +
			": both sides stay at depth through the child's parentAtDepth, the record forgotten"
	).to.deep.equal([true, true]);
	await mineChild(r, child, [0]);
	expect(
		r.p.stores[0].loadFinalSpliceAttempts(r.p.id).at(-1)?.localLock,
		label + ': side 0 locks the child'
	).to.equal(child.txid);
	expect(
		depths(),
		label +
			": side 0 stays at depth through its lock, side 1 through the child's parentAtDepth"
	).to.deep.equal([true, true]);
	await mineChild(r, child, [1]);
	for (const i of [0, 1] as const)
		expect(
			activeOf(r, i),
			label + ': side ' + i + ' adopts the child'
		).to.equal(child.outpoint);
	expect(
		depths(),
		label + ': both sides stay at depth through the adopted child'
	).to.deep.equal([true, true]);
	for (const i of [0, 1] as const)
		expect(
			updatesReadyOf(r, i),
			label + ': side ' + i + ' takes updates after the adoption'
		).to.equal(true);
}

/** A wallet coin of 20,000 sat on a P2WPKH script, its own by its tag. */
function walletCoin(tag: string): Transaction {
	const coin = new Transaction();
	coin.addInput(Buffer.alloc(32, tag.length), 0);
	coin.addOutput(
		payments.p2wpkh({ hash: Buffer.alloc(20, 9) }).output!,
		20_000
	);
	return coin;
}

describe('Plain splices on a converted channel 1 (#2151 Step 5c2a, sections 2, 3, 4, 6 and 7)', function () {
	this.timeout(180000);
	const s = scratch('conversion-era-splices-1-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	/** The two asset records of G0, built once by the first case that asks. */
	let assetRecords: Promise<[string, ILockRun][]> | undefined;
	const records = (): Promise<[string, ILockRun][]> =>
		(assetRecords ??= (async (): Promise<[string, ILockRun][]> => {
			const plain = await lockRun(s, 'plain');
			await adoptBoth(plain);
			const asset = await lockRun(s, 'asset');
			await adoptBoth(asset);
			const { r2 } = await convertAgain(asset, ' G0');
			await adoptBoth(r2);
			return [
				['plain opening', plain],
				['asset opening', r2]
			];
		})());

	it('G0 (a). an asset record refuses a plain splice session with the plain splice text, on a plain opening and on an asset opening (section 3)', async () => {
		for (const [label, r] of await records())
			for (const i of [0, 1] as const) {
				expect(
					currentTypeOf(r, i),
					label + ': side ' + i + "'s current type"
				).to.equal('asset');
				expect(
					outcome(() => r.p.stores[i].finalSpliceSession(r.p.id, r.p.roots[i])),
					label + ': side ' + i + "'s plain splice session"
				).to.equal('throws: ' + LOCK_5C2A_TEXTS.plainOnly);
			}
	});

	// Flipped by #2151 Step 5c2b1 (section 1, v1.1 item 11): the seed text;
	// and by #2151 Step 5c2b2 (section 1, v1.1 item 6): the start goes to
	// the host. Side 0 starts on the plain opening and side 1 on the asset
	// opening, so each side starts once with no attempt of the other open.
	it("G0 (b). an asset record at its seed starts an asset splice, on a plain opening from side 0 and on an asset opening from side 1: the start goes to the host, the pair's stub, which refuses to propose, reported locally (section 3; 5c2b1 and 5c2b2 section 1)", async (): Promise<void> => {
		const sides = [0, 1] as const;
		for (const [k, [label, r]] of (await records()).entries()) {
			const i = sides[k];
			const marks = [r.p.errors[0].length, r.p.errors[1].length];
			let refused = 'none';
			try {
				await r.p.managers[i].startAssetSplice(r.p.channelId, {
					fundingFeeratePerkw: 253,
					minimumDepth: 3
				});
			} catch (e) {
				refused = (e as Error).message;
			}
			await settleLong(r.p);
			expect(
				{
					refused,
					reported: r.p.errors[i].slice(marks[i])[0]
				},
				label +
					': side ' +
					i +
					"'s asset splice start at the seed goes to its host, which refuses to propose"
			).to.deep.equal({
				refused: 'none',
				reported: 'Stub asset host was asked to proposeSplice'
			});
		}
	});

	it("G1 (P1). an asset opening converted to plain splices out in the same process as the conversion: the era's attempts are read and the active funding is null while the child is pending; after the adoption the active funding, the type's funding and the listing name the child, and a backup copy reads the same (v1.1 item 4); a payment, a restart with both TLV 5 naming the child, and a payment go", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		await spliceOnRecord(s, r, 'G1', true);
	});

	it("G1 (v1.1 item 8). an asset opening converted to plain, spliced with no payment since: both sides hold the child's and the record's exits at the tie (v1.1 item 17), and after a restart a force close before any chain report broadcasts the child's exit", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const child = await eraSplice(r, 'G1 item 8');
		for (const i of [0, 1] as const)
			expect(
				r.p.stores[i]
					.loadFinalFundingExits(r.p.id)
					.map((e) => Buffer.from(e.fundingTxid).reverse().toString('hex'))
					.sort(),
				'side ' + i + "'s exits at the tie are the child's and the record's"
			).to.deep.equal([child.txid, r.cand].sort());
		// A restart reports nothing of the channel but the opening.
		for (const i of [0, 1] as const) await r.p.restart(i);
		for (const i of [0, 1] as const) {
			const out = r.p.managers[i].forceClose(r.p.channelId, SCRIPT);
			expect(
				{ ok: out.ok, error: out.error },
				'side ' + i + "'s force close before any chain report"
			).to.deep.equal({ ok: true, error: undefined });
			const tx = out.actions.find((a) => 'tx' in a) as
				| { tx?: Buffer }
				| undefined;
			expect(
				tx?.tx && spendsOf(tx.tx),
				'side ' + i + "'s force close broadcasts the child's exit"
			).to.equal(child.txid);
		}
	});

	it("G2 (P2). plain to asset to plain, then the same as G1 on the second record; after it the peer's retransmitted splice tx_signatures is absorbed with no report, warning or exit, and a payment goes (section 7)", async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' G2');
		await adoptBoth(r2);
		const mark = r2.p.link.sent.length;
		const child = await spliceOnRecord(s, r2, 'G2');
		const signatures = r2.p.link.sent
			.slice(mark)
			.filter((m) => m.from === 1 && m.type === MessageType.TX_SIGNATURES);
		expect(
			signatures.length,
			"side 1 sent the splice's tx_signatures"
		).to.be.greaterThan(0);
		const marks = marksOf(r2, 0);
		r2.p.link.inject(1, MessageType.TX_SIGNATURES, signatures.at(-1)!.payload);
		await settleLong(r2.p);
		expect(
			r2.p.errors[0].slice(marks.errors),
			"side 0 reports nothing for the peer's retransmitted tx_signatures"
		).to.deep.equal([]);
		quietReestablish(r2, 0, marks);
		expect(
			activeOf(r2, 0),
			"side 0's active funding is still the child"
		).to.equal(child.outpoint);
		await expectPayment(r2, r2.G, 'G2 after the retransmit');
	});

	it('G2 (v1.1 item 6). plain to asset, a restart, back to plain: a splice starts in the same process as the second adoption, adopts, and a payment goes', async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		await restartBoth(r);
		const { r2 } = await convertAgain(r, ' G2 item 6');
		await adoptBoth(r2);
		for (const i of [0, 1] as const)
			expect(
				updatesReadyOf(r2, i),
				'side ' + i + ' takes plain updates after the second adoption'
			).to.equal(true);
		await eraSplice(r2, 'G2 item 6');
		await expectPayment(r2, r2.G, 'G2 item 6 after the splice');
	});

	it('G2 (v1.1 item 11). a splice-in with one wallet input on a plain record: side 0 reserves the input while its attempt is pending, and the abort of the unsigned attempt on reconnect releases it, through the provider once', async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const coin = walletCoin('G2 item 11');
		const input = coin.getId() + ':0';
		const reserved = (): string[] => [
			...r.p.stores[0].loadFinalSpliceWalletOutpoints()
		];
		const before = reserved();
		expect(
			before,
			"side 0's wallet input is not reserved before"
		).to.not.include(input);
		const released = setEraProvider(r.p);
		// Side 1 never hears the splice: the attempt stays unsigned.
		r.p.link.hold((m: IWireMessage): boolean => m.from === 0);
		expect(
			outcome(() =>
				r.p.managers[0].startFinalSplice(r.p.channelId, {
					...ERA_SPLICE_OUT,
					localDelta: '10000',
					inputs: [{ prevTxHex: coin.toHex(), vout: 0, sequence: 0xfffffffd }],
					outputs: []
				})
			),
			'side 0 starts a splice-in'
		).to.equal('ok');
		await settleLong(r.p);
		expect(
			reserved().filter((o) => !before.includes(o)),
			"side 0 reserves the splice-in's wallet input while its attempt is pending"
		).to.deep.equal([input]);
		r.p.link.clearRules();
		r.p.link.held.splice(0);
		r.p.disconnect();
		await r.p.reconnect();
		await settleLong(r.p);
		const last = r.p.stores[0].loadFinalSpliceAttempts(r.p.id).at(-1);
		expect(
			last && {
				aborted: last.aborted !== undefined,
				released: !!last.inputsReleased
			},
			"side 0's splice-in attempt is aborted on reconnect and its inputs released"
		).to.deep.equal({ aborted: true, released: true });
		expect(
			released[0],
			"side 0's provider is asked to release the input once"
		).to.deep.equal([input]);
		expect(
			reserved().filter((o) => !before.includes(o)),
			'side 0 reserves nothing more after the abort'
		).to.deep.equal([]);
	});

	it('G3 (P2b). a plain opening that spliced in era 0, to asset, back to plain: a payment with no splice goes (expected green, the conservation regression pin), then a splice goes', async () => {
		const f = await splicedPlainPair(s, 'none');
		const run = await startFunding(f.p, 0);
		await run.start.done;
		await settleLong(f.p);
		expect(run.start.error, 'side 0 starts the first conversion').to.equal(
			undefined
		);
		const r = await lockRunOf(f.p);
		expect(r.parent, 'the first parent is the era 0 splice').to.equal(
			f.child.getId()
		);
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' G3');
		await adoptBoth(r2);
		const marks = [0, 1].map((i) => r2.p.errors[i].length);
		for (const i of [0, 1] as const)
			expect(
				r2.p.stores[i].loadFinalSpliceAttempts(r2.p.id),
				'side ' + i + "'s era 2 holds no attempt: era 0's splice is not in it"
			).to.deep.equal([]);
		await expectPayment(r2, r2.G, 'G3 a payment with no splice');
		expectConserved(r2, 'G3 after the payment', marks);
		await spliceOnRecord(s, r2, 'G3');
		expectConserved(r2, 'G3 after the splice', marks);
	});

	it("G4. an aborted in-era attempt with no candidate is placed in its era by its parent: era 1 lists it, nothing reads it as pending, a later conversion starts from record 1's funding, era 1's reader holds only record 1's commitments, and the next plain era (record 3) holds no attempt", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const record1 = recordOutpoint(recordsOf(r, 0)[0]);
		setEraProvider(r.p);
		// Side 1 never hears the splice: the attempt has no candidate.
		r.p.link.hold((m: IWireMessage): boolean => m.from === 0);
		expect(
			outcome(() =>
				r.p.managers[0].startFinalSplice(r.p.channelId, ERA_SPLICE_OUT)
			),
			'side 0 starts a splice'
		).to.equal('ok');
		await settleLong(r.p);
		r.p.link.clearRules();
		r.p.link.held.splice(0);
		r.p.disconnect();
		await r.p.reconnect();
		await settleLong(r.p);
		expect(
			r.p.stores[0].loadFinalSpliceAttempts(r.p.id).map((a) => ({
				parent: fundingOutpoint(a.intent.parent),
				aborted: a.aborted !== undefined,
				candidate: !!a.candidate
			})),
			"side 0's era 1 attempts: the aborted one, with no candidate, on record 1's funding"
		).to.deep.equal([{ parent: record1, aborted: true, candidate: false }]);
		for (const i of [0, 1] as const) {
			expect(
				activeOf(r, i),
				'side ' +
					i +
					"'s active funding is record 1's: the abort is not pending"
			).to.equal(record1);
			expect(
				typeFundingOf(r, i),
				'side ' + i + "'s type funds record 1"
			).to.equal(record1);
		}
		const { r2 } = await convertAgain(r, ' G4 second');
		expect(
			r2.parent + ':' + r2.parentIndex,
			"the later conversion's parent is record 1's funding"
		).to.equal(record1);
		await adoptBoth(r2);
		for (const i of [0, 1] as const) {
			const era1 = eraStatesOf(r2, i, 1);
			expect(era1, 'side ' + i + "'s era 1 reader reads").to.not.equal(null);
			const spends = [era1!.local, ...era1!.locals, ...era1!.remote].map((v) =>
				spendsOf(v.tx)
			);
			expect(
				[...new Set(spends)],
				'side ' + i + "'s era 1 commitments all spend record 1's funding"
			).to.deep.equal([r.cand]);
		}
		const { r2: r3 } = await convertAgain(r2, ' G4 third');
		await adoptBoth(r3);
		for (const i of [0, 1] as const) {
			expect(
				recordsOf(r3, i).map((x) => x.type),
				'side ' + i + "'s records"
			).to.deep.equal(['plain', 'asset', 'plain']);
			expect(
				r3.p.stores[i].loadFinalSpliceAttempts(r3.p.id),
				'side ' + i + "'s era 3 holds no attempt: era 1's abort stays in era 1"
			).to.deep.equal([]);
		}
		await expectPayment(r3, r3.G, 'G4 in era 3');
	});

	it("G5. a reconnect after our splice_locked and before the peer's, on a plain record: our TLV 5 names the child, the peer takes it as our lock with no throw, and both adopt; then a peer reestablish naming the record's funding after our adoption is accepted and closes nothing (v1.1 item 5)", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const child = await fundEraSplice(r, 'G5');
		// Side 0 locks; its splice_locked never reaches side 1.
		r.p.link.drop(lockFrom(0));
		await mineChild(r, child, [0]);
		const attempt = (i: 0 | 1): { localLock?: string; peerLock?: string } => {
			const a = r.p.stores[i].loadFinalSpliceAttempts(r.p.id).at(-1);
			return { localLock: a?.localLock, peerLock: a?.peerLock };
		};
		expect(attempt(0), 'side 0 locked the child alone').to.deep.equal({
			localLock: child.txid,
			peerLock: undefined
		});
		expect(attempt(1), 'side 1 holds no lock').to.deep.equal({
			localLock: undefined,
			peerLock: undefined
		});
		r.p.link.clearRules();
		const marks = [marksOf(r, 0), marksOf(r, 1)];
		const names = await tlv5Names(r);
		expect(names[0], "side 0's TLV 5 names the child it locked").to.equal(
			child.txid
		);
		for (const i of [0, 1] as const) {
			expect(
				r.p.errors[i].slice(marks[i].errors),
				'side ' + i + ' reports nothing across the reconnect'
			).to.deep.equal([]);
			quietReestablish(r, i, marks[i]);
		}
		expect(
			attempt(1).peerLock,
			"side 1 takes side 0's lock from its TLV 5"
		).to.equal(child.txid);
		await mineChild(r, child, [1]);
		for (const i of [0, 1] as const)
			expect(activeOf(r, i), 'side ' + i + ' adopts the child').to.equal(
				child.outpoint
			);
		// v1.1 item 5: side 1's reestablish names the record's funding.
		const swap = rewriteTlv5(r, 1, r.cand);
		const after = [marksOf(r, 0), marksOf(r, 1)];
		r.p.disconnect();
		await r.p.settle();
		await r.p.reconnect();
		swap();
		await settleLong(r.p);
		quietReestablish(r, 0, after[0]);
		expect(
			closeOf(r.p.managers[0], r.p.id),
			"side 0 records no close for the peer's TLV 5 naming the record's funding"
		).to.equal(undefined);
		expect(listedState(r, 0), 'side 0 lists the channel normal').to.equal(
			ChannelState.NORMAL
		);
		await expectPayment(r, r.G, 'G5 after the reestablish');
	});

	it("G6 (live, v1.1 item 7). plain to asset to plain, a splice child seen in the mempool on the record's funding at depth, then the record's funding reported with no height and its depth forgotten, as the watcher does: each side stays at depth through the child's parentAtDepth, through our lock, and through the adoption, and a payment goes", async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' G6 live');
		await adoptBoth(r2);
		const child = await fundEraSplice(r2, 'G6 live');
		await expectEraDepth(r2, child, 'G6 live');
		await expectPayment(r2, r2.G, 'G6 live after the adoption');
	});

	it('G6 (restart, v1.1 item 7). plain to asset to plain, a splice funded and unconfirmed, then a restart: each side watches and rebroadcasts the child, the depth follows the child through parentAtDepth, our lock and the adoption with the record forgotten, and after a second restart with only the child observed each side is at depth and a payment goes', async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' G6 restart');
		await adoptBoth(r2);
		const child = await fundEraSplice(r2, 'G6 restart');
		const marks = [0, 1].map((i) => ({
			watches: r2.p.watches[i].length,
			broadcasts: r2.p.broadcasts[i].length
		}));
		await restartOver(r2, []);
		for (const i of [0, 1] as const) {
			expect(
				r2.p.watches[i]
					.slice(marks[i].watches)
					.filter((w) => w.txid === child.txid)
					.map((w) => w.outputIndex),
				'side ' + i + "'s start watches the pending child"
			).to.include(child.index);
			expect(
				r2.p.broadcasts[i]
					.slice(marks[i].broadcasts)
					.map((raw) => Transaction.fromBuffer(raw).getId()),
				'side ' + i + "'s start rebroadcasts the pending child"
			).to.include(child.txid);
		}
		await expectEraDepth(r2, child, 'G6 restart');
		await restartOver(r2, [[child.txid, child.height!]]);
		for (const i of [0, 1] as const) {
			expect(
				depthOf(r2, i),
				'side ' +
					i +
					' is at depth after a restart with only the child observed'
			).to.equal(true);
			expect(
				updatesReadyOf(r2, i),
				'side ' +
					i +
					' takes updates after a restart with only the child observed'
			).to.equal(true);
		}
		await expectPayment(r2, r2.K, 'G6 restart with only the child observed');
	});
	it("G7 (the 5c2a mutation checks, D6). an asset opening to plain, an in-era splice adopted, then a second in-era attempt aborted with no candidate: with the record's funding forgotten and the child at depth, both sides stay at depth by the plain gate and a payment goes; after a restart with only the child observed, the same", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const child = await eraSplice(r, 'G7');
		setEraProvider(r.p);
		// Side 1 never hears the second splice: the attempt has no candidate.
		r.p.link.hold((m: IWireMessage): boolean => m.from === 0);
		expect(
			outcome(() =>
				r.p.managers[0].startFinalSplice(r.p.channelId, ERA_SPLICE_OUT)
			),
			'G7: side 0 starts a second splice'
		).to.equal('ok');
		await settleLong(r.p);
		r.p.link.clearRules();
		r.p.link.held.splice(0);
		r.p.disconnect();
		await r.p.reconnect();
		await settleLong(r.p);
		const last = r.p.stores[0].loadFinalSpliceAttempts(r.p.id).at(-1);
		expect(
			last && {
				parent: fundingOutpoint(last.intent.parent),
				aborted: last.aborted !== undefined,
				candidate: !!last.candidate
			},
			"G7: side 0's latest era attempt is the aborted one, on the child, with no candidate"
		).to.deep.equal({
			parent: child.outpoint,
			aborted: true,
			candidate: false
		});
		for (const i of [0, 1] as const) forgetFunding(r, i, r.cand);
		await settleLong(r.p);
		for (const i of [0, 1] as const) {
			expect(
				depthGates(r, i),
				'G7: side ' + i + ': the adopted child at depth, by the plain gate'
			).to.deep.equal([['fundingDepth', true]]);
			expect(depthOf(r, i), 'G7: side ' + i + ' is at depth').to.equal(true);
		}
		await expectPayment(r, r.G, 'G7 after the aborted attempt');
		await restartOver(r, [[child.txid, child.height!]]);
		for (const i of [0, 1] as const) {
			expect(
				depthOf(r, i),
				'G7: side ' +
					i +
					' is at depth after a restart with only the child observed'
			).to.equal(true);
			expect(
				updatesReadyOf(r, i),
				'G7: side ' + i + ' takes updates after the restart'
			).to.equal(true);
		}
		await expectPayment(r, r.K, 'G7 after a restart');
	});

	it("G8 (the 5c2a mutation checks, D12). an asset opening to plain, an in-era splice funded and unreported: with the record's funding at depth and the opening's not, each side is at depth by the plain gate, the record's watch alone; with the record's depth forgotten too, neither is", async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const child = await fundEraSplice(r, 'G8');
		for (const i of [0, 1] as const) {
			setFundingDepth(r, i, child.txid, false);
			setFundingDepth(r, i, r.p.fundingTxid, false);
			setFundingDepth(r, i, r.cand, true);
			expect(
				depthGates(r, i),
				'G8: side ' + i + ": the record's funding at depth, by the plain gate"
			).to.deep.equal([['fundingDepth', true]]);
			expect(depthOf(r, i), 'G8: side ' + i + ' is at depth').to.equal(true);
			setFundingDepth(r, i, r.cand, false);
			expect(
				depthGates(r, i),
				'G8: side ' + i + ": the record's funding off depth too"
			).to.deep.equal([['fundingDepth', false]]);
			expect(depthOf(r, i), 'G8: side ' + i + ' has no depth').to.equal(false);
		}
	});

	it("G9 (the 5c2a mutation checks, D14). plain to asset to plain, a splice funded, side 0's lock and not the peer's (G6 live's point): with the child's depth forgotten and the record's funding back at depth, side 0 has no depth", async () => {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const { r2 } = await convertAgain(r, ' G9');
		await adoptBoth(r2);
		const child = await fundEraSplice(r2, 'G9');
		await mineChild(r2, child, [0]);
		const attempt = r2.p.stores[0].loadFinalSpliceAttempts(r2.p.id).at(-1);
		expect(
			{ localLock: attempt?.localLock, peerLock: attempt?.peerLock },
			'G9: side 0 locked the child, the peer has not'
		).to.deep.equal({ localLock: child.txid, peerLock: undefined });
		setFundingDepth(r2, 0, child.txid, false);
		setFundingDepth(r2, 0, r2.cand, true);
		expect(
			depthGates(r2, 0),
			"G9: side 0 after its lock: the child off depth, the record's funding at depth, by the plain gate"
		).to.deep.equal([['fundingDepth', false]]);
		expect(depthOf(r2, 0), 'G9: side 0 has no depth').to.equal(false);
	});
});
