/**
 * #2151 Step 4c1, contract section 15.1: the order of the two funding
 * packets and the checks around them (sections 1, 2, 5 and 8.1). F1 to F7b.
 *
 * Every pair here signs its funding (`fundingSigner: 'sign'`): the giver
 * contributes the stub coin, the taker none (a zero-coin taker), unless a
 * test says otherwise.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { randomBytes } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { scratch } from './helpers/channel-type-pairs';
import { attemptEvents } from './helpers/conversion-attempts';
import {
	abandoned,
	abortText,
	attemptOf,
	stubCoinWitnesses,
	stubConversionDescription,
	stubSellerCoin,
	stubTakerCoin,
	stubTwoCoinDescription,
	tick,
	txAbort,
	STUB_FEE_SATS,
	type IConversionPair
} from './helpers/conversion-managers';
import {
	abortsFrom,
	capture,
	candidateHash,
	gate,
	filesContaining,
	REPO_DIR,
	toPhase
} from './helpers/conversion-signing';
import {
	broadcastsOf,
	candidateTxidOf,
	FENCE_4B_TEXT,
	forgedTxSignatures,
	flippedPartial,
	FUNDING_REUSED as R,
	FUNDING_TEXTS as F,
	fundingPair,
	giverSide,
	internalHash,
	isTxSignatures,
	kindsOf,
	MessageType,
	releaseOf,
	startFunding,
	txSignaturesFrom
} from './helpers/conversion-funding';

const fakeClock = (): sinon.SinonFakeTimers =>
	sinon.useFakeTimers({
		now: Date.now(),
		toFake: ['Date', 'setTimeout', 'clearTimeout']
	});

/** Run timers in steps so every short wait of the funding step fires. */
async function drive(
	p: IConversionPair,
	clock: sinon.SinonFakeTimers,
	ms: number,
	step = 100
): Promise<void> {
	for (let t = 0; t < ms; t += step)
		await tick(p, clock, Math.min(step, ms - t));
}

const GIVER_DONE = [
	'conversion-exits',
	'funding-reserved',
	'conversion-released',
	'conversion-funded'
];
const TAKER_DONE = [
	'conversion-exits',
	'funding-reserved',
	'conversion-released'
];

/** Every prevout a stub candidate can spend: the parent and the two stub coins. */
function prevoutsOf(
	p: IConversionPair,
	tx: Transaction
): { scripts: Buffer[]; values: number[] } {
	const parent = Transaction.fromHex(
		p.stores[0].loadFinalOpening(p.id)!.fundingTxHex
	);
	const sources = [parent, stubSellerCoin(), stubTakerCoin()];
	const scripts: Buffer[] = [];
	const values: number[] = [];
	for (const input of tx.ins) {
		const from = sources.find((s) => s.getHash().equals(input.hash));
		if (!from) throw new Error('fixture: unknown prevout');
		scripts.push(from.outs[input.index].script);
		values.push(from.outs[input.index].value);
	}
	return { scripts, values };
}

/** The shared input of `tx` is a valid BIP 341 key-path spend of the parent. */
export function expectParentKeySpend(
	p: IConversionPair,
	tx: Transaction
): void {
	const parentTxid = p.fundingTxid;
	const index = tx.ins.findIndex(
		(i) => Buffer.from(i.hash).reverse().toString('hex') === parentTxid
	);
	expect(index, 'spends the parent').to.be.greaterThan(-1);
	const { scripts, values } = prevoutsOf(p, tx);
	const witness = tx.ins[index].witness;
	expect(witness, 'one 64-byte key-path signature').to.have.length(1);
	expect(witness[0]).to.have.length(64);
	const hash = tx.hashForWitnessV1(
		index,
		scripts,
		values,
		Transaction.SIGHASH_DEFAULT
	);
	expect(
		ecc.verifySchnorr(hash, scripts[index].subarray(2), witness[0]),
		'the aggregate signature verifies under the parent key'
	).to.equal(true);
}

