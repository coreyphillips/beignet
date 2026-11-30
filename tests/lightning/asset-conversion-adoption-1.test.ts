/**
 * #2151 Step 5a, contract sections 1, 2.2, 2.7, 3 and 4.2 (with amendment
 * v2.1 items 4 and 5): the `channel-type` record at the second lock, its
 * input built from what is on disk, the refused append and its report,
 * the attempt record's close, and the release's `peerCommit` and
 * `attempt`. Each case runs on the plain parent and the asset parent.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { decodeCommitmentSignedMessage } from '../../src/lightning/message/channel-commitment';
import { decodeTxCompleteMessage } from '../../src/lightning/message/interactive-tx';
import { verifyConversionRelease } from '../../src/lightning/storage/final-conversion-funding';
import { hasFinalBranchRows } from '../../src/lightning/chain/final-spend-branch';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { scratch } from './helpers/channel-type-pairs';
import { deviceAuthority, typed } from './helpers/channel-type-record';
import {
	eventOf,
	fundingPair,
	giverSide,
	kindsOf,
	MessageType,
	plantedPeerCommit,
	releaseOf,
	startFunding
} from './helpers/conversion-funding';
import { conversionRowCount, journalOf } from './helpers/conversion-signing';
import {
	adopted,
	attemptState,
	callsOf,
	checkTypeOf,
	confirmedRows,
	copyOf,
	DIRECTION,
	flipHex,
	LOCK_BASE_TEXTS,
	LOCK_TEXTS,
	lockBoth,
	lockRun,
	lockSide,
	NEW_TYPE,
	openAttempt,
	outcome,
	PAIRS,
	recordsOf,
	recordTxid,
	releaseFields,
	reportsOf,
	storeMethod,
	typeInputOf,
	type ILockRun
} from './helpers/conversion-lock';

type Json = Record<string, unknown>;
const PENDING_RESTORE =
	'Restore of a channel with a pending type conversion is not supported yet';
const RECORDED_RESTORE =
	'Restore of a channel with a recorded type change is not supported yet';
const other = (i: 0 | 1): 0 | 1 => (1 - i) as 0 | 1;

/** The retained exits on side i. */
const exitsOf = (r: ILockRun, i: 0 | 1): Json =>
	eventOf(r.p.stores[i], r.p.id, 'conversion-exits') as unknown as Json;

/** The commit nonce at N + 1 of a tx_complete payload, hex. */
const nextNonce = (hex: string): string =>
	decodeTxCompleteMessage(Buffer.from(hex, 'hex'), {
		taproot: true
	}).commitNonces!.next.toString('hex');

/** Side i's private `typeLedgerAt(opening, current)` at N. */
function ledgerAt(
	r: ILockRun,
	i: 0 | 1
): {
	nextLocalId: string;
	nextPeerId: string;
	revocations: { localRevoke?: string; peerRevoke?: string };
} {
	const store = r.p.stores[i] as unknown as {
		finalOpeningRecord(id: string): unknown;
		typeLedgerAt(
			opening: unknown,
			current: unknown
		): ReturnType<typeof ledgerAt>;
	};
	return store.typeLedgerAt(
		store.finalOpeningRecord(r.p.id),
		typed(r.p.stores[i]).loadFinalChannelType(r.p.id)
	);
}

/** A JSON value with every object's keys sorted, so equality ignores key order. */
function sortedKeys(v: unknown): unknown {
	if (Array.isArray(v)) return v.map(sortedKeys);
	if (!v || typeof v !== 'object') return v;
	return Object.fromEntries(
		Object.keys(v as Json)
			.sort()
			.map((k) => [k, sortedKeys((v as Json)[k])])
	);
}

/**
 * Section 3 pin 3: the fields of `input` that differ from their
 * independent sources on side i (an empty list when every one matches).
 */
