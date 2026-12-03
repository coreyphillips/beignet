/**
 * #2151 Step 6c1, contract section 13 M1 and W1 to W5: host member 15's
 * gate (section 1) and the `conversion-cancelled` row (section 2 as
 * amended by v1.1 items 8 and 15). The parser cases run on lists built
 * from each side's own scope, as 6b's B5a does; each case runs on both
 * pairs: the plain parent (a conversion to an asset) and the asset parent
 * (to bitcoin).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import * as bitcoin from 'bitcoinjs-lib';
import { Feature } from '../../src/lightning/features/flags';
import { checkedFinalConversions } from '../../src/lightning/storage/final-conversion-exits';
import {
	completeRecoveryHost,
	CONVERSION_HOST_MEMBERS,
	finalTestNode,
	type IFinalTestNode
} from './helpers/asset-conversion-node';
import { scratch } from './helpers/channel-type-pairs';
import { completeAssetConversionHost } from './helpers/conversion-modules';
import {
	PAIR_HEIGHT,
	stubCancelTransaction,
	type IConversionCancelSigned,
	type IStubCancelInput
} from './helpers/conversion-managers';
import { plant, walletOutpointsOf } from './helpers/conversion-funding';
import { conversionEvents } from './helpers/conversion-signing';
import {
	adoptBoth,
	DIRECTION,
	lockRunOf,
	PAIRS
} from './helpers/conversion-lock';
import { digestOf, revertSide } from './helpers/conversion-revert';
import type { IExitPair } from './helpers/conversion-two-exits';
import {
	CONFLICT_HEIGHT,
	factsOf,
	twoCoins,
	writeLocalLockRow
} from './helpers/conversion-conflict';
import {
	CANCEL_BASE_TEXTS,
	cancelFor,
	cancelPair,
	cancelPortOf,
	cancelRows,
	cancelled,
	coinInput,
	contextInputs,
	hostAnswers,
	hostCoin,
	readCancel,
	recordedCancel,
	writeCancel
} from './helpers/conversion-cancel';

type Row = Record<string, unknown>;
const INVALID = 'throws: ' + CANCEL_BASE_TEXTS.invalidExits;
const BLOCK = 'ab'.repeat(32);
/** The fee the built rows carry (v1.3 item 4): any canonical decimal reads. */
const FEE = '1911';

