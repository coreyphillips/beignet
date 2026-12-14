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
 * Part 1 of 4: the flow, the order, the views, the nonces and the
 * records (A1 to A11).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import {
	buildAssetSpliceCommitment,
	buildFinalCommitmentView
} from '../../src/lightning/channel/final-opening-commitment';
import { finalSpliceSharedNonce } from '../../src/lightning/channel/final-splice-funding';
import { ASSET_SPLICE_RECOVERY_TYPE_HEX } from '../../src/lightning/features/asset-opening';
import { deriveChannelKeys } from '../../src/lightning/keys/wallet-keys';
import { decodeCommitmentSignedMessage } from '../../src/lightning/message/channel-commitment';
import { decodeTxCompleteMessage } from '../../src/lightning/message/interactive-tx';
import { taprootKeySpendSighash } from '../../src/lightning/script/funding-taproot';
import {
	branchCommitmentType,
	verifyPlainBranchWitness,
	type IFinalExitBranch
} from '../../src/lightning/storage/final-conversion-exits';
import {
	spliceCommitmentNonceContext,
	updateVerificationNonce
} from '../../src/lightning/storage/final-update-signing';
import { deviceAuthority } from './helpers/channel-type-record';
import { attemptRowCount } from './helpers/conversion-attempts';
import {
	abandoned,
	abortText,
	agreeOnTerms,
	expectFenceHostOrder,
	FENCE,
	PLAIN_TARGET_TYPE_HEX,
	startConversion,
	storeTerms,
	stubSellerCoin,
	track,
	type IConversionPair,
	type IWireMessage
} from './helpers/conversion-managers';
import type { IConversionExitReceipt } from './helpers/conversion-modules';
import {
	candidateHash,
	capture,
	checkpointDigestOf,
	CONSTRUCTION_NAMES,
	conversionRowCount,
	expectEnded,
	finalDigestOf,
	frameDigests,
	isConstruction,
	marks
} from './helpers/conversion-signing';
import {
	candidateFacts,
	exitPairs,
	findSent,
	hex,
	LABEL,
	lastRecord,
	REF,
	run,
	sentNames
} from './helpers/conversion-exits-suite';

