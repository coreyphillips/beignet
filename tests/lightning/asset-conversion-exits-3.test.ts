/**
 * #2151 Step 4b, contract section 13, the exits file: after equal
 * `layout_ack`s both peers authorize the assets, freeze the funding, run the
 * construction, build and sign the candidate's first commitments, check and
 * retain both branches, and the initiator then sends the 4b fence; each side
 * drops its retained candidate and withdraws its attempt record
 * (`conversion-dropped`, then `conversion-withdrawn`), and the channel goes
 * on at its parent. Numbers in titles are the contract's (A1 to A29 of
 * section 13, then the V5 and V10 additions, then W2's burst).
 *
 * Three pairs serve most tests: plain to asset on a plain pair (N = 0),
 * asset to plain on an asset pair at k = 1 (N = 1) and at k = 0 (N = 0, V3).
 *
 * Part 3 of 4: the drop, the restore, the writer and the strict
 * reader, nothing else, routing and quiet holds (A17 to A26).
 */
import { expect } from 'chai';
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import type Database from 'better-sqlite3';
import BetterSqlite from 'better-sqlite3';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { finalChannelOutputClaims } from '../../src/lightning/chain/final-output-claims';
import { BeignetCustomSubtype } from '../../src/lightning/message/custom';
import { encodeAssetOpenConsent } from '../../src/lightning/message/asset-open';
import { MessageType } from '../../src/lightning/message/types';
import { deviceAuthority } from './helpers/channel-type-record';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { checkedFinalConversions } from '../../src/lightning/storage/final-conversion-exits';
import { giverSideOf, never } from './helpers/conversion-managers';
import type { ConversionScopeEvent } from './helpers/conversion-signing';
import {
	attemptEvents,
	attemptRowCount,
	attemptStorage
} from './helpers/conversion-attempts';
import {
	abandoned,
	attemptOf,
	conversionTransportOf,
	enrolledAssetParent,
	FENCE,
	openingAssetBranch,
	PAIR_HEIGHT,
	rawFrame,
	roleOf,
	silenceConversion,
	startConversion,
	storeTerms,
	track,
	updateRound,
	type IConversionPair
} from './helpers/conversion-managers';
import {
	branchRowsOf,
	capture,
	conversionEvents,
	conversionKinds,
	conversionRowCount,
	finalConversionsOf,
	forgedCommitmentSigned,
	fundingsOf,
	lastRowid,
	marks,
	pendingConversionsOf,
	plantConversionEvent,
	scopeCounts,
	toPhase,
	walletDb,
	endedKinds
} from './helpers/conversion-signing';
import {
	claimBytes,
	exitPairs,
	KIND,
	LABEL,
	lastRecord,
	lifecycleKinds,
	quiet,
	R,
	refusal,
	run,
	sha256,
	T
} from './helpers/conversion-exits-suite';

