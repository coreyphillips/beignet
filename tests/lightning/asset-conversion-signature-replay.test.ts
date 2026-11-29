/**
 * #2151 Step 4c1, contract section 15.5: reconnect and restart after a
 * release (sections 8.3 and 11). P1 to P6, P1 to P5 on the three pairs
 * (M3): a plain pair at rounds 0 (the opening-era branch), a plain pair at
 * rounds 1 (the plain update branch) and an asset pair (the asset branch).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { randomBytes } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import {
	decodeChannelReestablishMessage,
	encodeChannelReestablishMessage
} from '../../src/lightning/message/channel-reestablish';
import { scratch } from './helpers/channel-type-pairs';
import { attemptEvents } from './helpers/conversion-attempts';
import {
	PAIR_HEIGHT,
	stubCoinWitnesses,
	type IConversionPair,
	type IWireMessage
} from './helpers/conversion-managers';
import { abortsFrom, gate } from './helpers/conversion-signing';
import {
	broadcastsOf,
	candidateTxidOf,
	FUNDING_TEXTS as F,
	fundingPair,
	giverSide,
	internalHash,
	kindsOf,
	MessageType,
	releasedEntry,
	startFunding,
	THREE_PAIRS,
	txSignaturesFrom,
	warningsFrom
} from './helpers/conversion-funding';

const isReestablish =
	(from: 0 | 1) =>
	(m: IWireMessage): boolean =>
		m.from === from && m.type === MessageType.CHANNEL_REESTABLISH;
const decode = (
	m: IWireMessage
): ReturnType<typeof decodeChannelReestablishMessage> =>
	decodeChannelReestablishMessage(m.payload, { finalTaproot: true });
const connected = (p: IConversionPair, i: 0 | 1): boolean =>
	(
		p.managers[i] as unknown as {
			finalTransport: { connected(id: string): boolean };
		}
	).finalTransport.connected(p.id);
/** Let the reestablish and its follow-ups run. */
async function settleLong(p: IConversionPair): Promise<void> {
	for (let i = 0; i < 20; i++) {
		await new Promise((r) => setImmediate(r));
		await p.settle();
	}
}

interface ICut {
	p: IConversionPair;
	G: 0 | 1;
	K: 0 | 1;
	txid: string;
	/** The taker's packet, which the cut lost. */
	takerPacket: Buffer;
}