describe('Asset conversion signs both exits up to the 4b fence (#2151 step 4b, section 13, the exits file)', function () {
	this.timeout(240000);
	const { shared } = exitPairs();

	describe('The flow (A1 to A3)', () => {
		for (const I of [0, 1] as const)
			it(`A1. reaches the fence plain to asset with side ${I} initiating, through every host call in order`, async () => {
				const p = await shared('plain');
				const start = await run(p, I);
				expect(start.error, 'start').to.equal(undefined);
				expectFenceHostOrder(p.hostLog.slice(0), I);
				expect(abandoned(p, 0), 'side 0').to.deep.equal([FENCE]);
				expect(abandoned(p, 1), 'side 1').to.deep.equal([FENCE]);
			});

		for (const [key, I] of [
			['asset1', 0],
			['asset1', 1],
			['asset0', 0]
		] as const)
			it(`A2. reaches the fence ${LABEL[key]} with side ${I} initiating, through every host call in order`, async () => {
				const p = await shared(key);
				const start = await run(p, I);
				expect(start.error, 'start').to.equal(undefined);
				expectFenceHostOrder(p.hostLog.slice(0), I);
				expect(abandoned(p, 0), 'side 0').to.deep.equal([FENCE]);
				expect(abandoned(p, 1), 'side 1').to.deep.equal([FENCE]);
			});

		for (const [key, I] of [
			['plain', 0],
			['asset1', 1]
		] as const)
			it(`A3. sends each side's objects in section 1's order and nothing that signs the funding (${LABEL[key]}, side ${I} initiating)`, async () => {
				const p = await shared(key);
				const A = (1 - I) as 0 | 1;
				const c = capture(p);
				const mark = p.link.sent.length;
				await run(p, I);
				const skeleton = [
					'asset_splice:4',
					'asset_splice_consent',
					'asset_splice:1',
					'asset_splice:5',
					'asset_splice:6',
					'asset_splice:3',
					'COMMITMENT_SIGNED',
					'TX_ABORT'
				];
				for (const side of [I, A]) {
					const names = sentNames(p, side, mark);
					const tail = names.slice(names.indexOf('asset_splice:4'));
					const collapsed = tail.filter(
						(n, k) => !(k > 0 && n === tail[k - 1] && n.startsWith('asset_'))
					);
					expect(
						collapsed.filter(
							(n) => !(CONSTRUCTION_NAMES as readonly string[]).includes(n)
						),
						'side ' + side + ' after its layout_ack'
					).to.deep.equal(skeleton);
					const first = collapsed.findIndex((n) =>
						(CONSTRUCTION_NAMES as readonly string[]).includes(n)
					);
					expect(first, 'construction after final_ack').to.be.greaterThan(
						collapsed.indexOf('asset_splice:5')
					);
					expect(
						collapsed.lastIndexOf('TX_COMPLETE'),
						'tx_complete before the checkpoint'
					).to.be.lessThan(collapsed.indexOf('asset_splice:6'));
					for (const bad of [
						'TX_SIGNATURES',
						'SPLICE_LOCKED',
						'ERROR',
						'WARNING'
					])
						expect(names, 'side ' + side).to.not.include(bad);
					const signed = decodeCommitmentSignedMessage(
						findSent(p, side, 'COMMITMENT_SIGNED', mark)!.payload
					);
					expect(
						hex(signed.fundingTxid!),
						'commitment_signed names the candidate'
					).to.equal(hex(candidateHash(c.fundings[side]!)));
				}
				const turns = p.link.sent.slice(mark).filter(isConstruction);
				expect(
					turns.map((m) => m.from),
					'turns alternate from the initiator'
				).to.deep.equal(turns.map((_m, k) => (k % 2 === 0 ? I : A)));
				expect(
					turns.slice(-2).map((m) => m.name),
					'the last two are tx_complete'
				).to.deep.equal(['TX_COMPLETE', 'TX_COMPLETE']);
				const fence = findSent(p, I, 'TX_ABORT', mark)!;
				expect(abortText(fence)).to.equal(FENCE);
				expect(findSent(p, A, 'TX_ABORT', mark)!.payload).to.deep.equal(
					fence.payload
				);
				expect(p.errors).to.deep.equal([[], []]);
			});
	});

	describe('Ours first, checked first (A4)', () => {
		const I = 0 as const;
		const A = 1 as const;
		const rows: {
			row: string;
			ours: 0 | 1;
			hold: (m: IWireMessage) => boolean;
			/** What the side has sent of the step's own objects (ours first). */
			before?: string;
			done: (p: IConversionPair, mark: number) => boolean;
		}[] = [
			{
				row: '1, consent after both layout_acks',
				ours: A,
				// The held object's sender's later consent is held too, as an
				// ordered connection would deliver it after the layout_ack.
				hold: (m) =>
					m.from === I &&
					(m.name === 'asset_splice:4' || m.name === 'asset_splice_consent'),
				done: (p, mark) =>
					sentNames(p, A, mark).includes('asset_splice_consent')
			},
			{
				row: '2, authorization after both consents',
				ours: A,
				hold: (m) => m.from === I && m.name === 'asset_splice_consent',
				before: 'asset_splice_consent',
				done: (p, mark) => sentNames(p, A, mark).includes('asset_splice:1')
			},
			{
				row: '3, final_ack after both authorizations',
				ours: A,
				hold: (m) => m.from === I && m.name === 'asset_splice:1',
				before: 'asset_splice:1',
				done: (p, mark) => sentNames(p, A, mark).includes('asset_splice:5')
			},
			{
				row: "4, the first construction turn after the peer's final_ack",
				ours: I,
				hold: (m) => m.from === A && m.name === 'asset_splice:5',
				before: 'asset_splice:5',
				done: (p, mark) =>
					p.link.sent.slice(mark).some((m) => m.from === I && isConstruction(m))
			},
			{
				row: "5, the checkpoint after the peer's tx_complete",
				ours: I,
				hold: (m) => m.from === A && m.name === 'TX_COMPLETE',
				done: (p, mark) => sentNames(p, I, mark).includes('asset_splice:6')
			},
			{
				row: "6, the exit share after the peer's checkpoint",
				ours: A,
				hold: (m) => m.from === I && m.name === 'asset_splice:6',
				before: 'asset_splice:6',
				done: (p, mark) => sentNames(p, A, mark).includes('asset_splice:3')
			},
			{
				row: '7, commitment_signed after both exit shares and the verify',
				ours: A,
				// I's commitment_signed is held too: it follows I's exit share
				// on an ordered connection.
				hold: (m) =>
					m.from === I &&
					(m.name === 'asset_splice:3' || m.name === 'COMMITMENT_SIGNED'),
				before: 'asset_splice:3',
				done: (p, mark) => sentNames(p, A, mark).includes('COMMITMENT_SIGNED')
			},
			{
				row: "8, the retain after the peer's commitment_signed",
				ours: A,
				// I's fence is held too: it follows I's commitment_signed on an
				// ordered connection.
				hold: (m) =>
					m.from === I &&
					(m.name === 'COMMITMENT_SIGNED' || m.name === 'TX_ABORT'),
				before: 'COMMITMENT_SIGNED',
				done: (p) => p.hosts[A].calls('retainConversionExits').length === 1
			}
		];
		for (const r of rows)
			it(`A4. row ${r.row}: waits for the peer's material and sends its own object first`, async () => {
				const p = await shared('plain');
				const mark = p.link.sent.length;
				p.link.hold(r.hold);
				const start = track(
					startConversion(p.managers[I], p.channelId, { reference: REF })
				);
				agreeOnTerms(p);
				await p.settle();
				expect(p.link.held.length, 'the peer material waits').to.be.greaterThan(
					0
				);
				if (r.before)
					expect(
						sentNames(p, r.ours, mark),
						'ours first: its own object of the step left'
					).to.include(r.before);
				expect(r.done(p, mark), 'not before the peer material').to.equal(false);
				p.link.clearRules();
				p.link.release();
				await p.settle();
				await start.done;
				expect(r.done(p, mark), 'after the peer material').to.equal(true);
				expect(abandoned(p, 0)).to.deep.equal([FENCE]);
				expect(abandoned(p, 1)).to.deep.equal([FENCE]);
			});
	});

	describe('The candidate views (A5, A6)', () => {
		it('A5. passes signConversionExits the candidate views to an asset that the asset builder gives at N, by role and feerate', async () => {
			const p = await shared('plain');
			const I = 0 as const;
			const c = capture(p);
			const mark = p.link.sent.length;
			await run(p, I);
			for (const i of [0, 1] as const) {
				const views = c.views[i];
				expect(views, 'side ' + i + ' signed').to.not.equal(undefined);
				const f = candidateFacts(p, i, I, mark, c.fundings[i]!.transaction);
				const root = c.fundings[i]!.fundingRoot!;
				const funding = f.funding(root);
				expect(views!.candidate.type).to.equal('asset');
				expect(views!.candidate.funding).to.deep.equal(funding);
				for (const holder of ['local', 'remote'] as const) {
					const expected = buildAssetSpliceCommitment(
						f.record.candidate as never,
						f.candidateTerms as never,
						holder,
						f.points[holder],
						f.N,
						f.balances,
						[],
						funding,
						f.openingRoot ?? Buffer.alloc(0),
						{ fundingRoot: root },
						branchCommitmentType(ASSET_SPLICE_RECOVERY_TYPE_HEX, f.openingRoot)
					);
					const got = views!.candidate[holder];
					expect(got.tx.toHex(), 'side ' + i + ' ' + holder).to.equal(
						expected.tx.toHex()
					);
					expect(got.tx.outs, 'two balances and two anchors').to.have.length(4);
					expect(got.htlcs).to.deep.equal([]);
				}
			}
		});

		for (const key of ['asset1', 'asset0'] as const)
			it(`A6. passes signConversionExits the candidate views to bitcoin that the plain builder gives with the plain target type (${LABEL[key]})`, async () => {
				const p = await shared(key);
				const I = 0 as const;
				const c = capture(p);
				const mark = p.link.sent.length;
				await run(p, I);
				for (const i of [0, 1] as const) {
					const views = c.views[i];
					expect(views, 'side ' + i + ' signed').to.not.equal(undefined);
					const f = candidateFacts(p, i, I, mark, c.fundings[i]!.transaction);
					const funding = f.funding();
					expect(views!.candidate.type).to.equal('plain');
					for (const holder of ['local', 'remote'] as const) {
						const expected = buildFinalCommitmentView(
							f.record.candidate as never,
							f.candidateTerms as never,
							holder,
							f.points[holder],
							f.N,
							f.balances,
							[],
							funding,
							branchCommitmentType(PLAIN_TARGET_TYPE_HEX, f.openingRoot)
						);
						expect(
							views!.candidate[holder].tx.toHex(),
							'side ' + i + ' ' + holder
						).to.equal(expected.tx.toHex());
						expect(views!.candidate[holder].tx.outs).to.have.length(4);
					}
				}
			});
	});

	describe('Nonces and digests (A7, A8)', () => {
		for (const key of ['plain', 'asset1'] as const)
			it(`A7. carries the candidate's commit nonces at N and N+1 and the shared input nonce in each final tx_complete (${LABEL[key]})`, async () => {
				const p = await shared(key);
				const I = 0 as const;
				const c = capture(p);
				const mark = p.link.sent.length;
				await run(p, I);
				for (const i of [0, 1] as const) {
					const last = p.link.sent
						.slice(mark)
						.filter((m) => m.from === i && m.name === 'TX_COMPLETE')
						.pop();
					expect(last, 'side ' + i + ' final tx_complete').to.not.equal(
						undefined
					);
					const msg = decodeTxCompleteMessage(last!.payload, {
						taproot: true
					} as never) as unknown as {
						commitNonces?: { current: Buffer; next: Buffer };
						fundingInputNonce?: Buffer;
					};
					const f = candidateFacts(p, i, I, mark, c.fundings[i]!.transaction);
					const fundingIndex = f.funding(
						c.fundings[i]!.fundingRoot
					).fundingOutputIndex;
					const authority = deviceAuthority(p.stores[i]);
					const newKey = deriveChannelKeys(
						p.roots[i],
						1,
						lastRecord(p.stores[i], p.id).keyIndex
					).fundingPrivkey;
					const context = authority.nonceContext(
						spliceCommitmentNonceContext(p.id, f.frozen.getHash(), fundingIndex)
					);
					const nonce = (n: bigint): string =>
						hex(
							updateVerificationNonce(context, newKey, Number(n), {
								pub: '',
								source: 'splice'
							} as never)
						);
					expect(hex(msg.commitNonces!.current), 'at N').to.equal(nonce(f.N));
					expect(hex(msg.commitNonces!.next), 'at N+1').to.equal(
						nonce(f.N + 1n)
					);
					const parentTx = Transaction.fromHex(
						p.stores[i].loadFinalOpening(p.id)!.fundingTxHex
					);
					const current = p.stores[i].loadFinalChannelType(p.id)!;
					const coin = stubSellerCoin();
					const prevouts = f.frozen.ins.map((input) =>
						input.hash.equals(parentTx.getHash())
							? parentTx.outs[current.funding.outputIndex]
							: coin.outs[0]
					);
					const sharedIndex = f.frozen.ins.findIndex((input) =>
						input.hash.equals(parentTx.getHash())
					);
					const oldKey = deriveChannelKeys(
						p.roots[i],
						1,
						p.stores[i].loadFinalOpeningSession(p.id)!.channelKeyIndex
					).fundingPrivkey;
					const sharedNonce = finalSpliceSharedNonce(
						{
							digest: taprootKeySpendSighash(
								f.frozen,
								sharedIndex,
								prevouts.map((o) => o.script),
								prevouts.map((o) => o.value)
							)
						} as never,
						oldKey,
						authority
					);
					expect(hex(msg.fundingInputNonce!), 'shared input').to.equal(
						hex(sharedNonce)
					);
				}
			});

		for (const key of ['plain', 'asset1'] as const)
			it(`A8. puts 3.2's final digest in each final_ack and 3.3's digest in each checkpoint (${LABEL[key]})`, async () => {
				const p = await shared(key);
				const I = 0 as const;
				const A = 1 as const;
				const c = capture(p);
				const mark = p.link.sent.length;
				await run(p, I);
				const layoutDigest = p.hostLog.find(
					(x) => x.side === I && x.name === 'prepareConversion'
				)!.args[3] as Buffer;
				const terms = storeTerms(p.stores[I], p.id, { reference: REF });
				const args = c.finalizeArgs[I];
				expect(args, 'finalize was called').to.not.equal(undefined);
				const funding = c.fundings[I]!;
				const digest = finalDigestOf({
					layoutDigest,
					targetType: terms.targetType,
					candidateHash: candidateHash(funding),
					fundingRoot: funding.fundingRoot,
					authorizations: [args!.authorizations[0], args!.authorizations[1]],
					proofDigest: funding.proofDigest
				});
				const nonces = [I, A].map(
					(side) =>
						p.link.sent
							.slice(mark)
							.filter((m) => m.from === side && m.name === 'TX_COMPLETE')
							.pop()!.payload
				) as [Buffer, Buffer];
				const checkpoint = checkpointDigestOf(
					digest,
					candidateHash(funding),
					nonces
				);
				for (const side of [I, A]) {
					expect(
						frameDigests(p, side, 'asset_splice:5', mark).map(hex),
						'final_ack of ' + side
					).to.deep.equal([hex(digest)]);
					expect(
						frameDigests(p, side, 'asset_splice:6', mark).map(hex),
						'checkpoint of ' + side
					).to.deep.equal([hex(checkpoint)]);
				}
				const otherType = Buffer.from(terms.targetType, 'hex');
				otherType[otherType.length - 1] ^= 1;
				expect(
					hex(
						finalDigestOf({
							layoutDigest,
							targetType: hex(otherType),
							candidateHash: candidateHash(funding),
							fundingRoot: funding.fundingRoot,
							authorizations: [
								args!.authorizations[0],
								args!.authorizations[1]
							],
							proofDigest: funding.proofDigest
						})
					)
				).to.not.equal(hex(digest));
			});
	});

	describe('Records (A9 to A11)', () => {
		for (const [key, I] of [
			['plain', 0],
			['asset1', 1]
		] as const)
			it(`A9. writes the attempt, conversion-exits, conversion-dropped and the withdrawal in order before each tx_abort (${LABEL[key]}, side ${I} initiating)`, async () => {
				const p = await shared(key);
				const A = (1 - I) as 0 | 1;
				const base = marks(p);
				const at: Record<string, number[]> = {};
				p.link.taps.push((m) => {
					if (m.name === 'TX_ABORT' || m.name === 'COMMITMENT_SIGNED')
						at[m.from + ':' + m.name] = [
							attemptRowCount(p.stores[m.from], p.id) - base.attempts[m.from],
							conversionRowCount(p.stores[m.from], p.id) -
								base.conversions[m.from]
						];
				});
				const retainedAtCall: number[] = [];
				for (const i of [0, 1] as const) {
					const retain = p.hosts[i].retainExits;
					p.hosts[i].retainExits = (ctx, views, exact): unknown => {
						retainedAtCall[i] =
							conversionRowCount(p.stores[i], p.id) - base.conversions[i];
						return retain(ctx, views, exact);
					};
				}
				await run(p, I);
				expect(at, 'attempt and conversion rows when each left').to.deep.equal({
					[`${I}:COMMITMENT_SIGNED`]: [1, 0],
					[`${A}:COMMITMENT_SIGNED`]: [1, 0],
					// The giver's tx_abort follows its funding-reserved (v2.4).
					[`${I}:TX_ABORT`]: [2, I === p.opener ? 3 : 2],
					[`${A}:TX_ABORT`]: [2, A === p.opener ? 3 : 2]
				});
				expect(
					retainedAtCall,
					'no conversion-exits before the host retained'
				).to.deep.equal([0, 0]);
				for (const i of [0, 1] as const) expectEnded(p, i, base, true, FENCE);
			});

		for (const key of ['plain', 'asset1', 'asset0'] as const)
			it(`A10. reaches retainFinalConversionExits once per side with the parent and the candidate at N under the final digest (${LABEL[key]})`, async () => {
				const p = await shared(key);
				const spies = p.stores.map((st) =>
					sinon.spy(st, 'retainFinalConversionExits')
				);
				const mark = p.link.sent.length;
				await run(p, 0);
				for (const i of [0, 1] as const) {
					expect(spies[i].callCount, 'side ' + i).to.equal(1);
					const exits = spies[i].firstCall.args[1];
					const finalAck = frameDigests(p, i, 'asset_splice:5', mark)[0];
					expect(exits.digest).to.equal(hex(finalAck));
					expect(exits.stateNumber).to.equal(
						storeTerms(p.stores[i], p.id).parent.stateNumber
					);
					expect(exits.parent.type).to.equal(p.kind);
					expect(exits.candidate.type).to.equal(
						p.kind === 'plain' ? 'asset' : 'plain'
					);
					if (exits.candidate.type === 'plain')
						expect(() =>
							verifyPlainBranchWitness(
								exits.candidate as Extract<IFinalExitBranch, { type: 'plain' }>
							)
						).to.not.throw();
				}
			});

		for (const key of ['plain', 'asset1'] as const)
			it(`A11. retains branches equal to the host's receipt and the engine's views, under one digest on both sides (${LABEL[key]})`, async () => {
				const p = await shared(key);
				const c = capture(p);
				const spies = p.stores.map((st) =>
					sinon.spy(st, 'retainFinalConversionExits')
				);
				await run(p, 0);
				const digests: string[] = [];
				for (const i of [0, 1] as const) {
					expect(spies[i].callCount, 'side ' + i).to.equal(1);
					const exits = spies[i].firstCall.args[1];
					const receipt = c.receipts[i] as IConversionExitReceipt;
					expect(exits.parent).to.deep.equal(receipt.parent);
					expect(exits.candidate).to.deep.equal(receipt.candidate);
					const views = c.views[i]!;
					expect(exits.candidate.funding).to.deep.equal(
						views.candidate.funding
					);
					expect(exits.parent.funding).to.deep.equal(views.parent.funding);
					digests.push(exits.digest);
				}
				expect(digests[0]).to.equal(digests[1]);
			});
	});
});