describe('Asset conversion signs both exits up to the 4b fence (#2151 step 4b, section 13, the exits file)', function () {
	this.timeout(240000);
	const { s, shared, fresh } = exitPairs();
	// #2151 Step 4c1 (15.6, V2-S9): a release needs its reservation and a
	// `funding` object, so the tests that planted or wrote a bare release
	// take the giver's two events of a real release from a signing pair.
	let real:
		| Promise<{
				reserved: ConversionScopeEvent;
				released: ConversionScopeEvent;
		  }>
		| undefined;
	const realRelease = (): Promise<{
		reserved: ConversionScopeEvent;
		released: ConversionScopeEvent;
	}> =>
		(real ??= (async (): Promise<{
			reserved: ConversionScopeEvent;
			released: ConversionScopeEvent;
		}> => {
			const q = await fresh('plain', { fundingSigner: 'sign' });
			await run(q, 0);
			const events = conversionEvents(q.stores[q.opener], q.id);
			const reserved = events.find((e) => e.kind === 'funding-reserved');
			const released = events.find((e) => e.kind === 'conversion-released');
			if (!reserved || !released) throw new Error('fixture: no real release');
			return { reserved, released };
		})());

	describe('The drop (A17 to A19)', () => {
		for (const key of ['plain', 'asset1'] as const)
			it(`A17. leaves the candidate dropped, nothing pending, no conversion funding and the exits as they were (${LABEL[key]})`, async () => {
				const p = await shared(key);
				const exitsBefore = p.stores.map((st) =>
					JSON.stringify(st.loadFinalFundingExits(p.id), (_k, v) =>
						typeof v === 'bigint' ? v.toString() : v
					)
				);
				const c = capture(p);
				await run(p, 0);
				for (const i of [0, 1] as const) {
					const store = p.stores[i];
					const conversions = finalConversionsOf(store, p.id);
					expect(conversions.length, 'side ' + i).to.be.greaterThan(0);
					expect(conversions[conversions.length - 1].dropped).to.equal(true);
					expect(pendingConversionsOf(store, p.id)).to.deep.equal([]);
					const txid = Transaction.fromBuffer(
						c.fundings[i]!.transaction
					).getId();
					expect(
						JSON.stringify(fundingsOf(store, p.id), (_k, v) =>
							typeof v === 'bigint' ? v.toString() : v
						),
						'no funding names the candidate'
					).to.not.include(txid);
					expect(
						JSON.stringify(store.loadFinalFundingExits(p.id), (_k, v) =>
							typeof v === 'bigint' ? v.toString() : v
						)
					).to.equal(exitsBefore[i]);
				}
				expect(quiet(p)).to.deep.equal([false, false]);
				await updateRound(p);
			});

		it('A18. runs a second attempt with identical terms to the fence with a new key and digest', async () => {
			const p = await shared('plain');
			const base = marks(p);
			await run(p, 0);
			await run(p, 0);
			for (const i of [0, 1] as const) {
				const attempts = attemptEvents(p.stores[i], p.id).slice(
					base.attempts[i]
				);
				expect(attempts.map((e) => e.kind)).to.deep.equal([
					'conversion-attempt',
					'conversion-withdrawn',
					'conversion-attempt',
					'conversion-withdrawn'
				]);
				const [a, , b] = attempts as unknown as { keyIndex: number }[];
				expect(b.keyIndex, 'a new key').to.not.equal(a.keyIndex);
				const events = conversionEvents(p.stores[i], p.id).slice(
					base.conversions[i]
				);
				// Each attempt ends the same way (contract v2.4).
				expect(events.map((e) => e.kind)).to.deep.equal([
					...endedKinds(p, i),
					...endedKinds(p, i)
				]);
				// The second attempt's rows start after the first attempt's: one
				// digest per attempt, and a new one for the second.
				const n = endedKinds(p, i).length;
				const first = events.slice(0, n).map((e) => e.digest);
				const second = events.slice(n).map((e) => e.digest);
				expect(new Set(first).size, 'one digest in the first').to.equal(1);
				expect(new Set(second).size, 'one digest in the second').to.equal(1);
				expect(second[0], 'a new digest').to.not.equal(first[0]);
			}
		});

		for (const key of ['plain', 'asset1'] as const)
			it(`A19. builds the same claims for the peer's current and a revoked parent commitment after a drop, and counts its branch rows by kind (${LABEL[key]})`, async () => {
				const p = await fresh(KIND[key], key === 'asset1' ? { rounds: 1 } : {});
				const store = p.stores[0];
				const revoked =
					p.kind === 'plain'
						? Transaction.fromBuffer(
								store.loadFinalResolutionStates(p.id)!.remote[0].tx
						  )
						: undefined;
				if (p.kind === 'plain') await updateRound(p);
				const N = BigInt(storeTerms(store, p.id).parent.stateNumber);
				const commitments =
					p.kind === 'plain'
						? [
								Transaction.fromBuffer(
									store.loadFinalResolutionStates(p.id)!.remote[0].tx
								),
								revoked!
						  ]
						: [
								Transaction.fromHex(
									enrolledAssetParent(store, p.id, N).remoteCommitment
								),
								Transaction.fromHex(
									openingAssetBranch(store, p.id).remoteCommitment
								)
						  ];
				const claims = (): string[] =>
					commitments.map((tx) =>
						claimBytes(
							finalChannelOutputClaims(
								{ storage: store, root: p.roots[0] },
								p.channelId,
								tx,
								Buffer.from('0014' + 'cd'.repeat(20), 'hex'),
								1,
								p.dualFunding[0],
								undefined,
								(cid) => store.loadFinalChannelKind(cid)
							)
						)
					);
				const before = claims();
				const rows = branchRowsOf(store, p.id);
				const kindsBefore = conversionKinds(store, p.id).length;
				await run(p, 0);
				expect(abandoned(p, 0)).to.deep.equal([FENCE]);
				// Step 4b's exits and drop, and since Step 4c1 (v2.4) side 0's
				// (the giver's, the opener's) funding-reserved and its told row.
				const ended = [
					'conversion-exits',
					...(p.opener === 0 ? ['funding-reserved'] : []),
					'conversion-dropped',
					'conversion-told'
				];
				expect(conversionKinds(store, p.id).slice(kindsBefore)).to.deep.equal(
					ended
				);
				expect(branchRowsOf(store, p.id) - rows, 'branch rows').to.equal(
					ended.length
				);
				expect(claims()).to.deep.equal(before);
			});
	});

	describe('Restore after a drop (A20, flipped by #2151 Step 7)', () => {
		/** A copy of a snapshot with its conversion rows cut back to the first `keep`. */
		const cut = (
			snapshot: string,
			id: string,
			keep: number,
			tag: string
		): string => {
			const file = snapshot + '.' + tag;
			fs.copyFileSync(snapshot, file);
			const db = new BetterSqlite(file);
			try {
				db.prepare(
					"DELETE FROM final_lifecycle_log WHERE scope = 'conversion' AND channel_id = ? AND sequence > ?"
				).run(id, keep);
			} finally {
				db.close();
			}
			return file;
		};
		/** Side 0's repair from each snapshot with its wallet closed: 'ok', 'unreadable: <text>' or the refusal. */
		const repairs = (p: IConversionPair, files: string[]): string[] => {
			const out: string[] = [];
			const file = (p.stores[0] as unknown as { dbPath: string }).dbPath;
			p.crash(0, {
				afterCrash: () => {
					p.stores[0].close();
					for (const source of files)
						try {
							const r = SqliteStorage.repairAssetSpliceChannel(
								file,
								p.bindings![0],
								source,
								p.id
							) as unknown as { unreadable?: string };
							out.push(
								r.unreadable === undefined
									? 'ok'
									: 'unreadable: ' + r.unreadable
							);
						} catch (e) {
							out.push((e as Error).message);
						}
					p.stores[0] = SqliteStorage.openFinalWallet(file, p.bindings![0]);
				}
			});
			return out;
		};
		const UNREADABLE =
			'unreadable: Asset conversion records cannot be read: Invalid conversion exits';

		it('A20. restores from a copy taken after the drop and one holding the rows before it, refuses a tampered row, and commits a planted release and an unknown kind with unreadable', async () => {
			const p = await fresh('plain');
			const store = p.stores[0];
			let between: number | undefined;
			const retain = store.retainFinalConversionExits.bind(store);
			sinon
				.stub(store, 'retainFinalConversionExits')
				.callsFake((...args: Parameters<typeof retain>) => {
					const out = retain(...args);
					between = conversionKinds(store, p.id).length;
					return out;
				});
			await run(p, 0);
			expect(
				conversionKinds(store, p.id),
				'retained and dropped'
			).to.deep.equal(endedKinds(p, 0));
			expect(between, 'the rows the retain wrote').to.be.a('number');
			const dir = s.dir();
			const after = path.join(dir, 'after.db');
			await store.backup(after);
			const before = cut(after, p.id, between!, 'before');
			// A tampered row: one byte of the drop row's stored bytes.
			const tampered = after + '.tampered';
			fs.copyFileSync(after, tampered);
			const t = new BetterSqlite(tampered);
			const row = t
				.prepare(
					"SELECT rowid AS r, record FROM final_lifecycle_log WHERE scope = 'conversion' AND channel_id = ? ORDER BY sequence DESC LIMIT 1"
				)
				.get(p.id) as { r: number; record: string };
			const at = Math.floor(row.record.length / 2);
			t.prepare(
				'UPDATE final_lifecycle_log SET record = ? WHERE rowid = ?'
			).run(
				row.record.slice(0, at) +
					(row.record[at] === 'a' ? 'b' : 'a') +
					row.record.slice(at + 1),
				row.r
			);
			t.close();
			expect(repairs(p, [after, before, tampered])).to.deep.equal([
				'ok',
				'ok',
				'Backup conversion history differs from the original device'
			]);
			// A planted release of the dropped digest, then an unknown kind.
			// Since Step 4c1 the planted release is well formed (a real one's
			// events under this digest), so only its order breaks the read.
			const digest = conversionEvents(p.stores[0], p.id)[0].digest;
			const { released } = await realRelease();
			plantConversionEvent(p.stores[0], p.id, { ...released, digest });
			expect(repairs(p, [after]), 'the planted release').to.deep.equal([
				UNREADABLE
			]);
			const q = await fresh('plain');
			await run(q, 0);
			const qAfter = path.join(dir, 'q.db');
			await q.stores[0].backup(qAfter);
			plantConversionEvent(q.stores[0], q.id, {
				kind: 'conversion-other',
				digest
			});
			expect(repairs(q, [qAfter]), 'the unknown kind').to.deep.equal([
				UNREADABLE
			]);
		});

		it('A20. reads a drop that is only on the device and restores', async () => {
			const p = await fresh('plain');
			const store = p.stores[0];
			// Since Step 4c1 a told host appends conversion-told after the
			// drop (Z1); a host that never answers leaves the drop last.
			p.hosts[0].abandon = (): unknown => never();
			await run(p, 0);
			const giver = giverSideOf(p.hostLog) === 0;
			expect(conversionKinds(store, p.id)).to.deep.equal([
				'conversion-exits',
				...(giver ? ['funding-reserved'] : []),
				'conversion-dropped'
			]);
			const snapshot = path.join(s.dir(), 'with-drop.db');
			await store.backup(snapshot);
			// The wallet and the source lose the drop row; the device slot keeps it.
			walletDb(store)
				.prepare(
					"DELETE FROM final_lifecycle_log WHERE rowid = (SELECT MAX(rowid) FROM final_lifecycle_log WHERE scope = 'conversion' AND channel_id = ?)"
				)
				.run(p.id);
			expect(conversionRowCount(store, p.id), 'device only').to.equal(
				giver ? 2 : 1
			);
			const source = cut(snapshot, p.id, giver ? 2 : 1, 'no-drop');
			expect(repairs(p, [source])).to.deep.equal(['ok']);
			expect(
				conversionRowCount(p.stores[0], p.id),
				'the drop back from the device'
			).to.equal(giver ? 3 : 2);
		});
	});

	describe('The withdrawal writer and the strict reader (A21, A22)', () => {
		it('A21. drops an undropped candidate before the withdrawal, once, and retain and release refuse a dropped digest', async () => {
			const p = await fresh('plain');
			const at = await toPhase(p, 'P7b', 0);
			const A = at.A;
			const store = p.stores[A];
			expect(conversionKinds(store, p.id).slice(-1)).to.deep.equal([
				'conversion-exits'
			]);
			const writer = attemptStorage(store);
			// The record's own sequence: the scope's rows are 1-based.
			const sequence = attemptRowCount(store, p.id);
			const record = lastRecord(store, p.id);
			silenceConversion(p.managers[A]);
			writer.withdrawConversionAttempt(p.id, sequence, record.attempt, FENCE);
			expect(lifecycleKinds(store, p.id).slice(-3)).to.deep.equal([
				'conversion:conversion-exits',
				'conversion:conversion-dropped',
				'conversion-attempt:conversion-withdrawn'
			]);
			writer.withdrawConversionAttempt(p.id, sequence, record.attempt, FENCE);
			expect(
				conversionKinds(store, p.id).filter((k) => k === 'conversion-dropped')
					.length
			).to.equal(
				conversionKinds(store, p.id).filter((k) => k === 'conversion-exits')
					.length
			);
			const exits = conversionEvents(store, p.id)
				.filter((e) => e.kind === 'conversion-exits')
				.pop()!;
			const { kind: _kind, ...fields } = exits;
			expect(() =>
				store.retainFinalConversionExits(p.id, fields as never, p.roots[A])
			).to.throw(T.dropped);
			const { released } = await realRelease();
			expect(() =>
				(
					store as unknown as {
						releaseFinalConversionExits(
							id: string,
							digest: string,
							funding: unknown
						): void;
					}
				).releaseFinalConversionExits(p.id, exits.digest, released.funding)
			).to.throw(T.dropped);
		});

		it('A21. refuses to drop a released candidate and writes nothing', async () => {
			// Since Step 4c1 a real release: the taker of a signing pair.
			const p = await fresh('plain', { fundingSigner: 'sign' });
			await run(p, 0);
			const A = (1 - p.opener) as 0 | 1;
			const store = p.stores[A];
			expect(conversionKinds(store, p.id)).to.include('conversion-released');
			const rows = lastRowid(store);
			silenceConversion(p.managers[A]);
			expect(() =>
				attemptStorage(store).withdrawConversionAttempt(
					p.id,
					attemptRowCount(store, p.id),
					lastRecord(store, p.id).attempt,
					FENCE
				)
			).to.throw(T.releasedDrop);
			expect(lastRowid(store), 'nothing written').to.equal(rows);
		});

		const plants: [
			string,
			(
				e: Record<string, unknown>,
				rel?: {
					reserved: ConversionScopeEvent;
					released: ConversionScopeEvent;
				}
			) => Record<string, unknown>[]
		][] = [
			[
				'a drop with an extra field',
				(e): Record<string, unknown>[] => [
					{ kind: 'conversion-dropped', digest: e.digest, extra: 1 }
				]
			],
			[
				'a short digest',
				(e): Record<string, unknown>[] => [
					{ kind: 'conversion-dropped', digest: String(e.digest).slice(2) }
				]
			],
			[
				'a digest never retained',
				(): Record<string, unknown>[] => [
					{ kind: 'conversion-dropped', digest: 'ab'.repeat(32) }
				]
			],
			[
				'a second drop',
				(e): Record<string, unknown>[] => [
					{ kind: 'conversion-dropped', digest: e.digest }
				]
			],
			[
				'a drop of a released digest',
				// Since Step 4c1 the release before the drop is a valid one (a
				// real release's events under this digest), so the drop alone
				// refuses it.
				(e, rel): Record<string, unknown>[] => [
					{ ...e, digest: 'cd'.repeat(32) },
					{ ...rel!.reserved, digest: 'cd'.repeat(32) },
					{ ...rel!.released, digest: 'cd'.repeat(32) },
					{ kind: 'conversion-dropped', digest: 'cd'.repeat(32) }
				]
			]
		];
		for (const [what, events] of plants)
			it(`A22. refuses ${what} with "${R.invalidExits}"`, async () => {
				const realEvents = what.includes('released')
					? await realRelease()
					: undefined;
				const p = await fresh('plain');
				await run(p, 0);
				const store = p.stores[0];
				const exits = conversionEvents(store, p.id).find(
					(e) => e.kind === 'conversion-exits'
				);
				expect(exits, 'retained').to.not.equal(undefined);
				expect(() => pendingConversionsOf(store, p.id)).to.not.throw();
				if (realEvents) {
					// The valid part alone reads: only the drop refuses.
					const valid = events(exits!, realEvents).slice(0, 3);
					expect(() =>
						checkedFinalConversions([
							...conversionEvents(store, p.id),
							...valid
						])
					).to.not.throw();
				}
				for (const e of events(exits!, realEvents))
					plantConversionEvent(store, p.id, e);
				expect(() => pendingConversionsOf(store, p.id)).to.throw(
					R.invalidExits
				);
			});
	});

	describe('Nothing else (A23, A24)', () => {
		for (const key of ['plain', 'asset1'] as const)
			it(`A23. changes no lifecycle scope but conversion-attempt and conversion, and reserves no wallet input (${LABEL[key]})`, async () => {
				const p = await shared(key);
				const before = p.stores.map((st) => scopeCounts(st, p.id));
				const base = marks(p);
				await run(p, 0);
				for (const i of [0, 1] as const) {
					const after = scopeCounts(p.stores[i], p.id);
					const changed = Object.keys({ ...before[i], ...after }).filter(
						(k) => (before[i][k] ?? 0) !== (after[k] ?? 0)
					);
					expect(changed.sort(), 'side ' + i).to.deep.equal([
						'conversion',
						'conversion-attempt'
					]);
					expect(
						conversionKinds(p.stores[i], p.id).slice(base.conversions[i])
					).to.deep.equal(endedKinds(p, i));
				}
			});

		for (const key of ['plain', 'asset1'] as const)
			it(`A24. sends no tx_signatures, asks no funding signature, broadcasts nothing and claims no shared input (${LABEL[key]})`, async () => {
				const p = await shared(key);
				const broadcasts: unknown[] = [];
				const listeners = p.managers.map((m) => {
					const fn = (tx: unknown): number => broadcasts.push(tx);
					m.on('broadcast:tx', fn);
					return fn;
				});
				const mark = p.link.sent.length;
				const base = marks(p);
				try {
					await run(p, 0);
				} finally {
					p.managers.forEach((m, i) => m.off('broadcast:tx', listeners[i]));
				}
				for (const i of [0, 1] as const)
					expect(
						conversionKinds(p.stores[i], p.id).slice(base.conversions[i]),
						'side ' + i + ' signed and retained'
					).to.deep.equal(endedKinds(p, i));
				expect(
					p.link.sent.slice(mark).filter((m) => m.name === 'TX_SIGNATURES')
				).to.deep.equal([]);
				expect(p.unexpected.filter((n) => /Funding/.test(n))).to.deep.equal([]);
				expect(broadcasts).to.deep.equal([]);
				for (const st of p.stores) {
					const signer = (
						deviceAuthority(st) as unknown as { db?: Database.Database }
					).db;
					if (!signer) continue;
					const tables = signer
						.prepare("SELECT name FROM sqlite_master WHERE type='table'")
						.all() as { name: string }[];
					for (const { name } of tables) {
						const rows = signer.prepare(`SELECT * FROM "${name}"`).all();
						expect(JSON.stringify(rows), name).to.not.include(
							'final-splice/shared-input'
						);
					}
				}
			});
	});

	describe('Routing (A25)', () => {
		it("A25. takes the candidate's commitment_signed in securing without an abort", async () => {
			const p = await shared('plain');
			const at = await toPhase(p, 'P6', 0);
			await at.release();
			expect(abandoned(p, 0)).to.deep.equal([FENCE]);
			expect(abandoned(p, 1)).to.deep.equal([FENCE]);
		});

		for (const phase of ['P5', 'P7b'] as const)
			it(`A25. aborts with PEER_UPDATED on a commitment_signed naming the parent's funding at ${phase}, with the withdrawal${
				phase === 'P7b' ? ' and the drop' : ''
			} on disk before delivery`, async () => {
				const p = await shared('plain');
				const base = marks(p);
				const at = await toPhase(p, phase, 0);
				const A = at.A;
				const parentTxid = Buffer.from(p.fundingTxid, 'hex').reverse();
				const m = p.managers[A] as unknown as {
					finalTransport: {
						queue(peer: string, id: string, msg: unknown): void;
					};
				};
				const seen: number[][] = [];
				sinon
					.stub(m.finalTransport, 'queue')
					.callsFake((_peer: string, _id: string, msg: unknown) => {
						if (
							(msg as { type: number }).type === MessageType.COMMITMENT_SIGNED
						)
							seen.push([
								attemptRowCount(p.stores[A], p.id) - base.attempts[A],
								conversionRowCount(p.stores[A], p.id) - base.conversions[A]
							]);
					});
				p.managers[A].handleMessage(
					p.nodeIds[at.I],
					MessageType.COMMITMENT_SIGNED,
					forgedCommitmentSigned(p.channelId, parentTxid)
				);
				await p.settle();
				// At P7b the acceptor's tx_abort ends at the initiator's held fence.
				if (phase === 'P7b') await at.release();
				expect(abandoned(p, A), 'side ' + A).to.deep.equal([R.peerUpdated]);
				expect(seen, 'rows at delivery').to.deep.equal([
					[2, phase === 'P7b' ? 2 : 0]
				]);
			});

		it('A25. routes consent and signing frames of another attempt id to the asset splice transport', async () => {
			const p = await shared('plain');
			const at = await toPhase(p, 'P2', 0);
			const splice = (
				p.managers[at.A] as unknown as {
					assetSplice: {
						custom(peer: string, subtype: number, raw: Buffer): void;
					};
				}
			).assetSplice;
			const got = sinon.spy(splice, 'custom');
			const other = randomBytes(32);
			p.managers[at.A].handleAssetOpenFrame(
				p.nodeIds[at.I],
				BeignetCustomSubtype.ASSET_SPLICE_CONSENT,
				encodeAssetOpenConsent({
					attempt: other,
					digest: randomBytes(32),
					signature: randomBytes(64)
				} as never)
			);
			p.managers[at.A].handleAssetOpenFrame(
				p.nodeIds[at.I],
				BeignetCustomSubtype.ASSET_SPLICE,
				rawFrame({
					phase: 3,
					attempt: other,
					digest: randomBytes(32),
					total: 4,
					offset: 0,
					bytes: randomBytes(4)
				})
			);
			await p.settle();
			expect(got.callCount, 'both reached the asset splice transport').to.equal(
				2
			);
			expect(attemptOf(p.managers[at.A], p.id)?.state).to.equal('agreed');
			await at.release();
			expect(abandoned(p, 0)).to.deep.equal([FENCE]);
		});
	});

	describe('Quiet holds through signing (A26)', () => {
		const plainOps = async (
			p: IConversionPair,
			i: 0 | 1
		): Promise<Record<string, string>> => {
			const m = p.managers[i];
			return {
				add: await refusal(() =>
					m.addHtlc(
						p.channelId,
						1_000_000n,
						sha256(randomBytes(32)),
						PAIR_HEIGHT + 100,
						Buffer.alloc(1366)
					)
				),
				fee: await refusal(() => m.updateChannelFee(p.channelId, 555)),
				splice: await refusal(() =>
					m.startFinalSplice(p.channelId, {
						localDelta: '-10000',
						feeBudget: '2000',
						feerate: 1000,
						locktime: PAIR_HEIGHT,
						inputs: [],
						outputs: []
					} as unknown as Parameters<ChannelManager['startFinalSplice']>[1])
				)
			};
		};
		const assetOps = async (
			p: IConversionPair,
			i: 0 | 1
		): Promise<Record<string, string>> => {
			const m = p.managers[i];
			// Only the original opener may change an asset parent's fee; the
			// other side's fee change is refused by that rule first.
			const opener = roleOf(p.stores[i], p.id) === 'opener';
			return {
				...(opener && {
					fee: await refusal(() =>
						m.startAssetSpliceUpdate(p.channelId, [
							{ kind: 'fee', feeratePerKw: 1500 }
						])
					)
				}),
				splice: await refusal(() =>
					m.startAssetSplice(p.channelId, {
						fundingFeeratePerkw: 1000,
						minimumDepth: 3
					} as never)
				)
			};
		};
		for (const [key, phase] of [
			['plain', 'P1'],
			['plain', 'P4'],
			['plain', 'P6'],
			['plain', 'P7b'],
			['asset1', 'P1'],
			['asset1', 'P4'],
			['asset1', 'P6'],
			['asset1', 'P7b']
		] as const)
			it(`A26. (proposed) refuses local updates and splice starts with the held text from the quiet check, and a new conversion with the held text, at ${phase} (${LABEL[key]})`, async () => {
				const p = await shared(key);
				const at = await toPhase(p, phase, 0);
				for (const m of p.managers)
					(
						conversionTransportOf(m) as unknown as { held(id: string): boolean }
					).held = (): boolean => false;
				const sides = phase === 'P7b' ? [at.A] : [0, 1];
				for (const i of sides as (0 | 1)[]) {
					const out =
						p.kind === 'plain' ? await plainOps(p, i) : await assetOps(p, i);
					expect(out, 'side ' + i).to.deep.equal(
						Object.fromEntries(Object.keys(out).map((k) => [k, R.held]))
					);
					const again = track(
						startConversion(p.managers[i], p.channelId, {
							reference: Buffer.alloc(8, 0x77)
						})
					);
					await again.done;
					expect(again.error, 'a new conversion on side ' + i).to.equal(R.held);
				}
				await at.release();
			});
	});
});