describe('Asset conversion funding 1: order and checks (#2151 Step 4c1, 15.1)', function () {
	this.timeout(180000);
	const s = scratch('conversion-funding-1-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	describe('F1. the giver signs first', () => {
		for (const I of [0, 1] as const)
			for (const giver of ['opener', 'acceptor'] as const)
				it(`F1. side ${I} initiates and the ${giver} gives: the giver's tx_signatures leaves first, the records end in order, the taker broadcasts before its send and the giver after the taker's packet`, async () => {
					const p = await fundingPair(s, 'plain');
					const G = giverSide(p, giver);
					const K = (1 - G) as 0 | 1;
					const order: { from: number; taker: number; giver: number }[] = [];
					p.link.taps.push((m) => {
						if (!isTxSignatures(m)) return;
						const txid = candidateTxidOf(p.stores[m.from], p.id);
						order.push({
							from: m.from,
							taker: broadcastsOf(p, K, txid).length,
							giver: broadcastsOf(p, G, txid).length
						});
					});
					const run = await startFunding(p, I, { giver });
					expect([run.G, run.K]).to.deep.equal([G, K]);
					const txid = candidateTxidOf(p.stores[G], p.id);
					expect(
						order.map((o) => o.from),
						'the giver first, then the taker'
					).to.deep.equal([G, K]);
					expect(order[1], 'at the taker send').to.deep.equal({
						from: K,
						taker: 1,
						giver: 0
					});
					expect(kindsOf(p, G), 'giver records').to.deep.equal(GIVER_DONE);
					expect(kindsOf(p, K), 'taker records').to.deep.equal(TAKER_DONE);
					expect(releaseOf(p.stores[G], p.id)?.role).to.equal('giver');
					expect(releaseOf(p.stores[K], p.id)?.role).to.equal('taker');
					expect(
						broadcastsOf(p, K, txid),
						'taker broadcasts once'
					).to.have.length(1);
					expect(
						broadcastsOf(p, G, txid),
						'giver broadcasts once'
					).to.have.length(1);
					const tx = Transaction.fromBuffer(broadcastsOf(p, K, txid)[0]);
					expect(tx.getId()).to.equal(txid);
					expectParentKeySpend(p, tx);
					expect(
						broadcastsOf(p, G, txid)[0].equals(broadcastsOf(p, K, txid)[0])
					).to.equal(true);
				});

		it('F1. the 4b fence text is gone from src and docs', () => {
			expect(filesContaining(REPO_DIR + '/src', FENCE_4B_TEXT)).to.deep.equal(
				[]
			);
			expect(filesContaining(REPO_DIR + '/docs', FENCE_4B_TEXT)).to.deep.equal(
				[]
			);
		});
	});

	describe('F2. the taker never signs first', () => {
		it('F2. a taker tx_signatures while the giver is securing fails the giver with T.takerFirst; both withdraw and nothing is released', async () => {
			const p = await fundingPair(s, 'plain');
			const c = capture(p);
			const at = await toPhase(p, 'P7a', 0);
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			expect(attemptOf(p.managers[G], p.id)?.state).to.equal('securing');
			p.link.inject(
				K,
				MessageType.TX_SIGNATURES,
				forgedTxSignatures(p.channelId, candidateHash(c.fundings[G]!))
			);
			await p.settle();
			await at.release();
			expect(abortsFrom(p, G)[0], 'giver text').to.equal(F.takerFirst);
			for (const i of [G, K]) {
				expect(kindsOf(p, i), 'side ' + i).to.not.include(
					'conversion-released'
				);
				expect(
					attemptEvents(p.stores[i], p.id).map((e) => e.kind),
					'side ' + i + ' withdrawn'
				).to.include('conversion-withdrawn');
			}
			expect(abandoned(p, G)).to.deep.equal([F.takerFirst]);
		});

		it("F2b. a taker tx_signatures during the giver's gated signConversionFunding is held and fails the giver with T.takerFirst before any release (S1, V2-S1)", async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const g = gate();
			p.hosts[G].fundingSigner = async (
				_c,
				_d,
				unsigned,
				indices,
				prevouts
			): Promise<Buffer[][]> => {
				await g.wait;
				return stubCoinWitnesses(unsigned, indices, prevouts);
			};
			await startFunding(p, 0);
			expect(
				p.hosts[G].calls('signConversionFunding'),
				'host asked'
			).to.have.length(1);
			p.link.inject(
				K,
				MessageType.TX_SIGNATURES,
				forgedTxSignatures(
					p.channelId,
					internalHash(candidateTxidOf(p.stores[G], p.id))
				)
			);
			await p.settle();
			expect(abortsFrom(p, G), 'held, not judged yet').to.deep.equal([]);
			g.open();
			await p.settle();
			expect(abortsFrom(p, G)[0]).to.equal(F.takerFirst);
			expect(txSignaturesFrom(p, G), 'no packet left').to.deep.equal([]);
			for (const i of [G, K]) {
				expect(kindsOf(p, i)).to.not.include('conversion-released');
				expect(kindsOf(p, i)).to.include('conversion-dropped');
			}
		});
	});

	describe('F2c. a held tx_abort behind a held taker packet (diff review N2)', () => {
		it("F2c. a taker tx_signatures, then a tx_abort, during the giver's gated host call: the held tx_abort is taken by peerAbort and the giver sends no T.takerFirst", async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const g = gate();
			p.hosts[G].fundingSigner = async (
				_c,
				_d,
				unsigned,
				indices,
				prevouts
			): Promise<Buffer[][]> => {
				await g.wait;
				return stubCoinWitnesses(unsigned, indices, prevouts);
			};
			await startFunding(p, 0);
			const mark = p.link.sent.length;
			p.link.inject(
				K,
				MessageType.TX_SIGNATURES,
				forgedTxSignatures(
					p.channelId,
					internalHash(candidateTxidOf(p.stores[G], p.id))
				)
			);
			p.link.inject(
				K,
				MessageType.TX_ABORT,
				txAbort(p.channelId, 'taker leaves')
			);
			await p.settle();
			g.open();
			await p.settle();
			expect(abortsFrom(p, G, mark), 'the echo only').to.deep.equal([
				'taker leaves'
			]);
			expect(txSignaturesFrom(p, G)).to.deep.equal([]);
			for (const i of [G, K])
				expect(kindsOf(p, i)).to.not.include('conversion-released');
		});
	});

	describe('F2d. a held tx_abort behind a different held giver packet at the taker (section 2)', () => {
		it("F2d. a different giver tx_signatures, then a tx_abort, during the taker's gated host call: the held tx_abort is taken by peerAbort and the taker sends no UNEXPECTED", async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const g = gate();
			p.hosts[K].fundingSigner = async (): Promise<Buffer[][]> => {
				await g.wait;
				return [];
			};
			await startFunding(p, 0);
			expect(
				p.hosts[K].calls('signConversionFunding'),
				'the taker host asked'
			).to.have.length(1);
			const packet = txSignaturesFrom(p, G)[0].payload;
			const mark = p.link.sent.length;
			p.link.inject(G, MessageType.TX_SIGNATURES, flippedPartial(packet));
			p.link.inject(
				G,
				MessageType.TX_ABORT,
				txAbort(p.channelId, 'giver leaves')
			);
			await p.settle();
			g.open();
			await p.settle();
			expect(abortsFrom(p, K, mark), 'the echo only').to.deep.equal([
				'giver leaves'
			]);
			expect(txSignaturesFrom(p, K)).to.deep.equal([]);
			expect(kindsOf(p, K)).to.not.include('conversion-released');
		});
	});

	describe('F3 and F4. the taker holds the giver packet', () => {
		/** Gate the taker's retain, so it stays `securing` while the giver releases. */
		function holdTakerRetain(p: IConversionPair, K: 0 | 1): () => void {
			const g = gate();
			const retain = p.hosts[K].retainExits;
			p.hosts[K].retainExits = (ctx, views, exact): unknown =>
				g.wait.then(() => retain(ctx, views, exact));
			return () => g.open();
		}

		it('F3. a giver packet that reaches a securing taker is held, then used once the taker is secured', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const open = holdTakerRetain(p, K);
			await startFunding(p, 0);
			const sent = txSignaturesFrom(p, G);
			expect(sent, 'the giver released and sent').to.have.length(1);
			const a = attemptOf(p.managers[K], p.id) as unknown as {
				state: string;
				giverFunding?: Buffer;
			};
			expect(a.state).to.equal('securing');
			expect(
				Buffer.from(a.giverFunding ?? []).equals(sent[0].payload),
				'kept'
			).to.equal(true);
			open();
			await p.settle();
			expect(kindsOf(p, K)).to.deep.equal(TAKER_DONE);
			expect(kindsOf(p, G)).to.deep.equal(GIVER_DONE);
		});

		for (const phase of ['P1', 'P4'] as const)
			it(`F3. a giver packet in ${
				phase === 'P1' ? 'agreed' : 'constructing'
			} fails the taker with UNEXPECTED (unchanged from 4b, N7)`, async () => {
				const p = await fundingPair(s, 'plain');
				const at = await toPhase(p, phase, 0);
				const G = giverSide(p);
				const K = (1 - G) as 0 | 1;
				const mark = p.link.sent.length;
				p.link.inject(
					G,
					MessageType.TX_SIGNATURES,
					forgedTxSignatures(p.channelId, randomBytes(32))
				);
				await p.settle();
				// A host call of the phase may hold the message in the queue.
				await at.release();
				expect(abortsFrom(p, K, mark)[0]).to.equal(R.unexpected);
			});

		it('F4. an identical second giver packet is dropped and the taker still releases', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const open = holdTakerRetain(p, K);
			await startFunding(p, 0);
			expect(txSignaturesFrom(p, G), 'the giver sent').to.have.length(1);
			const packet = txSignaturesFrom(p, G)[0].payload;
			p.link.inject(G, MessageType.TX_SIGNATURES, packet);
			await p.settle();
			expect(abortsFrom(p, K), 'nothing ended').to.deep.equal([]);
			open();
			await p.settle();
			expect(kindsOf(p, K)).to.deep.equal(TAKER_DONE);
			expect(txSignaturesFrom(p, K)).to.have.length(1);
		});

		it('F4. a different second giver packet fails the taker with UNEXPECTED; the released giver records conversion-unanswered', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const open = holdTakerRetain(p, K);
			await startFunding(p, 0);
			expect(txSignaturesFrom(p, G), 'the giver sent').to.have.length(1);
			const packet = txSignaturesFrom(p, G)[0].payload;
			p.link.inject(G, MessageType.TX_SIGNATURES, flippedPartial(packet));
			await p.settle();
			open();
			await p.settle();
			expect(abortsFrom(p, K)[0]).to.equal(R.unexpected);
			expect(kindsOf(p, K)).to.not.include('conversion-released');
			expect(kindsOf(p, G)).to.deep.equal([
				'conversion-exits',
				'funding-reserved',
				'conversion-released',
				'conversion-unanswered'
			]);
			expect(p.errors[G].filter((e) => e === F.unanswered)).to.have.length(1);
		});
	});

	describe('F5. layout check 14: the giver contributes a wallet input', () => {
		/** The stub layout with the giver's coin and change taken out. */
		function withoutGiverInput(p: IConversionPair): void {
			for (const h of p.hosts)
				h.describe = (ctx, _proposals, bitcoin): unknown => {
					const d = stubConversionDescription(ctx, h.termsFor(ctx), bitcoin);
					return {
						...d,
						inputs: d.inputs.filter((i) => i.isShared),
						outputs: d.outputs.filter((o) => o.kind !== 'change')
					};
				};
		}
		for (const kind of ['plain', 'asset'] as const) {
			const direction = kind === 'plain' ? 'to an asset' : 'to bitcoin';
			it(`F5. ${direction}: a layout with no input of the giver is refused at both sides with T.giverInput before any layout_ack`, async () => {
				const p = await fundingPair(s, kind);
				withoutGiverInput(p);
				const G = giverSide(p);
				const byGiver = (fee: string): { opener: string; acceptor: string } =>
					p.opener === G
						? { opener: fee, acceptor: '0' }
						: { opener: '0', acceptor: fee };
				// To an asset the giver then pays the fee from its channel balance.
				await startFunding(
					p,
					0,
					kind === 'plain'
						? { contributions: byGiver(String(-STUB_FEE_SATS)) }
						: {}
				);
				expect(
					p.link.sent.filter((m) => m.name === 'asset_splice:4'),
					'no layout_ack'
				).to.deep.equal([]);
				const texts = p.link.sent
					.filter((m) => m.name === 'TX_ABORT')
					.map(abortText);
				expect(texts[0], 'the first tx_abort').to.equal(F.giverInput);
				for (const i of [0, 1] as const)
					expect(abandoned(p, i), 'side ' + i).to.deep.equal([F.giverInput]);
			});

			it(`F5. ${direction}: the stub layout, with the giver's coin, is accepted and released`, async () => {
				const p = await fundingPair(s, kind);
				await startFunding(p, 0);
				expect(
					p.link.sent
						.filter((m) => m.name === 'asset_splice:4')
						.map((m) => m.from)
						.sort()
				).to.deep.equal([0, 1]);
				expect(p.link.sent.filter((m) => m.name === 'TX_ABORT')).to.deep.equal(
					[]
				);
				for (const i of [0, 1] as const)
					expect(kindsOf(p, i), 'side ' + i).to.include('conversion-released');
			});
		}
	});

	describe('F6. the agreement expires during the funding step', () => {
		const DAY = 86_400;
		const termsFor = (): { expiresAt: number } => ({
			expiresAt: Math.floor(Date.now() / 1000) + DAY
		});
		const expire = (clock: sinon.SinonFakeTimers): void =>
			clock.setSystemTime(Date.now() + 2 * DAY * 1000);

		it('F6. at the giver before its reservation (two coins, during its unspent check): tx_abort with the expiry text, no funding-reserved and no host call', async () => {
			const p = await fundingPair(s, 'plain');
			for (const h of p.hosts)
				h.describe = (ctx, _proposals, bitcoin): unknown =>
					stubTwoCoinDescription(ctx, h.termsFor(ctx), bitcoin);
			const G = giverSide(p);
			const clock = fakeClock();
			// The giver checks the taker's coin; the agreement expires meanwhile,
			// so its recheck after the pass fails before `reserve`.
			p.verifiers[G] = async (): Promise<'unspent'> => {
				if (attemptOf(p.managers[G], p.id)?.state === 'secured') expire(clock);
				return 'unspent';
			};
			await startFunding(p, 0, termsFor());
			await drive(p, clock, 2000);
			expect(abortsFrom(p, G)[0]).to.equal(R.expired);
			expect(kindsOf(p, G)).to.include('conversion-exits');
			expect(kindsOf(p, G)).to.not.include('funding-reserved');
			expect(p.hosts[G].calls('signConversionFunding')).to.have.length(0);
			for (const i of [0, 1] as const)
				expect(kindsOf(p, i)).to.not.include('conversion-released');
		});

		it('F6. at the giver after its host answered: tx_abort with the expiry text after funding-reserved, and the 4b end', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const clock = fakeClock();
			const g = gate();
			p.hosts[G].fundingSigner = async (
				_c,
				_d,
				unsigned,
				indices,
				prevouts
			): Promise<Buffer[][]> => {
				await g.wait;
				return stubCoinWitnesses(unsigned, indices, prevouts);
			};
			await startFunding(p, 0, termsFor());
			await drive(p, clock, 500);
			expect(p.hosts[G].calls('signConversionFunding')).to.have.length(1);
			expire(clock);
			g.open();
			await drive(p, clock, 2000);
			expect(abortsFrom(p, G)[0]).to.equal(R.expired);
			expect(kindsOf(p, G).slice(0, 3)).to.deep.equal([
				'conversion-exits',
				'funding-reserved',
				'conversion-dropped'
			]);
			expect(kindsOf(p, K).slice(0, 2)).to.deep.equal([
				'conversion-exits',
				'conversion-dropped'
			]);
			expect(txSignaturesFrom(p, G)).to.deep.equal([]);
		});

		it('F6. at the taker after its unspent check: tx_abort with the expiry text; the released giver records conversion-unanswered', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const clock = fakeClock();
			p.verifiers[K] = async (): Promise<'unspent'> => {
				if (attemptOf(p.managers[K], p.id)?.state === 'secured') expire(clock);
				return 'unspent';
			};
			await startFunding(p, 0, termsFor());
			await drive(p, clock, 2000);
			expect(abortsFrom(p, K)[0]).to.equal(R.expired);
			expect(p.hosts[K].calls('signConversionFunding')).to.have.length(0);
			expect(kindsOf(p, K)).to.not.include('conversion-released');
			expect(kindsOf(p, G)).to.include('conversion-unanswered');
		});

		it('F6. at the taker after its host answered: tx_abort with the expiry text; the released giver records conversion-unanswered', async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const clock = fakeClock();
			const g = gate();
			p.hosts[K].fundingSigner = async (): Promise<Buffer[][]> => {
				await g.wait;
				return [];
			};
			await startFunding(p, 0, termsFor());
			await drive(p, clock, 500);
			expect(p.hosts[K].calls('signConversionFunding')).to.have.length(1);
			expire(clock);
			g.open();
			await drive(p, clock, 2000);
			expect(abortsFrom(p, K)[0]).to.equal(R.expired);
			expect(txSignaturesFrom(p, K)).to.deep.equal([]);
			expect(kindsOf(p, K)).to.not.include('conversion-released');
			expect(kindsOf(p, G)).to.include('conversion-unanswered');
		});
	});

	describe('F7. a held tx_abort at the hand-off', () => {
		it("F7. a taker tx_abort during the giver's gated host call means no release, one echo, and the 4b end at both sides (S1, V2-S1)", async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const g = gate();
			p.hosts[G].fundingSigner = async (
				_c,
				_d,
				unsigned,
				indices,
				prevouts
			): Promise<Buffer[][]> => {
				await g.wait;
				return stubCoinWitnesses(unsigned, indices, prevouts);
			};
			await startFunding(p, 0);
			const mark = p.link.sent.length;
			p.link.inject(
				K,
				MessageType.TX_ABORT,
				txAbort(p.channelId, 'taker leaves')
			);
			await p.settle();
			expect(abortsFrom(p, G, mark), 'held until the hand-off').to.deep.equal(
				[]
			);
			g.open();
			await p.settle();
			expect(abortsFrom(p, G, mark), 'one echo').to.deep.equal([
				'taker leaves'
			]);
			expect(txSignaturesFrom(p, G)).to.deep.equal([]);
			expect(kindsOf(p, G).slice(0, 3)).to.deep.equal([
				'conversion-exits',
				'funding-reserved',
				'conversion-dropped'
			]);
			expect(kindsOf(p, K).slice(0, 2)).to.deep.equal([
				'conversion-exits',
				'conversion-dropped'
			]);
			for (const i of [G, K]) {
				expect(
					attemptEvents(p.stores[i], p.id)
						.map((e) => e.kind)
						.slice(-1),
					'side ' + i + ' withdrawn'
				).to.deep.equal(['conversion-withdrawn']);
				expect(abandoned(p, i), 'side ' + i + ' told').to.have.length(1);
			}
		});
	});

	describe('F7c. a held tx_abort at a failed funding step (diff review S2)', () => {
		it("F7c. a taker tx_abort during the giver's gated host call that then declines: no release, the tx_abort echoed once by peerAbort, and the 4b end at both sides (section 2)", async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const g = gate();
			p.hosts[G].fundingSigner = async (): Promise<never> => {
				await g.wait;
				throw new Error('The stub host declines after its gate');
			};
			await startFunding(p, 0);
			const mark = p.link.sent.length;
			p.link.inject(
				K,
				MessageType.TX_ABORT,
				txAbort(p.channelId, 'taker leaves')
			);
			await p.settle();
			expect(abortsFrom(p, G, mark), 'held').to.deep.equal([]);
			g.open();
			await p.settle();
			expect(abortsFrom(p, G, mark), 'one echo').to.deep.equal([
				'taker leaves'
			]);
			expect(txSignaturesFrom(p, G)).to.deep.equal([]);
			expect(kindsOf(p, G).slice(0, 3)).to.deep.equal([
				'conversion-exits',
				'funding-reserved',
				'conversion-dropped'
			]);
			expect(kindsOf(p, K).slice(0, 2)).to.deep.equal([
				'conversion-exits',
				'conversion-dropped'
			]);
			for (const i of [G, K]) {
				expect(
					attemptEvents(p.stores[i], p.id)
						.map((e) => e.kind)
						.slice(-1),
					'side ' + i + ' withdrawn'
				).to.deep.equal(['conversion-withdrawn']);
				expect(abandoned(p, i), 'side ' + i + ' told').to.have.length(1);
			}
		});
	});

	describe('F7b. the funding deadline (V2-S7)', () => {
		/** The taker's host answers `ms` after it is asked. */
		function slowTaker(p: IConversionPair, K: 0 | 1, ms: number): void {
			p.hosts[K].fundingSigner = (): Promise<Buffer[][]> =>
				new Promise((done) => setTimeout(() => done([]), ms));
		}

		it('F7b. a giver packet 60 s late and a taker host answering just under its bound still release, with quiescenceTimeoutMs at 5 s', async () => {
			const p = await fundingPair(s, 'plain', { quiescenceTimeoutMs: 5000 });
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const clock = fakeClock();
			slowTaker(p, K, 14_900);
			p.link.hold({ from: G, name: 'TX_SIGNATURES' });
			await startFunding(p, 0);
			await drive(p, clock, 60_000, 1000);
			expect(kindsOf(p, G)).to.include('conversion-released');
			// The hold rule is not `once`: clear it, or the released packet is
			// held again on its way out.
			p.link.clearRules();
			p.link.release();
			await drive(p, clock, 16_000, 100);
			expect(kindsOf(p, K)).to.deep.equal(TAKER_DONE);
			expect(abortsFrom(p, K)).to.deep.equal([]);
		});

		it("F7b. a giver packet 70 s late and a taker host answering at 14.9 s pass the taker's 84 s bound: TIMED_OUT before any taker release", async () => {
			const p = await fundingPair(s, 'plain');
			const G = giverSide(p);
			const K = (1 - G) as 0 | 1;
			const clock = fakeClock();
			slowTaker(p, K, 14_900);
			p.link.hold({ from: G, name: 'TX_SIGNATURES' });
			await startFunding(p, 0);
			await drive(p, clock, 70_000, 1000);
			// The hold rule is not `once`: clear it, or the released packet is
			// held again on its way out.
			p.link.clearRules();
			p.link.release();
			await drive(p, clock, 16_000, 100);
			// The taker got the packet and began its own step (its host was
			// asked), so the deadline, not a missing packet, ended it.
			expect(
				p.link.delivered.filter(
					(m) => m.from === G && m.name === 'TX_SIGNATURES'
				),
				'the giver packet reached the taker'
			).to.have.length(1);
			expect(
				p.hosts[K].calls('signConversionFunding'),
				'taker host asked'
			).to.have.length(1);
			expect(abortsFrom(p, K)[0]).to.equal(R.timedOut);
			expect(kindsOf(p, K)).to.not.include('conversion-released');
			expect(txSignaturesFrom(p, K)).to.deep.equal([]);
			expect(kindsOf(p, G)).to.include('conversion-unanswered');
		});
	});
});