function mismatches(r: ILockRun, i: 0 | 1, input: Json): string[] {
	const out: string[] = [];
	const exits = exitsOf(r, i);
	const cand = exits.candidate as Json;
	const release = releaseOf(r.p.stores[i], r.p.id) as unknown as Json;
	const seed = input.seed as Json;
	// Key order is not compared: a record's canonical form orders an asset
	// member's holder fields differently from the retained branch.
	const same = (name: string, a: unknown, b: unknown): void => {
		if (JSON.stringify(sortedKeys(a)) !== JSON.stringify(sortedKeys(b)))
			out.push(name);
	};
	same('type', input.type, cand.type);
	same('stateNumber', input.stateNumber, exits.stateNumber);
	same('funding', input.funding, cand.funding);
	same('parent', input.parent, {
		txid: r.parent,
		outputIndex: r.parentIndex
	});
	const ledger = ledgerAt(r, i);
	same('nextLocalId', seed.nextLocalId, ledger.nextLocalId);
	same('nextPeerId', seed.nextPeerId, ledger.nextPeerId);
	same('localRevoke', seed.localRevoke, ledger.revocations.localRevoke);
	same('peerRevoke', seed.peerRevoke, ledger.revocations.peerRevoke);
	const localNext = nextNonce(String(release.localTxComplete));
	const peerNext = nextNonce(String(release.peerTxComplete));
	if (input.type === 'plain') {
		const local = seed.local as Json;
		const remote = seed.remote as Json;
		const recovery = cand.localRecovery as Json;
		same('channelType', input.channelType, cand.channelType);
		same('local.tx', local.tx, cand.localCommitment);
		same('remote.tx', remote.tx, cand.remoteCommitment);
		same('local.signed', local.signed, release.peerCommit);
		same('local.nextNonce', local.nextNonce, {
			pub: localNext,
			source: 'splice'
		});
		same('remote.nextNonce', remote.nextNonce, { pub: peerNext });
		same('funds', seed.funds, {
			feeratePerKw: recovery.feeratePerKw,
			local: recovery.localBalanceMsat,
			peer: recovery.remoteBalanceMsat,
			htlcs: []
		});
	} else {
		const { type: _t, feeratePerKw, ...member } = cand;
		same('members', seed.members, [member]);
		same('feerate', seed.feerate, feeratePerKw);
		same('htlcs', seed.htlcs, []);
		same('localNonces', seed.localNonces, [localNext]);
		same('peerNonces', seed.peerNonces, [peerNext]);
	}
	return out;
}

/** The writer-verified seed fields of v2.1 item 5, each as a mutant of `input`. */
function mutants(input: Json): [string, Json][] {
	const out: [string, Json][] = [];
	const add = (name: string, edit: (seed: Json) => void): void => {
		const m = copyOf(input);
		edit(m.seed as Json);
		out.push([name, m]);
	};
	if (input.type === 'plain') {
		add('local.tx', (seed) => {
			const l = seed.local as Json;
			l.tx = flipHex(String(l.tx), 20);
		});
		add('local.signed', (seed) => {
			const l = seed.local as Json;
			l.signed = flipHex(String(l.signed), 70);
		});
		add('remote.tx', (seed) => {
			const r = seed.remote as Json;
			r.tx = flipHex(String(r.tx), 20);
		});
		add('funds.local', (seed) => {
			const f = seed.funds as Json;
			f.local = String(BigInt(String(f.local)) + 1000n);
		});
	} else {
		add('feerate', (seed) => {
			seed.feerate = Number(seed.feerate) + 1;
		});
		add('peerNextPoint', (seed) => {
			seed.peerNextPoint = flipHex(String(seed.peerNextPoint));
		});
		add('digest', (seed) => {
			seed.digest = flipHex(String(seed.digest));
		});
		add('members', (seed) => {
			const m = (seed.members as Json[])[0];
			m.fundingTxid = flipHex(String(m.fundingTxid));
		});
	}
	add('nextLocalId', (seed) => {
		seed.nextLocalId = String(BigInt(String(seed.nextLocalId)) + 1n);
	});
	return out;
}