/** The strict reader over `events`: 'ok' or 'throws: <message>'. */
function reads(events: readonly unknown[]): string {
	try {
		checkedFinalConversions(events);
		return 'ok';
	} catch (e) {
		return 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
}

/** The candidate's input `n` of side i's release as a cancel input. */
function candidateInput(x: IExitPair, i: 0 | 1, n: number): IStubCancelInput {
	const f = factsOf(x, i);
	return {
		txid: Buffer.from(f.unsigned.ins[n].hash).reverse().toString('hex'),
		vout: f.unsigned.ins[n].index,
		script: Buffer.from(f.scripts[n], 'hex'),
		value: BigInt(f.values[n])
	};
}

/** A signed cancel of side i over `inputs` (its reserved inputs by default). */
function cancelTx(
	x: IExitPair,
	i: 0 | 1,
	inputs: IStubCancelInput[] = factsOf(x, i).localInputs.map(
		(n): IStubCancelInput => candidateInput(x, i, n)
	),
	salt = 0
): bitcoin.Transaction {
	return stubCancelTransaction(inputs, {
		candidateFeeSats: 1800n,
		feeratePerKw: 1000,
		fee: (t): bigint => BigInt(1800 + t.virtualSize() + salt)
	}).transaction;
}

/** Side i's rows through its release, and the rows the cases add after it. */
interface ISideRows {
	base: Row[];
	funded?: Row;
	cancel(fields?: Row): Row;
	reverted: Row;
	revertTold: Row;
	conflict: Row;
	unanswered: Row;
	local: Row;
	peer: Row;
	reconcile: Row;
	confirmed: Row;
}

function sideRows(x: IExitPair, i: 0 | 1, tx: bitcoin.Transaction): ISideRows {
	const all = conversionEvents(x.p.stores[i], x.p.id).map(
		(e): Row => ({ ...(e as unknown as Row) })
	);
	const released = all.findIndex(
		(e): boolean => e.kind === 'conversion-released'
	);
	expect(released, 'side ' + i + ' has its release').to.be.at.least(0);
	const digest = digestOf(x, i);
	const minimumDepth = (
		all.find((e): boolean => e.kind === 'conversion-exits') as {
			candidate: { minimumDepth: number };
		}
	).candidate.minimumDepth;
	const terms = {
		channelId: x.p.id,
		txid: x.cand,
		outputIndex: x.candIndex,
		finalDigest: digest,
		minimumDepth
	};
	const index = factsOf(x, i).localInputs[0] ?? factsOf(x, i).peerInputs[0];
	const conflict = {
		digest,
		conflictTxid: tx.getId(),
		inputIndex: index,
		height: CONFLICT_HEIGHT
	};
	return {
		base: all.slice(0, released + 1),
		funded: all.find((e): boolean => e.kind === 'conversion-funded'),
		cancel: (fields: Row = {}): Row => ({
			kind: 'conversion-cancelled',
			digest,
			transaction: tx.toHex(),
			cause: 'operator',
			fee: FEE,
			...fields
		}),
		reverted: { kind: 'conversion-reverted', ...conflict },
		revertTold: { kind: 'conversion-revert-told', digest },
		conflict: { kind: 'conversion-conflict', ...conflict },
		unanswered: { kind: 'conversion-unanswered', digest },
		local: {
			kind: 'conversion-lock',
			digest,
			event: { kind: 'local', blockHash: BLOCK, terms },
			blockHeight: PAIR_HEIGHT + 1
		},
		peer: { kind: 'conversion-lock', digest, event: { kind: 'peer', terms } },
		reconcile: {
			kind: 'conversion-lock',
			digest,
			event: { kind: 'reconcile', terms }
		},
		confirmed: {
			kind: 'conversion-confirmed',
			digest,
			txid: x.cand,
			blockHash: BLOCK
		}
	};
}

describe('Asset conversion cancel 1 (#2151 Step 6c1, M1 and W: member 15 and the row)', function () {
	this.timeout(150000);
	const s = scratch('conversion-cancel-1-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	describe('M1. the gate (section 1)', () => {
		const nodes: IFinalTestNode[] = [];
		after(() => {
			for (const n of nodes) n.close();
		});
		const complete = (host: unknown): boolean =>
			completeAssetConversionHost()(host);

		it('M1. a host without signConversionCancel, or with one that is not a function, is not complete, and a generation 6 node over it sets neither bit 463 nor 462; with it, 463 (section 1)', () => {
			expect(CONVERSION_HOST_MEMBERS, 'the stubs carry member 15').to.include(
				'signConversionCancel'
			);
			const host = completeRecoveryHost() as unknown as Record<string, unknown>;
			expect(complete(host), 'complete with member 15').to.equal(true);
			expect(
				complete({ ...host, signConversionCancel: {} }),
				'not a function'
			).to.equal(false);
			delete host.signConversionCancel;
			expect(complete(host), 'without member 15').to.equal(false);
			const bits = (h?: ReturnType<typeof completeRecoveryHost>): boolean[] => {
				const n = finalTestNode(6, h ? { host: h } : {});
				nodes.push(n);
				const local = n.node.getLocalFeatures();
				return [
					local.hasBit(Feature.OPTION_ASSET_CONVERSION),
					local.hasBit(Feature.OPTION_ASSET_CONVERSION + 1)
				];
			};
			expect(bits(), 'with member 15').to.deep.equal([false, true]);
			expect(
				bits(completeRecoveryHost([], 'signConversionCancel')),
				'without member 15'
			).to.deep.equal([false, false]);
		});
	});

	for (const kind of PAIRS)
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it("W1. the parser takes one conversion-cancelled after the release with exactly its keys, a cause of operator or timeout, a canonical decimal fee and a transaction that decodes, and the state's cancelled; never before the release, twice, or with another key, cause or fee (section 2, v1.1 item 15, v1.3 item 4)", async () => {
				const x = await cancelPair(s, kind);
				const tx = cancelTx(x, x.G);
				const r = sideRows(x, x.G, tx);
				expect(reads([...r.base, r.cancel()]), 'the row').to.equal('ok');
				expect(
					reads([...r.base, r.cancel({ cause: 'timeout' })]),
					'cause timeout'
				).to.equal('ok');
				const state = checkedFinalConversions([...r.base, r.cancel()]).find(
					(c): boolean => c.digest === digestOf(x, x.G)
				) as unknown as { cancelled?: unknown };
				expect(state.cancelled, "the state's cancelled").to.deep.equal({
					transaction: tx.toHex(),
					cause: 'operator',
					fee: FEE
				});
				expect(
					reads([...r.base, r.cancel({ fee: '0' })]),
					'a fee of 0'
				).to.equal('ok');
				const other = cancelTx(x, x.G, undefined, 1);
				const bad: [string, Row[]][] = [
					[
						'before the release',
						[
							...r.base.filter(
								(e): boolean => e.kind !== 'conversion-released'
							),
							r.cancel()
						]
					],
					['an identical second', [...r.base, r.cancel(), r.cancel()]],
					[
						'a different second',
						[...r.base, r.cancel(), r.cancel({ transaction: other.toHex() })]
					],
					['an extra key', [...r.base, { ...r.cancel(), extra: 1 }]],
					[
						'no cause',
						[...r.base, (({ cause: _c, ...rest }): Row => rest)(r.cancel())]
					],
					[
						'no transaction',
						[
							...r.base,
							(({ transaction: _t, ...rest }): Row => rest)(r.cancel())
						]
					],
					['another cause', [...r.base, r.cancel({ cause: 'peer' })]],
					[
						'no fee',
						[...r.base, (({ fee: _f, ...rest }): Row => rest)(r.cancel())]
					],
					[
						'a fee with a leading zero',
						[...r.base, r.cancel({ fee: '01911' })]
					],
					['a negative fee', [...r.base, r.cancel({ fee: '-1911' })]],
					['a fee as a number', [...r.base, r.cancel({ fee: 1911 })]],
					[
						'a transaction that does not decode',
						[...r.base, r.cancel({ transaction: 'ab'.repeat(20) })]
					],
					[
						'an unknown digest',
						[...r.base, r.cancel({ digest: 'cd'.repeat(32) })]
					]
				];
				for (const [what, rows] of bad)
					expect(reads(rows), what).to.equal(INVALID);
				// The writer and the reader.
				expect(readCancel(x, x.G), 'no row yet').to.equal(undefined);
				const row = {
					transaction: tx.toHex(),
					cause: 'operator' as const,
					fee: FEE
				};
				expect(writeCancel(x, x.G, row), 'the row').to.equal('ok: true');
				expect(
					writeCancel(x, x.G, row),
					'an identical repeat is skipped'
				).to.equal('ok: false');
				expect(
					writeCancel(x, x.G, { ...row, transaction: other.toHex() }),
					'a different second'
				).to.equal(INVALID);
				expect(
					writeCancel(x, x.G, { ...row, cause: 'timeout' }),
					'another cause'
				).to.equal(INVALID);
				expect(
					writeCancel(x, x.G, { ...row, fee: '1912' }),
					'another fee'
				).to.equal(INVALID);
				expect(cancelRows(x, x.G), 'one row').to.have.length(1);
				expect(readCancel(x, x.G), 'the reader').to.deep.equal(row);
				// The reader is tolerant: a scope that does not read gives none.
				plant(x.p.stores[x.G], x.p.id, {
					kind: 'conversion-other',
					digest: digestOf(x, x.G)
				});
				expect(readCancel(x, x.G), 'unreadable: none').to.equal(undefined);
			});

			it('W2. every row that may follow the release may follow the cancel: its verdict, funded, unanswered, the lock rows, the confirmation, a reconcile, and the revert with its told (section 2, v1.1 item 15)', async () => {
				const x = await cancelPair(s, kind);
				const r = sideRows(x, x.G, cancelTx(x, x.G));
				const good: [string, Row[]][] = [
					['the verdict', [...r.base, r.cancel(), r.conflict]],
					['unanswered', [...r.base, r.cancel(), r.unanswered]],
					['peer', [...r.base, r.cancel(), r.peer]],
					['local', [...r.base, r.cancel(), r.local]],
					[
						'the confirmation',
						[...r.base, r.cancel(), r.local, r.peer, r.confirmed]
					],
					[
						'a reconcile',
						[...r.base, r.cancel(), r.local, r.peer, r.confirmed, r.reconcile]
					],
					['the revert', [...r.base, r.cancel(), r.reverted]],
					['the revert told', [...r.base, r.cancel(), r.reverted, r.revertTold]]
				];
				expect(r.funded, 'fixture: the giver is funded').to.not.equal(
					undefined
				);
				good.push(['funded', [...r.base, r.cancel(), r.funded!]]);
				for (const [what, rows] of good)
					expect(reads(rows), what).to.equal('ok');
				for (const [what, rows] of good)
					expect(
						reads(
							rows.filter((e): boolean => e.kind !== 'conversion-cancelled')
						),
						'fixture: ' + what + ' reads without the cancel'
					).to.equal('ok');
			});

			it('W3. the cancel after a revert, a confirmation, our local or a reconcile, also a lone reconcile, is refused, by the parser and by the writer (section 2)', async () => {
				const x = await cancelPair(s, kind);
				const tx = cancelTx(x, x.G);
				const r = sideRows(x, x.G, tx);
				const bad: [string, Row[]][] = [
					['after the revert', [...r.base, r.reverted, r.cancel()]],
					[
						'after the confirmation',
						[...r.base, r.local, r.peer, r.confirmed, r.cancel()]
					],
					['after our local', [...r.base, r.local, r.cancel()]],
					[
						'after a reconcile',
						[...r.base, r.local, r.peer, r.confirmed, r.reconcile, r.cancel()]
					]
				];
				// The 6c1 code worker's pin of w-after-reconcile: a reconcile with no
				// `local` before it (W3's other reconcile carries one, which
				// refuses first).
				expect(
					reads([...r.base, r.reconcile]),
					'fixture: a lone reconcile reads'
				).to.equal('ok');
				bad.push([
					'after a lone reconcile',
					[...r.base, r.reconcile, r.cancel()]
				]);
				for (const [what, rows] of bad)
					expect(reads(rows), what).to.equal(INVALID);
				const row = {
					transaction: tx.toHex(),
					cause: 'operator' as const,
					fee: FEE
				};
				const y = await cancelPair(s, kind);
				writeLocalLockRow(y, y.G);
				expect(
					writeCancel(y, y.G, {
						transaction: cancelTx(y, y.G).toHex(),
						cause: 'operator',
						fee: FEE
					}),
					'the writer after our local'
				).to.equal(INVALID);
				expect(
					await revertSide(x, x.G, {
						txid: tx.getId(),
						inputIndex: factsOf(x, x.G).localInputs[0],
						height: CONFLICT_HEIGHT
					}),
					'the giver reverts'
				).to.equal('ok');
				expect(
					writeCancel(x, x.G, row),
					'the writer after the revert'
				).to.equal('throws: ' + CANCEL_BASE_TEXTS.exitsReverted);
				expect(cancelRows(x, x.G), 'nothing written').to.deep.equal([]);
			});

			it('W4. a cancel that spends the shared input, a peer input or none of the reserved outpoints is refused, by the parser and by the writer (section 2)', async () => {
				const x = await cancelPair(s, kind, {}, { prepare: twoCoins });
				const f = factsOf(x, x.G);
				const mine = f.localInputs.map(
					(n): IStubCancelInput => candidateInput(x, x.G, n)
				);
				const coin = hostCoin('w4 ' + kind, 50_000n);
				const cases: [string, bitcoin.Transaction][] = [
					[
						'the shared input',
						cancelTx(x, x.G, [...mine, candidateInput(x, x.G, f.sharedIndex)])
					],
					[
						'a peer input',
						cancelTx(x, x.G, [...mine, candidateInput(x, x.G, f.peerInputs[0])])
					],
					['no reserved outpoint', cancelTx(x, x.G, [coinInput(coin)])]
				];
				for (const [what, tx] of cases) {
					const r = sideRows(x, x.G, tx);
					expect(reads([...r.base, r.cancel()]), what).to.equal(INVALID);
					expect(
						writeCancel(x, x.G, {
							transaction: tx.toHex(),
							cause: 'operator',
							fee: FEE
						}),
						'the writer: ' + what
					).to.equal(INVALID);
				}
				const good = cancelTx(x, x.G, [...mine, coinInput(coin)]);
				expect(
					writeCancel(x, x.G, {
						transaction: good.toHex(),
						cause: 'operator',
						fee: FEE
					}),
					'positive control: our coin and an added one'
				).to.equal('ok: true');
			});

			it("W5. a recorded cancel's added input is held by loadFinalSpliceWalletOutpoints until the revert, and after an adoption it is not (v1.1 item 8)", async () => {
				const held = async (adopt: boolean): Promise<boolean[]> => {
					const x = await cancelPair(s, kind);
					const port = cancelPortOf(x, x.G);
					const coin = hostCoin('w5 ' + kind + ' ' + adopt, 50_000n);
					port.offer(coin);
					hostAnswers(
						x,
						x.G,
						(ctx): IConversionCancelSigned =>
							cancelFor(ctx, [...contextInputs(ctx), coinInput(coin)])
					);
					const run = adopt ? await lockRunOf(x.p) : undefined;
					await cancelled(x, x.G);
					const outpoint = coin.getId() + ':0';
					const before = walletOutpointsOf(x.p.stores[x.G]).has(outpoint);
					if (run) await adoptBoth(run);
					else
						expect(
							await revertSide(x, x.G, {
								txid: recordedCancel(x, x.G).getId(),
								inputIndex: factsOf(x, x.G).localInputs[0],
								height: CONFLICT_HEIGHT
							}),
							'the giver reverts'
						).to.equal('ok');
					return [before, walletOutpointsOf(x.p.stores[x.G]).has(outpoint)];
				};
				expect(
					await held(false),
					'held, then released at the revert'
				).to.deep.equal([true, false]);
				expect(
					await held(true),
					'held, then released at the adoption'
				).to.deep.equal([true, false]);
			});
		});
});
