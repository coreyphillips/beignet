/**
 * #2151 Step 4c1, contract section 15.2: the peer inputs, the fee and the
 * witnesses (sections 3 to 6 and 12). F8 to F17.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { createHash, randomBytes } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import * as bip39 from 'bip39';
import { Transaction } from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as fsf from '../../src/lightning/channel/final-splice-funding';
import * as provider from '../../src/lightning/crypto/provider';
import { decodeTxSignaturesMessage } from '../../src/lightning/message/interactive-tx';
import { checkedFinalConversions } from '../../src/lightning/storage/final-conversion-exits';
import { scratch } from './helpers/channel-type-pairs';
import {
	attemptOf,
	coinOutpoint,
	startConversion,
	storeTerms,
	stubFinalize,
	stubFundingProofs,
	stubSellerCoin,
	stubTwoCoinDescription,
	tick,
	track,
	type IConversionPair
} from './helpers/conversion-managers';
import { abortsFrom, conversionEvents } from './helpers/conversion-signing';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';
import { walletSigner } from './helpers/final-update-pair';
import {
	candidateTxidOf,
	depsOf,
	expectThrows,
	flippedPartial,
	FUNDING_REUSED as R,
	FUNDING_TEXTS as F,
	fundingPair,
	giverSide,
	isTxSignatures,
	kindsOf,
	plant,
	releaseOf,
	startFunding,
	txSignaturesFrom,
	walletOutpointsOf
} from './helpers/conversion-funding';

const fakeClock = (): sinon.SinonFakeTimers =>
	sinon.useFakeTimers({
		now: Date.now(),
		toFake: ['Date', 'setTimeout', 'clearTimeout']
	});
async function drive(
	p: IConversionPair,
	clock: sinon.SinonFakeTimers,
	ms: number,
	step = 50
): Promise<void> {
	for (let t = 0; t < ms; t += step)
		await tick(p, clock, Math.min(step, ms - t));
}
const sha256 = (b: Buffer): Buffer => createHash('sha256').update(b).digest();

/** Both hosts describe the two-coin layout: the taker adds a coin too. */
function twoCoins(p: IConversionPair): void {
	for (const h of p.hosts)
		h.describe = (ctx, _proposals, bitcoin): unknown =>
			stubTwoCoinDescription(ctx, h.termsFor(ctx), bitcoin);
}

/** Side i's verifier answers `verdicts` in turn once i is `secured`, else 'unspent'. */
function scriptVerifier(
	p: IConversionPair,
	i: 0 | 1,
	verdicts: ('unspent' | 'spent' | 'spent-or-missing' | 'unknown')[]
): number[] {
	const times: number[] = [];
	p.verifiers[i] = async (): Promise<
		'unspent' | 'spent' | 'spent-or-missing' | 'unknown'
	> => {
		if (attemptOf(p.managers[i], p.id)?.state !== 'secured') return 'unspent';
		times.push(Date.now());
		return verdicts[Math.min(times.length - 1, verdicts.length - 1)];
	};
	return times;
}