describe('Asset conversion adoption 1 (#2151 Step 5a, sections 1, 2.2, 2.7, 3 and 4.2)', function () {
	this.timeout(180000);
	const s = scratch('conversion-adoption-1-');
	after(() => s.release());

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			for (const first of ['giver', 'taker'] as const)
				it(`A1. the record is written at the second lock (the ${first} first), on the candidate, in the new type, and a later local or peer is refused (2.2)`, async () => {
					const r = await lockRun(s, kind);
					const a = first === 'giver' ? r.G : r.K;
					const b = other(a);
					const atSend: number[] = [];
					r.p.link.taps.push((m) => {
						if (m.from === a && m.type === MessageType.SPLICE_LOCKED)
							atSend.push(recordsOf(r, 0).length + recordsOf(r, 1).length);
					});
					await lockBoth(r, a);
					expect(atSend, 'no record when the first lock leaves').to.deep.equal([
						0
					]);
					const exits = exitsOf(r, a);
					for (const i of [a, b]) {
						const records = recordsOf(r, i);
						expect(records, 'one record at ' + i).to.have.length(1);
						const rec = records[0];
						expect(recordTxid(rec), 'funding').to.equal(r.cand);
						expect(rec.type).to.equal(NEW_TYPE[kind]);
						expect(rec.stateNumber).to.equal(exits.stateNumber);
						expect(rec.parent).to.deep.equal({
							txid: r.parent,
							outputIndex: r.parentIndex
						});
						expect(
							typed(r.p.stores[i]).loadFinalChannelType(r.p.id)?.source
						).to.equal('record');
					}
					if (NEW_TYPE[kind] === 'asset')
						expect(
							(recordsOf(r, a)[0].seed as { digest: string }).digest,
							'the seed digest agrees'
						).to.equal((recordsOf(r, b)[0].seed as { digest: string }).digest);
					// recordFinalConversionLock refuses a local or peer after the record.
					const write = storeMethod<[string, string, unknown, number?], void>(
						r.p.stores[a],
						'recordFinalConversionLock'
					);
					const terms = {
						channelId: r.p.id,
						txid: r.cand,
						outputIndex: r.candIndex,
						finalDigest: r.digest,
						minimumDepth: r.depth
					};
					expect(
						outcome(() =>
							write(
								r.p.id,
								r.digest,
								{ kind: 'local', blockHash: 'ee'.repeat(32), terms },
								r.height
							)
						)
					).to.equal('throws: ' + LOCK_TEXTS.alreadyAdopted);
					expect(
						outcome(() => write(r.p.id, r.digest, { kind: 'peer', terms }))
					).to.equal('throws: ' + LOCK_TEXTS.alreadyAdopted);
				});

			it('A1b (review pin). the lock writer refuses terms of another channel and a local with no block height, and writes nothing (2.2, N5, v2.4 items 6 and 7)', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				const write = storeMethod<[string, string, unknown, number?], void>(
					r.p.stores[i],
					'recordFinalConversionLock'
				);
				const terms = {
					channelId: r.p.id,
					txid: r.cand,
					outputIndex: r.candIndex,
					finalDigest: r.digest,
					minimumDepth: r.depth
				};
				expect(
					outcome(() =>
						write(r.p.id, r.digest, {
							kind: 'peer',
							terms: { ...terms, channelId: 'cd'.repeat(32) }
						})
					),
					'another channel'
				).to.equal('throws: ' + LOCK_BASE_TEXTS.invalidExits);
				expect(
					outcome(() =>
						write(r.p.id, r.digest, {
							kind: 'local',
							blockHash: r.chain.hashAt(r.height),
							terms
						})
					),
					'a local with no height'
				).to.equal('throws: ' + LOCK_BASE_TEXTS.invalidExits);
				expect(eventOf(r.p.stores[i], r.p.id, 'conversion-lock')).to.equal(
					undefined
				);
			});

			it("A2. section 3's pins: conversionTypeInput on both sides is accepted dry, agrees across the sides, and each derived field equals its source; a digest that is not released is refused", async () => {
				const r = await lockRun(s, kind);
				const inputs = [typeInputOf(r, 0), typeInputOf(r, 1)];
				for (const i of [0, 1] as const) {
					expect(mismatches(r, i, inputs[i]), 'pin 3 at ' + i).to.deep.equal(
						[]
					);
					expect(
						outcome(() => checkTypeOf(r, i, inputs[i])),
						'pin 1 (dry) at ' + i
					).to.equal('ok');
				}
				// The same funding output, each side naming its own key local.
				const fundings = inputs.map((x) => x.funding as Json);
				expect(
					[fundings[0].fundingTxHex, fundings[0].fundingOutputIndex],
					'pin 2 funding'
				).to.deep.equal([
					fundings[1].fundingTxHex,
					fundings[1].fundingOutputIndex
				]);
				expect(
					[fundings[0].localFundingPubkey, fundings[0].remoteFundingPubkey],
					'pin 2 funding keys'
				).to.deep.equal([
					fundings[1].remoteFundingPubkey,
					fundings[1].localFundingPubkey
				]);
				expect(inputs[0].stateNumber).to.equal(inputs[1].stateNumber);
				expect(inputs[0].type).to.equal(NEW_TYPE[kind]);
				expect(inputs[1].type).to.equal(NEW_TYPE[kind]);
				if (NEW_TYPE[kind] === 'asset')
					expect((inputs[0].seed as Json).digest, 'pin 2 digest').to.equal(
						(inputs[1].seed as Json).digest
					);
				expect(
					outcome(() =>
						storeMethod<[string, string], unknown>(
							r.p.stores[0],
							'conversionTypeInput'
						)(r.p.id, 'ab'.repeat(32))
					)
				).to.equal('throws: ' + LOCK_TEXTS.needsRecords);
			});

			it("A3. section 3 pin 4 (v2.1 item 5): one mutant per writer-verified seed field is refused dry and by the writer; local.signed with the record's text; a nonce mutant fails pin 3's equality", async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				const input = typeInputOf(r, i);
				for (const [name, mutant] of mutants(input)) {
					expect(
						outcome(() => checkTypeOf(r, i, mutant)),
						name + ' dry'
					).to.match(/^throws: /);
					expect(
						outcome(() =>
							typed(r.p.stores[i]).appendFinalChannelType(
								r.p.id,
								mutant as never,
								r.p.roots[i]
							)
						),
						name + ' written'
					).to.match(/^throws: /);
					if (name === 'local.signed')
						expect(outcome(() => checkTypeOf(r, i, mutant))).to.equal(
							'throws: ' + LOCK_BASE_TEXTS.invalidRecord
						);
				}
				expect(recordsOf(r, i), 'no mutant written').to.deep.equal([]);
				// A nonce mutant: another valid nonce in place of ours.
				const nonce = copyOf(input);
				const seed = nonce.seed as Json;
				const release = releaseOf(r.p.stores[i], r.p.id) as unknown as Json;
				const peerNext = nextNonce(String(release.peerTxComplete));
				if (input.type === 'plain')
					(seed.local as Json).nextNonce = { pub: peerNext, source: 'splice' };
				else seed.localNonces = [peerNext];
				expect(mismatches(r, i, nonce)).to.include(
					input.type === 'plain' ? 'local.nextNonce' : 'localNonces'
				);
			});

			it('A4. a refused append writes no record and is reported once per channel and text; the next observation adopts (2.7)', async () => {
				const r = await lockRun(s, kind);
				const b = r.K;
				const store = typed(r.p.stores[b]) as unknown as {
					appendFinalChannelType: (...a: unknown[]) => unknown;
				};
				const original = store.appendFinalChannelType;
				store.appendFinalChannelType = (): never => {
					throw new Error('planted refusal');
				};
				await lockBoth(r, r.G);
				await lockSide(r, b);
				expect(adopted(r, b), 'refused').to.equal(false);
				expect(reportsOf(r, b, LOCK_TEXTS.adoptionRefused)).to.deep.equal([
					LOCK_TEXTS.adoptionRefused + 'planted refusal'
				]);
				store.appendFinalChannelType = original;
				await lockSide(r, b);
				expect(adopted(r, b), 'the next observation adopts').to.equal(true);
				expect(adopted(r, r.G)).to.equal(true);
			});

			it('A4. a throw past the device slot counts as written after the re-read: no report, and the derived steps run (2.2, N6)', async () => {
				const r = await lockRun(s, kind);
				const b = r.K;
				const store = r.p.stores[b] as unknown as {
					appendFinalChannelType: (...a: unknown[]) => unknown;
				};
				const original = store.appendFinalChannelType;
				store.appendFinalChannelType = function (
					this: unknown,
					...a: unknown[]
				): never {
					original.apply(this, a);
					store.appendFinalChannelType = original;
					throw new Error('a throw past the slot');
				};
				await lockBoth(r, r.G);
				expect(adopted(r, b)).to.equal(true);
				expect(reportsOf(r, b, LOCK_TEXTS.adoptionRefused)).to.deep.equal([]);
				expect(attemptState(r, b).count % 2, 'attempt record closed').to.equal(
					0
				);
				expect(confirmedRows(r, b)).to.have.length(1);
			});

			it('A4. the dry run (v2.1 item 4): a refused checkFinalChannelType writes no local, sends nothing and is reported once', async () => {
				const r = await lockRun(s, kind);
				const a = r.G;
				(
					r.p.stores[a] as unknown as { checkFinalChannelType: unknown }
				).checkFinalChannelType = (): never => {
					throw new Error('planted dry refusal');
				};
				const mark = r.p.link.sent.length;
				await lockSide(r, a);
				await lockSide(r, a);
				expect(
					r.p.link.sent
						.slice(mark)
						.filter((m) => m.from === a && m.type === MessageType.SPLICE_LOCKED)
				).to.deep.equal([]);
				expect(
					eventOf(r.p.stores[a], r.p.id, 'conversion-lock'),
					'no local'
				).to.equal(undefined);
				expect(reportsOf(r, a, LOCK_TEXTS.adoptionRefused)).to.deep.equal([
					LOCK_TEXTS.adoptionRefused + 'planted dry refusal'
				]);
			});

			it('A5. the attempt record is closed at adoption with "Asset conversion adopted" and the released attempt, and no host is told; the writer refuses before adoption (4.2)', async () => {
				const r = await lockRun(s, kind);
				const attempts = [openAttempt(r, 0), openAttempt(r, 1)];
				for (const i of [0, 1] as const) {
					const head = journalOf(r.p.stores[i]).read<unknown>(
						'conversion-attempt',
						r.p.id
					) as unknown as { sequence: number };
					expect(
						outcome(() =>
							storeMethod<[string, number], void>(
								r.p.stores[i],
								'closeAdoptedConversionAttempt'
							)(r.p.id, head.sequence)
						),
						'before adoption at ' + i
					).to.equal('throws: ' + LOCK_TEXTS.notAdoptedAttempt);
				}
				const told = [0, 1].map(
					(i) => callsOf(r, i as 0 | 1, 'abandonConversion').length
				);
				await lockBoth(r, r.K);
				for (const i of [0, 1] as const) {
					const a = attemptState(r, i);
					expect(a.count % 2, 'closed at ' + i).to.equal(0);
					expect(a.last, 'the close at ' + i).to.deep.include({
						kind: 'conversion-withdrawn',
						reason: LOCK_TEXTS.adoptedReason,
						attempt: attempts[i]
					});
					expect(
						callsOf(r, i, 'abandonConversion').length,
						'no host told at ' + i
					).to.equal(told[i]);
				}
			});

			it("A6. the release saves the peer's candidate commitment_signed and the attempt id, and the writer's checks refuse each malformed field (section 1)", async () => {
				const r = await lockRun(s, kind);
				for (const i of [0, 1] as const) {
					const { peerCommit, attempt } = releaseFields(r, i);
					const sent = r.p.link.sent.filter((m) => {
						if (m.from !== other(i) || m.type !== MessageType.COMMITMENT_SIGNED)
							return false;
						const txid = decodeCommitmentSignedMessage(m.payload).fundingTxid;
						return (
							!!txid && Buffer.from(txid).reverse().toString('hex') === r.cand
						);
					});
					expect(
						sent,
						'the peer sent one candidate commitment_signed'
					).to.have.length(1);
					expect(peerCommit, 'peerCommit at ' + i).to.equal(
						sent[0].payload.toString('hex')
					);
					expect(attempt, 'attempt at ' + i).to.equal(openAttempt(r, i));
				}
				// The pure checks, on side G's stored release.
				const store = r.p.stores[r.G] as unknown as {
					conversionForWrite(id: string, digest: string): Json;
				};
				const {
					released: _r,
					dropped: _d,
					reserved,
					...rest
				} = store.conversionForWrite(r.p.id, r.digest);
				const funding = releaseOf(r.p.stores[r.G], r.p.id) as unknown as Json;
				const check = (f: Json): string =>
					outcome(() =>
						verifyConversionRelease(
							r.p.id,
							rest as never,
							reserved as never,
							f as never
						)
					);
				expect(check(funding), 'the stored release').to.equal('ok');
				const elsewhere = plantedPeerCommit(
					r.p.id,
					Transaction.fromHex(
						String(funding.terms && (funding.terms as Json).parent)
					)
				);
				const cases: [string, Json][] = [
					['no peerCommit', { ...funding, peerCommit: undefined }],
					['a malformed peerCommit', { ...funding, peerCommit: 'zz' }],
					[
						'a peerCommit naming another funding',
						{ ...funding, peerCommit: elsewhere }
					],
					['no attempt', { ...funding, attempt: undefined }],
					['a malformed attempt', { ...funding, attempt: 'ab' }]
				];
				for (const [what, f] of cases)
					expect(check(JSON.parse(JSON.stringify(f)) as Json), what).to.equal(
						'throws: ' + LOCK_BASE_TEXTS.invalidExits
					);
			});

			it("A6. the release writer refuses an attempt that is not the open attempt record's, and nothing is released (section 1)", async () => {
				const p = await fundingPair(s, kind);
				const G = giverSide(p);
				const store = p.stores[G] as unknown as {
					releaseFinalConversionExits: (id: string, d: string, f: Json) => void;
				};
				const original = store.releaseFinalConversionExits.bind(p.stores[G]);
				const thrown: string[] = [];
				store.releaseFinalConversionExits = (id, d, f): void => {
					const attempt =
						typeof f.attempt === 'string'
							? flipHex(f.attempt)
							: 'cd'.repeat(32);
					try {
						original(id, d, { ...f, attempt });
					} catch (e) {
						thrown.push((e as Error).message);
						throw e;
					}
				};
				await startFunding(p, 0);
				expect(thrown).to.deep.equal([LOCK_BASE_TEXTS.invalidExits]);
				expect(kindsOf(p, G)).to.not.include('conversion-released');
			});

			it('A7. the readers that count rows or read kinds keep their answers with the new kinds: finalBranchRows counts the new rows, the claim fast path sees them, and refuseRecordedRepair still refuses (2.2, N3)', async () => {
				const r = await lockRun(s, kind);
				const i = r.G;
				const store = r.p.stores[i];
				const rows = (): number =>
					finalBranchReaders(store)!.finalBranchRows(r.p.id);
				const refusal = (): string => {
					const keyed = store as unknown as {
						db: unknown;
						encryptionKey?: Buffer;
						walletIdentity?: string;
					};
					return outcome(() =>
						(
							SqliteStorage as unknown as {
								refuseRecordedRepair(...a: unknown[]): void;
							}
						).refuseRecordedRepair(
							keyed.db,
							deviceAuthority(store),
							r.p.id,
							keyed.encryptionKey,
							keyed.walletIdentity
						)
					);
				};
				const base = [rows(), conversionRowCount(store, r.p.id)];
				expect(refusal(), 'released').to.equal('throws: ' + PENDING_RESTORE);
				// The peer's lock: a conversion-lock row, no record yet.
				expect(await lockSide(r, r.K)).to.equal('ok');
				expect(
					eventOf(store, r.p.id, 'conversion-lock'),
					'a lock row'
				).to.not.equal(undefined);
				expect(rows() - base[0], 'counted').to.equal(
					conversionRowCount(store, r.p.id) - base[1]
				);
				expect(hasFinalBranchRows(store, r.p.id)).to.equal(true);
				expect(refusal(), 'with a lock row').to.equal(
					'throws: ' + PENDING_RESTORE
				);
				// Adopted and confirmed.
				expect(await lockSide(r, i)).to.equal('ok');
				expect(confirmedRows(r, i)).to.have.length(1);
				expect(refusal(), 'with the record').to.equal(
					'throws: ' + RECORDED_RESTORE
				);
				expect(hasFinalBranchRows(store, r.p.id)).to.equal(true);
			});
		});
	}
});