describe('Asset conversion signature replay (#2151 Step 4c1, 15.5)', function () {
	this.timeout(180000);
	const s = scratch('conversion-replay-');
	after(() => s.release());
	afterEach(() => sinon.restore());

	/** Both release; the link is cut at the taker's packet, so the giver has no conversion-funded. */
	async function cutAtTakerPacket(
		kind: 'plain' | 'asset',
		options: Parameters<typeof fundingPair>[2]
	): Promise<ICut> {
		const p = await fundingPair(s, kind, options);
		const G = giverSide(p);
		const K = (1 - G) as 0 | 1;
		p.link.cutAt({ from: K, name: 'TX_SIGNATURES' });
		await startFunding(p, 0);
		expect(p.link.connected, 'cut').to.equal(false);
		expect(kindsOf(p, K), 'the taker released').to.include(
			'conversion-released'
		);
		expect(kindsOf(p, G)).to.not.include('conversion-funded');
		const takerPacket = p.link.dropped.find(
			(m) => m.from === K && m.name === 'TX_SIGNATURES'
		)!.payload;
		return { p, G, K, txid: candidateTxidOf(p.stores[G], p.id), takerPacket };
	}

	for (const pair of THREE_PAIRS) {
		describe(`on the ${pair.label} pair`, () => {
			it(`P1 (${pair.label}). the giver names the candidate with no nonce entry for it; the taker resends its packet byte for byte; the giver records conversion-funded and broadcasts once; both establish`, async () => {
				const { p, G, K, txid, takerPacket } = await cutAtTakerPacket(
					pair.kind,
					pair.options
				);
				const mark = p.link.sent.length;
				await p.reconnect();
				await settleLong(p);
				const ours = p.link.sent.slice(mark).filter(isReestablish(G));
				expect(ours, 'one reestablish').to.have.length(1);
				const msg = decode(ours[0]);
				expect(
					msg.nextFundingTxid?.equals(internalHash(txid)),
					'names the candidate'
				).to.equal(true);
				expect(msg.nextFundingRetransmitFlags ?? 0).to.equal(0);
				expect(
					(msg.nextLocalNonces ?? []).some((e) =>
						e.fundingTxid.equals(internalHash(txid))
					),
					'no nonce entry for the candidate'
				).to.equal(false);
				const resent = txSignaturesFrom(p, K, mark);
				expect(resent, 'resent once').to.have.length(1);
				expect(resent[0].payload.equals(takerPacket), 'byte for byte').to.equal(
					true
				);
				expect(kindsOf(p, G).slice(-1)).to.deep.equal(['conversion-funded']);
				expect(
					broadcastsOf(p, G, txid),
					'the giver broadcasts once'
				).to.have.length(1);
				for (const i of [G, K])
					expect(connected(p, i), 'established ' + i).to.equal(true);
			});

			it(`P2 (${pair.label}). a taker that dropped its retained candidate answers T.unknownCandidate; the giver records conversion-unanswered and echoes; the taker drops the echo; both establish, and a second reconnect repeats it (V2-S2)`, async () => {
				const p = await fundingPair(s, pair.kind, pair.options);
				const G = giverSide(p);
				const K = (1 - G) as 0 | 1;
				const g = gate();
				// The taker's host never answers before the cut, so the taker ends by
				// 4b's rule at the disconnect and drops its retained candidate.
				p.hosts[K].fundingSigner = async (): Promise<Buffer[][]> => {
					await g.wait;
					return [];
				};
				await startFunding(p, 0);
				expect(kindsOf(p, G)).to.include('conversion-released');
				p.disconnect();
				await p.settle();
				expect(kindsOf(p, K)).to.include('conversion-dropped');
				for (const round of [1, 2]) {
					const mark = p.link.sent.length;
					const errors = p.errors[K].length;
					if (round === 2) p.disconnect();
					await p.reconnect();
					await settleLong(p);
					expect(
						abortsFrom(p, K, mark),
						'round ' + round + ' taker'
					).to.deep.equal([F.unknownCandidate]);
					expect(
						abortsFrom(p, G, mark),
						'round ' + round + ' echo'
					).to.deep.equal([F.unknownCandidate]);
					expect(
						p.errors[K].slice(errors),
						'the taker drops the echo'
					).to.deep.equal([]);
					for (const i of [G, K])
						expect(connected(p, i), 'established ' + i).to.equal(true);
				}
				expect(
					kindsOf(p, G).filter((k) => k === 'conversion-unanswered')
				).to.have.length(1);
			});

			it(`P4 (${pair.label}). a next_funding_txid the conversion takes, with retransmit flag 1, is refused with T.retransmit`, async () => {
				const { p, G, K, txid } = await cutAtTakerPacket(
					pair.kind,
					pair.options
				);
				p.link.drop(isReestablish(G), true);
				const mark = p.link.sent.length;
				await p.reconnect();
				const ours = p.link.dropped.filter(isReestablish(G)).at(-1)!;
				const msg = decode(ours);
				p.managers[K].handleMessage(
					p.nodeIds[G],
					MessageType.CHANNEL_REESTABLISH,
					encodeChannelReestablishMessage({
						...msg,
						nextFundingTxid: internalHash(txid),
						nextFundingRetransmitFlags: 1
					})
				);
				await settleLong(p);
				expect(warningsFrom(p, K, mark)).to.deep.equal([F.retransmit]);
			});

			it(`P5 (${pair.label}). an unknown next_funding_txid on a generation 6 channel with 463 gets T.unknownCandidate, and the connection establishes (M4 option a)`, async () => {
				const p = await fundingPair(s, pair.kind, pair.options);
				p.disconnect();
				await p.settle();
				p.link.drop(isReestablish(0), true);
				const mark = p.link.sent.length;
				await p.reconnect();
				const ours = p.link.dropped.filter(isReestablish(0)).at(-1)!;
				p.managers[1].handleMessage(
					p.nodeIds[0],
					MessageType.CHANNEL_REESTABLISH,
					encodeChannelReestablishMessage({
						...decode(ours),
						nextFundingTxid: randomBytes(32),
						nextFundingRetransmitFlags: 0
					})
				);
				await settleLong(p);
				expect(abortsFrom(p, 1, mark)).to.deep.equal([F.unknownCandidate]);
				expect(connected(p, 1)).to.equal(true);
			});
		});
	}

	describe('P5. a next_funding_txid the plain and asset validators know keeps its base text and outcome (V2-S5)', () => {
		// Green on the base, which never strips, and green with the code: the
		// conversion's hook must pass each of these to its validator
		// unchanged. A plain splice runs on the pair's connection, as 4b's
		// B18 does; side 0's reestablish is held and delivered to side 1
		// naming the txid of the case.
		const ARTIFACT = 'Waiting for final channel_reestablish';
		const splice = (p: IConversionPair): void => {
			p.managers[0].startFinalSplice(p.channelId, {
				// Within the fee budget: with no output, the whole delta is fee.
				localDelta: '-1000',
				feeBudget: '2000',
				feerate: 1000,
				locktime: PAIR_HEIGHT,
				inputs: [],
				outputs: []
			} as unknown as Parameters<ChannelManager['startFinalSplice']>[1]);
		};
		interface ISpliceAttemptView {
			aborted?: unknown;
			candidate?: { funding: { fundingTxHex: string } };
		}
		const latest = (p: IConversionPair, i: 0 | 1): ISpliceAttemptView =>
			(
				p.stores[i].loadFinalSpliceAttempts(
					p.id
				) as unknown as ISpliceAttemptView[]
			).at(-1)!;
		/** Reconnect, handing side 1 side 0's reestablish with `name` as its next_funding_txid. */
		async function reconnectNaming(
			p: IConversionPair,
			name: (natural: ReturnType<typeof decode>) => Buffer
		): Promise<{ errors: string[]; aborts: string[] }> {
			p.link.clearRules();
			p.link.held.splice(0);
			p.disconnect();
			await p.settle();
			p.link.drop(isReestablish(0), true);
			const mark = p.link.sent.length;
			const errors = p.errors[1].length;
			await p.reconnect();
			const natural = decode(p.link.dropped.filter(isReestablish(0)).at(-1)!);
			p.managers[1].handleMessage(
				p.nodeIds[0],
				MessageType.CHANNEL_REESTABLISH,
				encodeChannelReestablishMessage({
					...natural,
					nextFundingTxid: name(natural),
					nextFundingRetransmitFlags: natural.nextFundingRetransmitFlags ?? 0
				})
			);
			await settleLong(p);
			return {
				errors: p.errors[1].slice(errors).filter((e) => e !== ARTIFACT),
				aborts: [...abortsFrom(p, 0, mark), ...abortsFrom(p, 1, mark)]
			};
		}

		for (const rounds of [0, 1])
			describe(`on a plain pair at rounds ${rounds}`, () => {
				it(`P5 (rounds ${rounds}). an unsigned plain splice in construction, named by the session's agreed txid: accepted, not retired, nothing aborted`, async () => {
					const p = await fundingPair(s, 'plain', { rounds });
					p.link.hold('COMMITMENT_SIGNED');
					splice(p);
					await p.settle();
					expect(latest(p, 1).candidate, 'unsigned').to.equal(undefined);
					const r = await reconnectNaming(p, (n) => n.nextFundingTxid!);
					expect(r.errors).to.deep.equal([
						'Splice requires an authenticated peer and negotiated features'
					]);
					expect(r.errors).to.not.include(
						'Peer discarded unsigned splice on reconnect'
					);
					expect(r.aborts).to.deep.equal([]);
					expect(latest(p, 1).aborted, 'not retired').to.equal(undefined);
					for (const i of [0, 1] as const)
						expect(connected(p, i)).to.equal(true);
				});

				it(`P5 (rounds ${rounds}). a plain splice candidate named by our own commitment_signed: accepted, nothing aborted`, async () => {
					const p = await fundingPair(s, 'plain', { rounds });
					p.link.hold({ from: 0, name: 'COMMITMENT_SIGNED' });
					splice(p);
					await p.settle();
					const r = await reconnectNaming(p, (n) => n.nextFundingTxid!);
					expect(r.errors).to.deep.equal([
						'Splice requires an authenticated peer and negotiated features'
					]);
					expect(r.aborts).to.deep.equal([]);
					expect(latest(p, 1).aborted).to.equal(undefined);
					for (const i of [0, 1] as const)
						expect(connected(p, i)).to.equal(true);
				});

				for (const named of ['its own candidate', 'another txid'] as const)
					it(`P5 (rounds ${rounds}). an aborted latest plain attempt, named by ${named}: refused with the base text, and no conversion tx_abort`, async () => {
						const p = await fundingPair(s, 'plain', { rounds });
						splice(p);
						await settleLong(p);
						const a = latest(p, 1);
						expect(a.aborted, 'the latest attempt is aborted').to.not.equal(
							undefined
						);
						expect(a.candidate, 'with a candidate').to.not.equal(undefined);
						const txid =
							named === 'its own candidate'
								? Transaction.fromHex(
										a.candidate!.funding.fundingTxHex
								  ).getHash()
								: randomBytes(32);
						const r = await reconnectNaming(p, () => txid);
						expect(r.errors).to.deep.equal([
							'Peer retained an unknown splice candidate'
						]);
						expect(r.aborts).to.deep.equal([]);
						expect(connected(p, 1)).to.equal(false);
					});
			});

		it('P5 (asset, proposed). a planted construction-start of the asset splice scope, named by its txid: the asset validator accepts it unchanged', async () => {
			const p = await fundingPair(s, 'asset');
			const store = p.stores[1];
			const txid = randomBytes(32).toString('hex');
			// The asset reconnect validator compares next_funding_txid with the
			// last construction-start ever written, also of an adopted splice
			// (asset-splice-reestablish.ts:109-118, 332-337); a planted one is
			// that start for this check.
			store.appendAssetSpliceEvent(p.id, store.readAssetSpliceJournal(p.id), {
				kind: 'construction-start',
				attempt: randomBytes(32).toString('hex'),
				finalDigest: randomBytes(32).toString('hex'),
				txid,
				initiator: false,
				localComplete: '',
				terms: { feerate: 1000, localFeeBudget: '0', dust: '354' }
			});
			const r = await reconnectNaming(p, () =>
				Buffer.from(txid, 'hex').reverse()
			);
			expect(r.errors).to.not.include(
				'Asset reconnect announced an unknown funding'
			);
			expect(r.aborts).to.deep.equal([]);
			expect(connected(p, 1)).to.equal(true);
		});
	});

	it('P1 (asset pair). a peer next_local_nonces entry naming the candidate is stripped, so the asset validator accepts the reestablish (V2-N11)', async () => {
		const { p, G, K, txid } = await cutAtTakerPacket('asset', {});
		p.link.drop(isReestablish(G), true);
		const errors = p.errors[K].length;
		await p.reconnect();
		const msg = decode(p.link.dropped.filter(isReestablish(G)).at(-1)!);
		p.managers[K].handleMessage(
			p.nodeIds[G],
			MessageType.CHANNEL_REESTABLISH,
			encodeChannelReestablishMessage({
				...msg,
				nextFundingTxid: internalHash(txid),
				nextFundingRetransmitFlags: 0,
				nextLocalNonces: [
					...(msg.nextLocalNonces ?? []),
					{ fundingTxid: internalHash(txid), nonce: randomBytes(66) }
				]
			})
		);
		await settleLong(p);
		expect(p.errors[K].slice(errors)).to.not.include(
			'Asset reconnect verification funding set differs'
		);
		expect(connected(p, K)).to.equal(true);
		expect(
			txSignaturesFrom(p, K).length,
			'the packet is replayed'
		).to.be.greaterThan(1);
	});

	for (const [branch, kind, options] of [
		['', 'plain', { rounds: 1 }],
		[' on the asset branch (#2151 Step 4c2, 8)', 'asset', {}]
	] as const)
		it(`P1b. the giver channel_reestablish delivered twice, byte for byte: one replay, no error, both connected (11.2, V2-N1, diff review S3)${branch}`, async () => {
			const { p, G, K, takerPacket } = await cutAtTakerPacket(kind, options);
			p.link.drop(isReestablish(G), true);
			const mark = p.link.sent.length;
			const errors = p.errors[K].length;
			await p.reconnect();
			const ours = p.link.dropped.filter(isReestablish(G)).at(-1)!.payload;
			for (let n = 0; n < 2; n++) {
				p.managers[K].handleMessage(
					p.nodeIds[G],
					MessageType.CHANNEL_REESTABLISH,
					Buffer.from(ours)
				);
				await settleLong(p);
			}
			expect(
				txSignaturesFrom(p, K, mark).map((m) => m.payload.toString('hex')),
				'one replay'
			).to.deep.equal([takerPacket.toString('hex')]);
			expect(
				p.errors[K].slice(errors).filter(
					(e) => e !== 'Waiting for final channel_reestablish'
				),
				'no error'
			).to.deep.equal([]);
			for (const i of [G, K])
				expect(connected(p, i), 'established ' + i).to.equal(true);
		});

	it('P2b. a disconnect at P7a with the taker never retained: the taker answers T.unknownCandidate, the giver records conversion-unanswered, both establish (M4)', async () => {
		const p = await fundingPair(s, 'plain');
		const G = giverSide(p);
		const K = (1 - G) as 0 | 1;
		const g = gate();
		const retain = p.hosts[K].retainExits;
		p.hosts[K].retainExits = (ctx, views, exact): unknown =>
			g.wait.then(() => retain(ctx, views, exact));
		await startFunding(p, 0);
		expect(kindsOf(p, G)).to.include('conversion-released');
		p.disconnect();
		await p.settle();
		g.open();
		await p.settle();
		expect(kindsOf(p, K), 'never retained').to.not.include('conversion-exits');
		const mark = p.link.sent.length;
		await p.reconnect();
		await settleLong(p);
		expect(abortsFrom(p, K, mark)).to.deep.equal([F.unknownCandidate]);
		expect(kindsOf(p, G)).to.include('conversion-unanswered');
		for (const i of [G, K])
			expect(connected(p, i), 'established ' + i).to.equal(true);
	});

	it('P2c. after a restart of each side without a complete conversion host, the giver names no candidate and both establish (V2-S4)', async () => {
		const p = await fundingPair(s, 'plain');
		const G = giverSide(p);
		const K = (1 - G) as 0 | 1;
		const g = gate();
		const retain = p.hosts[K].retainExits;
		p.hosts[K].retainExits = (ctx, views, exact): unknown =>
			g.wait.then(() => retain(ctx, views, exact));
		await startFunding(p, 0);
		expect(kindsOf(p, G)).to.include('conversion-released');
		for (const i of [G, K]) p.crash(i, { conversion: false });
		const mark = p.link.sent.length;
		await p.reconnect();
		await settleLong(p);
		const ours = p.link.sent.slice(mark).filter(isReestablish(G));
		expect(ours.length).to.be.greaterThan(0);
		expect(decode(ours[0]).nextFundingTxid, 'no candidate named').to.equal(
			undefined
		);
		for (const i of [G, K])
			expect(connected(p, i), 'established ' + i).to.equal(true);
	});

	it('P3. a restart of each side after its release: the packet is replayed byte for byte, a funded candidate rebroadcast once, and the giver timer armed again', async () => {
		const { p, G, K, txid, takerPacket } = await cutAtTakerPacket('plain', {});
		p.crash(G);
		expect(
			releasedEntry(p.managers[G], p.id)?.timer,
			'the giver timer'
		).to.not.equal(undefined);
		let mark = p.link.sent.length;
		await p.reconnect();
		await settleLong(p);
		expect(
			txSignaturesFrom(p, K, mark).map((m) => m.payload.toString('hex'))
		).to.deep.equal([takerPacket.toString('hex')]);
		expect(kindsOf(p, G).slice(-1)).to.deep.equal(['conversion-funded']);
		const before = broadcastsOf(p, G, txid).length;
		p.managers[G].restoreFinalOpeningBroadcasts();
		expect(broadcastsOf(p, G, txid).length, 'rebroadcast once').to.equal(
			before + 1
		);
		// The taker restarts; the funded giver names nothing, the taker rebroadcasts its candidate.
		p.crash(K);
		mark = p.link.sent.length;
		await p.reconnect();
		await settleLong(p);
		const kb = broadcastsOf(p, K, txid).length;
		p.managers[K].restoreFinalOpeningBroadcasts();
		expect(broadcastsOf(p, K, txid).length).to.equal(kb + 1);
		for (const i of [G, K])
			expect(connected(p, i), 'established ' + i).to.equal(true);
		expect(abortsFrom(p, G, mark)).to.deep.equal([]);
	});

	it("P3b. a taker restart right after its release: restoreFinalOpeningBroadcasts rebroadcasts the release's transaction once (S7)", async () => {
		const { p, K, txid } = await cutAtTakerPacket('plain', {});
		p.crash(K);
		const before = broadcastsOf(p, K, txid).length;
		p.managers[K].restoreFinalOpeningBroadcasts();
		const after = broadcastsOf(p, K, txid);
		expect(after.length).to.equal(before + 1);
		expect(after.at(-1)!.equals(after[0])).to.equal(true);
	});

	it('P6. a restart between the signing and the release: the sweep drops and withdraws, and no witness ever left', async () => {
		const p = await fundingPair(s, 'plain');
		const G = giverSide(p);
		const store = p.stores[G] as unknown as Record<
			string,
			(...a: unknown[]) => unknown
		>;
		const release = store.releaseFinalConversionExits;
		store.releaseFinalConversionExits = (): never => {
			// The packet is in the nonce slot; the process dies before the release.
			p.crash(G, {
				afterCrash: () => (store.releaseFinalConversionExits = release)
			});
			throw new Error('process died');
		};
		p.hosts[G].fundingSigner = (_c, _d, unsigned, indices, prevouts): unknown =>
			stubCoinWitnesses(unsigned, indices, prevouts);
		await startFunding(p, 0);
		await p.reconnect();
		await settleLong(p);
		expect(kindsOf(p, G)).to.not.include('conversion-released');
		expect(kindsOf(p, G).slice(0, 3)).to.deep.equal([
			'conversion-exits',
			'funding-reserved',
			'conversion-dropped'
		]);
		expect(
			attemptEvents(p.stores[G], p.id)
				.map((e) => e.kind)
				.slice(-1)
		).to.deep.equal(['conversion-withdrawn']);
		expect(txSignaturesFrom(p, G), 'no witness left').to.deep.equal([]);
		const K = (1 - G) as 0 | 1;
		expect(kindsOf(p, K), 'the taker never released').to.not.include(
			'conversion-released'
		);
	});
});