describe('Asset conversion funding 2: inputs, fee and witnesses (#2151 Step 4c1, 15.2)', function () {
	this.timeout(180000);
	const s = scratch('conversion-funding-2-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	describe('F8. the unspent check of the peer inputs (5.2)', () => {
		it('F8. the giver finds a taker input spent: T.inputSpent before its host is asked, nothing released', async () => {
			const p = await fundingPair(s, 'plain');
			twoCoins(p);
			const G = giverSide(p);
			const clock = fakeClock();
			scriptVerifier(p, G, ['spent']);
			await startFunding(p, 0);
			await drive(p, clock, 1000);
			expect(abortsFrom(p, G)[0]).to.equal(F.inputSpent);
			expect(p.hosts[G].calls('signConversionFunding')).to.have.length(0);
			for (const i of [0, 1] as const)
				expect(kindsOf(p, i)).to.not.include('conversion-released');
		});

		it('F8. the taker finds the giver input spent-or-missing: T.inputSpent at the taker; the released giver records conversion-unanswered', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const clock = fakeClock();
			scriptVerifier(p, K, ['spent-or-missing']);
			await startFunding(p, 0);
			await drive(p, clock, 1000);
			expect(abortsFrom(p, K)[0]).to.equal(F.inputSpent);
			expect(kindsOf(p, K)).to.not.include('conversion-released');
			expect(kindsOf(p, G)).to.include('conversion-unanswered');
		});

		it("F8. 'unknown' then 'unspent' is retried on the schedule and releases", async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const clock = fakeClock();
			const times = scriptVerifier(p, K, ['unknown', 'unspent']);
			await startFunding(p, 0);
			await drive(p, clock, 2000);
			expect(times, 'two passes').to.have.length(2);
			expect(times[1] - times[0], 'the second pass waits 250 ms').to.equal(250);
			expect(kindsOf(p, K)).to.include('conversion-released');
		});

		it("F8. always 'unknown': five passes over 12 s, then T.inputUnverified", async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const clock = fakeClock();
			const times = scriptVerifier(p, K, ['unknown']);
			await startFunding(p, 0);
			await drive(p, clock, 13_000, 250);
			expect(times, 'five passes').to.have.length(5);
			expect(times[4] - times[0], 'over the schedule').to.equal(12_000);
			expect(abortsFrom(p, K)[0]).to.equal(F.inputUnverified);
			expect(kindsOf(p, K)).to.not.include('conversion-released');
		});

		it('F8. no verifier, with a peer input: T.inputUnverified at once', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const deps = depsOf(p.managers[K]);
			expect(deps.verifyInput, 'the dep is wired').to.be.a('function');
			delete deps.verifyInput;
			await startFunding(p, 0);
			expect(abortsFrom(p, K)[0]).to.equal(F.inputUnverified);
			expect(p.hosts[K].calls('signConversionFunding')).to.have.length(0);
		});

		it('F8. a zero-coin taker gives the giver nothing to check; the taker checks the giver coin', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const atGiver = scriptVerifier(p, G, ['unspent']);
			const atTaker = scriptVerifier(p, K, ['unspent']);
			await startFunding(p, 0);
			expect(atGiver, 'the giver checks nothing').to.have.length(0);
			expect(atTaker, 'the taker checks the giver coin once').to.have.length(1);
			expect(kindsOf(p, K)).to.include('conversion-released');
		});
	});

	describe('F9. the host answer is checked before any witness leaves', () => {
		const answers: [string, (indices: number[]) => unknown, string][] = [
			['a wrong count', (): Buffer[][] => [], F.signFunding],
			[
				'a non-Buffer item',
				(indices): string[][] => indices.map(() => ['not a buffer']),
				F.signFunding
			],
			['a non-array', (): string => 'witnesses', F.signFunding],
			[
				'an invalid witness',
				(indices): Buffer[][] => indices.map(() => [randomBytes(64)]),
				R.walletWitness
			]
		];
		for (const [what, answer, text] of answers)
			it(`F9. ${what} fails the giver with "${text}"; nothing is released`, async () => {
				const p = await fundingPair(s, 'plain');
				const G = giverSide(p);
				p.hosts[G].fundingSigner = (_c, _d, _u, indices): unknown =>
					answer(indices);
				await startFunding(p, 0);
				expect(abortsFrom(p, G)[0]).to.equal(text);
				expect(txSignaturesFrom(p, G)).to.deep.equal([]);
				for (const i of [0, 1] as const)
					expect(kindsOf(p, i)).to.not.include('conversion-released');
			});
	});

	it('F10. a zero-coin taker host is asked with indices [] and answers []; the engine still signs the shared input', async () => {
		const p = await fundingPair(s, 'plain');
		const G = giverSide(p);
		const K = (1 - G) as 0 | 1;
		await startFunding(p, 0);
		const calls = p.hosts[K].calls('signConversionFunding');
		expect(calls, 'asked once').to.have.length(1);
		expect(calls[0].args[3]).to.deep.equal([]);
		const sent = txSignaturesFrom(p, K);
		expect(sent).to.have.length(1);
		const msg = decodeTxSignaturesMessage(sent[0].payload, { taproot: true });
		expect(msg.witnesses).to.deep.equal([]);
		expect(msg.sharedInputPartialSignatureWithNonce).to.have.length(98);
	});

	describe('F11. funding-reserved and the wallet', () => {
		it('F11. funding-reserved is on disk when the host is called and at the send, and the wallet holds its outpoint', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const coin = coinOutpoint(stubSellerCoin());
			const host = p.dualFunding[G] as unknown as Record<
				string,
				(...args: unknown[]) => unknown
			>;
			const original = host.signConversionFunding;
			let atCall: string[] | undefined;
			let heldAtCall: boolean | undefined;
			// Read synchronously at the call, not in the stub's own microtask.
			host.signConversionFunding = (...args: unknown[]): unknown => {
				atCall = kindsOf(p, G);
				heldAtCall = walletOutpointsOf(p.stores[G]).has(coin);
				return original(...args);
			};
			let atSend: string[] | undefined;
			p.link.taps.push((m) => {
				if (isTxSignatures(m) && m.from === G) atSend = kindsOf(p, G);
			});
			await startFunding(p, 0);
			expect(atCall, 'at the host call').to.deep.equal([
				'conversion-exits',
				'funding-reserved'
			]);
			expect(heldAtCall, 'the wallet holds the coin at the call').to.equal(
				true
			);
			expect(atSend).to.include('funding-reserved');
			const reserved = conversionEvents(p.stores[G], p.id).find(
				(e) => e.kind === 'funding-reserved'
			)!;
			expect(reserved.localOutpoints).to.deep.equal([coin]);
			expect(
				walletOutpointsOf(p.stores[G]).has(coin),
				'held after the release'
			).to.equal(true);
		});

		it('F11. after a drop the reserved outpoint is free again', async () => {
			const p = await fundingPair(s, 'plain', { fundingSigner: 'decline' });
			const G = giverSide(p);
			const coin = coinOutpoint(stubSellerCoin());
			await startFunding(p, 0);
			expect(kindsOf(p, G).slice(0, 3)).to.deep.equal([
				'conversion-exits',
				'funding-reserved',
				'conversion-dropped'
			]);
			expect(walletOutpointsOf(p.stores[G]).has(coin)).to.equal(false);
		});

		it('F11 (proposed). a malformed scope makes the strict wallet read throw T.walletHeld, while the tolerant read used by fee bumps still answers', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			await startFunding(p, 0);
			const store = p.stores[G];
			plant(store, p.id, {
				kind: 'conversion-other',
				digest: conversionEvents(store, p.id)[0].digest
			});
			expectThrows(() => walletOutpointsOf(store), F.walletHeld);
			const tolerant = (
				store as unknown as {
					loadFinalSpliceWalletOutpoints(o: { tolerant: boolean }): Set<string>;
				}
			).loadFinalSpliceWalletOutpoints({ tolerant: true });
			expect(tolerant).to.be.an.instanceOf(Set);
			expect(tolerant.has(coinOutpoint(stubSellerCoin()))).to.equal(false);
		});

		it('F11 (proposed). an outpoint another undropped conversion holds fails the giver with T.reserved before its host is asked', async () => {
			const p = await fundingPair(s, 'plain', { extraChannel: true });
			const G = giverSide(p);
			for (const i of [0, 1] as const)
				p.hosts[i].terms = (ctx, request): ReturnType<typeof storeTerms> =>
					storeTerms(p.stores[i], ctx.channelId, {
						reference: request.reference
					});
			const first = track(
				startConversion(p.managers[0], p.extra!.channelId, {
					reference: Buffer.alloc(8, 0x51)
				})
			);
			await p.settle();
			await first.done;
			expect(
				conversionEvents(p.stores[G], p.extra!.id).map((e) => e.kind)
			).to.include('conversion-released');
			const asked = p.hosts[G].calls('signConversionFunding').length;
			const mark = p.link.sent.length;
			const second = track(
				startConversion(p.managers[0], p.channelId, {
					reference: Buffer.alloc(8, 0x52)
				})
			);
			await p.settle();
			await second.done;
			expect(abortsFrom(p, G, mark)[0]).to.equal(F.reserved);
			expect(p.hosts[G].calls('signConversionFunding')).to.have.length(asked);
			expect(kindsOf(p, G)).to.not.include('conversion-released');
		});
	});

	it('F12. conversion-released is on disk before our tx_signatures leaves, with the sent bytes; at the taker before its broadcast, with the broadcast bytes', async () => {
		const p = await fundingPair(s, 'plain');
		const G = giverSide(p);
		const K = (1 - G) as 0 | 1;
		const atSend: Record<number, { wire?: string; sent: string }> = {};
		p.link.taps.push((m) => {
			if (!isTxSignatures(m)) return;
			atSend[m.from] = {
				wire: releaseOf(p.stores[m.from], p.id)?.wire,
				sent: m.payload.toString('hex')
			};
		});
		let atBroadcast: { transaction?: string; raw: string } | undefined;
		p.managers[K].on('broadcast:tx', (raw: Buffer) => {
			if (atBroadcast) return;
			atBroadcast = {
				transaction: releaseOf(p.stores[K], p.id)?.transaction,
				raw: Buffer.from(raw).toString('hex')
			};
		});
		await startFunding(p, 0);
		for (const i of [G, K]) {
			expect(atSend[i], 'side ' + i + ' sent').to.not.equal(undefined);
			expect(
				atSend[i].wire,
				'side ' + i + ' released before the send'
			).to.equal(atSend[i].sent);
		}
		expect(atBroadcast, 'the taker broadcast').to.not.equal(undefined);
		expect(atBroadcast!.transaction).to.equal(atBroadcast!.raw);
		expect(Transaction.fromHex(atBroadcast!.raw).getId()).to.equal(
			candidateTxidOf(p.stores[K], p.id)
		);
	});

	describe('F12b. the release writer refuses facts that do not rebuild or verify (6.1, diff review S1)', () => {
		it('F12b. an unsigned of another transaction, a flipped byte in the wire partial, a wrong localInputs and, at the taker, a transaction with a bad witness each fail with "Invalid conversion exits" and write nothing', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			type Funding = Record<string, unknown> & {
				unsigned: string;
				wire: string;
				sharedIndex: number;
				transaction?: string;
			};
			const cases: [string, 0 | 1, (f: Funding) => Funding][] = [
				[
					'an unsigned of another transaction',
					G,
					(f): Funding => {
						const tx = Transaction.fromHex(f.unsigned);
						tx.locktime += 1;
						return { ...f, unsigned: tx.toHex() };
					}
				],
				[
					"a flipped byte in wire's partial",
					G,
					(f): Funding => ({
						...f,
						wire: flippedPartial(Buffer.from(f.wire, 'hex')).toString('hex')
					})
				],
				['a wrong localInputs', G, (f): Funding => ({ ...f, localInputs: [] })],
				[
					'a taker transaction with a bad witness',
					K,
					(f): Funding => {
						const tx = Transaction.fromHex(f.transaction!);
						const w = tx.ins[f.sharedIndex].witness.map((b) => Buffer.from(b));
						w[0][0] ^= 1;
						tx.setWitness(f.sharedIndex, w);
						return { ...f, transaction: tx.toHex() };
					}
				]
			];
			const results: Record<string, { error?: string; written: number }> = {};
			for (const i of [G, K] as const) {
				const store = p.stores[i] as unknown as Record<
					string,
					(...a: unknown[]) => unknown
				>;
				const release = store.releaseFinalConversionExits.bind(store);
				store.releaseFinalConversionExits = (
					id: unknown,
					digest: unknown,
					funding: unknown
				): unknown => {
					for (const [what, side, change] of cases) {
						if (side !== i) continue;
						const rows = conversionEvents(p.stores[i], p.id).length;
						let error: string | undefined;
						try {
							release(
								id,
								digest,
								change(JSON.parse(JSON.stringify(funding)) as Funding)
							);
						} catch (e) {
							error = (e as Error).message;
						}
						results[what] = {
							error,
							written: conversionEvents(p.stores[i], p.id).length - rows
						};
					}
					return release(id, digest, funding);
				};
			}
			await startFunding(p, 0);
			for (const [what] of cases)
				expect(results[what], what).to.deep.equal({
					error: R.invalidExits,
					written: 0
				});
			for (const i of [G, K])
				expect(kindsOf(p, i), 'side ' + i + ' released').to.include(
					'conversion-released'
				);
		});
	});

	describe('F13 and F14. the one-root signer (section 3)', () => {
		interface ICall {
			args: unknown[];
			out: Promise<Buffer>;
		}
		/** Spy on the conversion wrapper the transport calls. */
		function spySigner(): ICall[] {
			const calls: ICall[] = [];
			const original = (fsf as unknown as Record<string, unknown>)
				.signConversionSpliceFunding as (...a: unknown[]) => Promise<Buffer>;
			sinon.stub(fsf, 'signConversionSpliceFunding' as never).callsFake(((
				...args: unknown[]
			) => {
				const out = original(...args);
				calls.push({ args, out });
				return out;
			}) as never);
			return calls;
		}
		const authorityOf = (store: unknown): unknown =>
			(store as { openingAuthority: unknown }).openingAuthority;

		for (const kind of ['plain', 'asset'] as const)
			it(`F13. ${
				kind === 'plain' ? 'to an asset' : 'to bitcoin'
			}: signConversionSpliceFunding makes packets that assembleFinalSplice combines into a key-path spend of the parent`, async () => {
				const calls = spySigner();
				const p = await fundingPair(s, kind);
				const G = giverSide(p);
				await startFunding(p, 0);
				expect(calls, 'both sides signed').to.have.length(2);
				const own = calls.find((c) => c.args[6] === authorityOf(p.stores[G]))!;
				const peer = calls.find((c) => c !== own)!;
				const [c, terms, id, , localNonce, peerNonce] = own.args as [
					{ digest: Buffer; sharedIndex: number; scripts: Buffer[] },
					{ conversionRoots?: unknown; assetFundingRoots?: unknown },
					Buffer,
					Buffer,
					Buffer,
					Buffer
				];
				expect(terms.assetFundingRoots, 'one root only').to.equal(undefined);
				expect(terms.conversionRoots, 'the conversion root').to.not.equal(
					undefined
				);
				const tx = fsf.assembleFinalSplice(
					c as never,
					terms as never,
					id,
					localNonce,
					peerNonce,
					await own.out,
					await peer.out
				);
				const witness = tx.ins[c.sharedIndex].witness;
				expect(
					ecc.verifySchnorr(
						c.digest,
						c.scripts[c.sharedIndex].subarray(2),
						witness[0]
					)
				).to.equal(true);
			});

		it('F14. a nonce slot that already holds a packet for the digest fails with T.signedBefore before reserve or the host (S2)', async () => {
			const calls = spySigner();
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			await startFunding(p, 0);
			const own = calls.find((c) => c.args[6] === authorityOf(p.stores[G]))!;
			await own.out;
			const reserve = sinon.spy();
			const sign = sinon.spy(async () => [] as Buffer[][]);
			let message: string | undefined;
			try {
				await (
					fsf as unknown as Record<string, (...a: unknown[]) => Promise<Buffer>>
				).signConversionSpliceFunding(...own.args.slice(0, 8), reserve, sign);
			} catch (e) {
				message = (e as Error).message;
			}
			expect(message).to.equal(F.signedBefore);
			expect(reserve.called, 'reserve').to.equal(false);
			expect(sign.called, 'host').to.equal(false);
		});

		describe('F13. the plain and asset signers keep their bytes (golden captured on db2a86b0)', () => {
			// The proof release vector of `helpers/asset-splice-proof-release.ts`,
			// made deterministic: fixed mnemonics and the two device secrets of
			// the captured run, so the shared nonce and partial repeat however many
			// claims a signer seals.
			const MNEMONICS = [
				'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
				'legal winner thank year wave sausage worth useful legal winner thank yellow'
			];
			function deterministic(): () => void {
				let n = 0;
				let counter = 0;
				const secrets = ['golden 1', 'golden 5'];
				const a = sinon
					.stub(bip39, 'generateMnemonic')
					.callsFake(() => MNEMONICS[n++ % MNEMONICS.length]);
				const b = sinon
					.stub(provider, 'randomBytes')
					.callsFake((size: number): Buffer => {
						if (size === 32) return sha256(Buffer.from(secrets.shift()!));
						const out = Buffer.alloc(size);
						for (let o = 0; o < size; o += 32)
							sha256(Buffer.from('golden ' + counter++)).copy(out, o);
						return out;
					});
				return () => {
					a.restore();
					b.restore();
				};
			}
			// One tx_signatures: the wallet witness of input 1 and the shared partial.
			const GOLDEN = [
				'b6f68ad59fe5bebd2ba287ac570d22a732cd424b65bbb420af76364460963ad6',
				'6ff7eb426b764a7ef2f117da767b9f743501c63cc05ecc2219f28e16378b64d6',
				'0001006c02483045022100e7b7d853fb70a9c5af7ee25966a18efeb88fd471cd',
				'3d24c080d2e6cab9d8926302207666c74ef53219dbb0a2264270ae11244a3fab',
				'6b2717dc560d9af36438455ff30121026699b00aa906987d61842c47be0b9bc8',
				'bd17f5c7900a4e2ab750eedf12cced350262c67d43c774b087ea6bd904450e95',
				'11f74324de891f745ba84778f90403eff58102de5dff85307f3f6dce17d0f641',
				'bedb41efe1199581ea6f0866d723d14038e52902f5c6d9a230d70888f78065ba',
				'477078ef13a24edaf14c653e3f13073afc473bd2'
			].join('');
			const GOLDEN_FINAL = GOLDEN;
			const GOLDEN_ASSET = GOLDEN;
			async function vector(signer: 'final' | 'asset'): Promise<string> {
				const dir = mkdtempSync(path.join(tmpdir(), 'conversion-golden-'));
				const undo = deterministic();
				let f: ReturnType<typeof setupAssetSpliceProofs> | undefined;
				try {
					f = setupAssetSpliceProofs(dir);
					for (const i of [0, 1]) f.retain(i);
					if (signer === 'final')
						return f.sign(0, f.context(0)).toString('hex');
					const key = f.devices[0].party.keys.fundingPrivkey;
					const wallet = walletSigner(key, 1, []);
					const packet = await fsf.signAssetSpliceFunding(
						f.candidates[0],
						f.terms[0],
						Buffer.from(f.id, 'hex'),
						key,
						f.nonces[0],
						f.nonces[1],
						authorityOf(f.devices[0].store) as never,
						f.views[0] as never,
						async (tx, indices, prevouts) => wallet(tx, indices, prevouts),
						f.context(0) as never
					);
					return packet.toString('hex');
				} finally {
					undo();
					for (const d of f?.devices ?? []) d.store.close();
					rmSync(dir, { recursive: true, force: true });
				}
			}
			it('F13. signFinalSpliceFunding gives the base bytes for the proof release vector', async () => {
				const hex = await vector('final');
				expect(hex).to.equal(GOLDEN_FINAL);
			});
			it('F13. signAssetSpliceFunding gives the base bytes for the same vector', async () => {
				const hex = await vector('asset');
				expect(hex).to.equal(GOLDEN_ASSET);
			});
		});
	});

	it("F15. a fee that passes with the taker's real witness and fails at two 73-byte items fails the giver with T.giverFee after its host answered (S3)", async () => {
		const p = await fundingPair(s, 'plain');
		twoCoins(p);
		const G = giverSide(p);
		// Two coins to an asset: about 1,248 weight units with the taker's
		// 64-byte witness and 1,331 at two 73-byte items. The stub fee of
		// 1,800 sats passes the first at 1,400 sat/kw and fails the second.
		await startFunding(p, 0, { feeratePerKw: 1400 });
		expect(p.hosts[G].calls('signConversionFunding')).to.have.length(1);
		expect(abortsFrom(p, G)[0]).to.equal(F.giverFee);
		for (const i of [0, 1] as const)
			expect(kindsOf(p, i)).to.not.include('conversion-released');
	});

	describe('F16. Z7: the proof digest binds the funding proofs to an asset', () => {
		it('F16. to an asset, a proofDigest that is not sha256(fundingProofs) fails at finalize with the finalize text', async () => {
			const p = await fundingPair(s, 'plain');
			for (const h of p.hosts)
				h.finalize = (facts): unknown => ({
					...stubFinalize(facts),
					proofDigest: sha256(
						Buffer.concat([
							Buffer.from('other '),
							stubFundingProofs(facts.layoutDigest)
						])
					)
				});
			await startFunding(p, 0);
			const texts = [...abortsFrom(p, 0), ...abortsFrom(p, 1)];
			expect(texts[0]).to.equal(R.finalize);
			for (const i of [0, 1] as const)
				expect(kindsOf(p, i)).to.not.include('conversion-exits');
		});

		it('F16. to bitcoin the proof digest is not checked against the proofs: any digest both hosts agree on releases', async () => {
			const p = await fundingPair(s, 'asset');
			const digest = randomBytes(32);
			for (const h of p.hosts)
				h.finalize = (facts): unknown => ({
					...stubFinalize(facts),
					proofDigest: digest
				});
			await startFunding(p, 0);
			for (const i of [0, 1] as const)
				expect(kindsOf(p, i)).to.include('conversion-released');
		});
	});

	describe('F17. the strict reader rules of 6.2 (S4)', () => {
		type Event = Record<string, unknown> & { kind: string; digest: string };
		let built: Promise<{ giver: Event[]; taker: Event[] }> | undefined;
		const released = (): Promise<{ giver: Event[]; taker: Event[] }> =>
			(built ??= (async (): Promise<{ giver: Event[]; taker: Event[] }> => {
				const p = await fundingPair(s, 'plain');
				const G = giverSide(p);
				await startFunding(p, 0);
				const of = (i: 0 | 1): Event[] =>
					conversionEvents(p.stores[i], p.id) as Event[];
				const giver = of(G);
				const taker = of((1 - G) as 0 | 1);
				// Without both releases every case below would be vacuous.
				expect(
					giver.map((e) => e.kind),
					'the giver released'
				).to.deep.equal([
					'conversion-exits',
					'funding-reserved',
					'conversion-released',
					'conversion-funded'
				]);
				expect(
					taker.map((e) => e.kind),
					'the taker released'
				).to.deep.equal([
					'conversion-exits',
					'funding-reserved',
					'conversion-released'
				]);
				return { giver, taker };
			})());
		const by = (events: Event[], kind: string): Event =>
			events.find((e) => e.kind === kind)!;
		const other = (e: Event): Event => ({ ...e, digest: 'ee'.repeat(32) });

		const invalid: [string, (g: Event[], t: Event[]) => Event[]][] = [
			[
				'an event before any conversion-exits of its digest',
				(g): Event[] => [by(g, 'funding-reserved'), by(g, 'conversion-exits')]
			],
			[
				'a second funding-reserved',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					by(g, 'funding-reserved'),
					by(g, 'funding-reserved'),
					by(g, 'conversion-released')
				]
			],
			[
				'a second release',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					by(g, 'funding-reserved'),
					by(g, 'conversion-released'),
					by(g, 'conversion-released')
				]
			],
			[
				'a second conversion-funded',
				(g): Event[] => [...g, by(g, 'conversion-funded')]
			],
			[
				'a second conversion-unanswered',
				(g): Event[] => [
					...g,
					{ kind: 'conversion-unanswered', digest: g[0].digest },
					{ kind: 'conversion-unanswered', digest: g[0].digest }
				]
			],
			[
				'a second drop',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					{ kind: 'conversion-dropped', digest: g[0].digest },
					{ kind: 'conversion-dropped', digest: g[0].digest }
				]
			],
			[
				'a second conversion-told',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					{ kind: 'conversion-dropped', digest: g[0].digest },
					{ kind: 'conversion-told', digest: g[0].digest },
					{ kind: 'conversion-told', digest: g[0].digest }
				]
			],
			[
				'a release with no funding-reserved',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					by(g, 'conversion-released')
				]
			],
			[
				'a release whose reservation names other outpoints',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					{
						...by(g, 'funding-reserved'),
						localOutpoints: ['00'.repeat(32) + ':0']
					},
					by(g, 'conversion-released')
				]
			],
			[
				'a funding-reserved after a release',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					by(g, 'funding-reserved'),
					by(g, 'conversion-released'),
					{ ...by(g, 'funding-reserved'), localOutpoints: [] }
				]
			],
			[
				'a funding-reserved after a drop',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					{ kind: 'conversion-dropped', digest: g[0].digest },
					by(g, 'funding-reserved')
				]
			],
			[
				'a drop after a release',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					by(g, 'funding-reserved'),
					by(g, 'conversion-released'),
					{ kind: 'conversion-dropped', digest: g[0].digest }
				]
			],
			[
				'a release after a drop',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					by(g, 'funding-reserved'),
					{ kind: 'conversion-dropped', digest: g[0].digest },
					by(g, 'conversion-released')
				]
			],
			[
				'a conversion-funded at a taker release',
				(g, t): Event[] => [
					...t,
					{ ...by(g, 'conversion-funded'), digest: t[0].digest }
				]
			],
			[
				'a conversion-unanswered at a taker release',
				(_g, t): Event[] => [
					...t,
					{ kind: 'conversion-unanswered', digest: t[0].digest }
				]
			],
			[
				'a conversion-funded whose transaction is another',
				(g): Event[] => [
					...g.filter((e) => e.kind !== 'conversion-funded'),
					{
						...by(g, 'conversion-funded'),
						transaction: Transaction.fromHex(
							String(by(g, 'conversion-funded').transaction)
						)
							.clone()
							.toHex()
							.replace(/..$/, 'ff')
					}
				]
			],
			[
				'a conversion-told with no drop',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					{ kind: 'conversion-told', digest: g[0].digest }
				]
			],
			[
				'a funding-reserved of a digest never retained',
				(g): Event[] => [...g, other(by(g, 'funding-reserved'))]
			]
		];
		for (const [what, build] of invalid)
			it(`F17. refuses ${what} with "${R.invalidExits}"`, async () => {
				const { giver, taker } = await released();
				expect(() => checkedFinalConversions(giver)).to.not.throw();
				expectThrows(
					() => checkedFinalConversions(build(giver, taker)),
					R.invalidExits
				);
			});

		const valid: [string, (g: Event[], t: Event[]) => Event[]][] = [
			['the giver records', (g): Event[] => g],
			['the taker records', (_g, t): Event[] => t],
			[
				'a 3-key drop that names its attempt',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					{
						kind: 'conversion-dropped',
						digest: g[0].digest,
						attempt: 'ab'.repeat(32)
					}
				]
			],
			[
				'a reserved, dropped and told candidate',
				(g): Event[] => [
					by(g, 'conversion-exits'),
					by(g, 'funding-reserved'),
					{
						kind: 'conversion-dropped',
						digest: g[0].digest,
						attempt: 'ab'.repeat(32)
					},
					{ kind: 'conversion-told', digest: g[0].digest }
				]
			],
			[
				'unanswered before funded at a giver',
				(g): Event[] => [
					...g.filter((e) => e.kind !== 'conversion-funded'),
					{ kind: 'conversion-unanswered', digest: g[0].digest },
					by(g, 'conversion-funded')
				]
			]
		];
		for (const [what, build] of valid)
			it(`F17. accepts ${what}`, async () => {
				const { giver, taker } = await released();
				expect(() =>
					checkedFinalConversions(build(giver, taker))
				).to.not.throw();
			});
	});
});
