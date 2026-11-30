/**
 * #2151 Step 5b, contract section 5.3 with amendment v1.1 items 10 and 11
 * (5.1 and 5.2 are withdrawn by item 10; the after-window refusal is 5a's
 * U10b, asset-conversion-adopted-updates-2.test.ts, which stays): the
 * funding's tx_signatures replay stops at adoption. Once a record adopts
 * the candidate our reestablish names no next_funding_txid; a peer's
 * next_funding_txid naming the adopted candidate is taken and answered
 * with nothing (no tx_signatures, no tx_abort, no rebroadcast), before and
 * after the confirmation, while its nonce entry naming the candidate (the
 * record funding's) is kept; a retransmit request naming it keeps today's
 * refusal. The peer that names the candidate is a giver whose release has
 * no conversion-funded: the link is cut at the taker's packet, and the
 * taker's replay of it is dropped. Each case runs on both pairs.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	decodeChannelReestablishMessage,
	encodeChannelReestablishMessage
} from '../../src/lightning/message/channel-reestablish';
import { scratch } from './helpers/channel-type-pairs';
import {
	FUNDING_TEXTS as F,
	fundingPair,
	giverSide,
	internalHash,
	kindsOf,
	MessageType,
	startFunding
} from './helpers/conversion-funding';
import { never, type IWireMessage } from './helpers/conversion-managers';
import { closeOf, exitBroadcasts } from './helpers/conversion-two-exits';
import {
	adopted,
	confirmedRows,
	DIRECTION,
	LOCK_BASE_TEXTS,
	lockKinds,
	lockRunOf,
	lockSide,
	PAIRS,
	settleLong,
	warnings,
	type ILockRun
} from './helpers/conversion-lock';

const lockFrom =
	(i: 0 | 1) =>
	(m: IWireMessage): boolean =>
		m.from === i && m.type === MessageType.SPLICE_LOCKED;
const reestablishFrom =
	(i: 0 | 1) =>
	(m: IWireMessage): boolean =>
		m.from === i && m.type === MessageType.CHANNEL_REESTABLISH;
const decode = (
	payload: Buffer
): ReturnType<typeof decodeChannelReestablishMessage> =>
	decodeChannelReestablishMessage(payload, { finalTaproot: true });

describe('Asset conversion reestablish reconcile (#2151 Step 5b, section 5.3)', function () {
	this.timeout(180000);
	const s = scratch('conversion-reestablish-reconcile-');
	after(() => s.release());

	/**
	 * Both release with the link cut at the taker's packet, so the giver has
	 * no conversion-funded; the taker's replay of its packet is dropped from
	 * then on, so the giver stays unfunded across reconnects.
	 */
	async function unfundedGiver(
		kind: (typeof PAIRS)[number]
	): Promise<ILockRun> {
		const p = await fundingPair(s, kind);
		const G = giverSide(p);
		const K = (1 - G) as 0 | 1;
		p.link.cutAt({ from: K, name: 'TX_SIGNATURES' });
		await startFunding(p, 0);
		expect(p.link.connected, 'cut').to.equal(false);
		p.link.clearRules();
		p.link.drop({ from: K, name: 'TX_SIGNATURES' });
		await p.reconnect();
		await settleLong(p);
		for (const i of [G, K])
			expect(kindsOf(p, i), 'released at ' + i).to.include(
				'conversion-released'
			);
		expect(kindsOf(p, G), 'the giver is unfunded').to.not.include(
			'conversion-funded'
		);
		return lockRunOf(p);
	}

	/** Reconnect; side `from`'s reestablish as it left, and the marks before it. */
	async function reconnect(
		r: ILockRun,
		from: 0 | 1
	): Promise<{ msg: ReturnType<typeof decode>; mark: number }> {
		r.p.disconnect();
		await r.p.settle();
		const mark = r.p.link.sent.length;
		await r.p.reconnect();
		await settleLong(r.p);
		const m = r.p.link.sent.slice(mark).find(reestablishFrom(from));
		expect(m, 'the reestablish of ' + from).to.not.equal(undefined);
		return { msg: decode(m!.payload), mark };
	}

	/** Side i answered nothing to the peer's next_funding_txid since `mark`, failed nothing and rebroadcast nothing. */
	function answeredNothing(
		r: ILockRun,
		i: 0 | 1,
		marks: { sent: number; broadcasts: number; errors: number },
		when: string
	): void {
		expect(
			r.p.link.sent
				.slice(marks.sent)
				.filter(
					(m) =>
						m.from === i &&
						(m.type === MessageType.TX_SIGNATURES ||
							m.type === MessageType.TX_ABORT)
				)
				.map((m) => m.name),
			when + ': no tx_signatures and no tx_abort'
		).to.deep.equal([]);
		expect(
			r.p.broadcasts[i]
				.slice(marks.broadcasts)
				.filter((b) => Transaction.fromBuffer(b).getId() === r.cand),
			when + ': no rebroadcast'
		).to.deep.equal([]);
		expect(warnings(r, i, marks.sent), when + ': no warning').to.deep.equal([]);
		expect(
			r.p.errors[i]
				.slice(marks.errors)
				.filter(
					(e) =>
						e.includes(LOCK_BASE_TEXTS.unknownLocked) ||
						e.includes('nonce') ||
						e.includes('Nonce')
				),
			when + ': the reestablish read'
		).to.deep.equal([]);
		expect(
			exitBroadcasts(r, i, marks.broadcasts),
			when + ': no exit'
		).to.deep.equal([]);
		expect(closeOf(r.p.managers[i], r.p.id), when + ': no close').to.equal(
			undefined
		);
	}
	const marksOf = (
		r: ILockRun,
		i: 0 | 1
	): { sent: number; broadcasts: number; errors: number } => ({
		sent: r.p.link.sent.length,
		broadcasts: r.p.broadcasts[i].length,
		errors: r.p.errors[i].length
	});

	for (const kind of PAIRS) {
		describe(`${kind} parent (${DIRECTION[kind]})`, () => {
			it('C1. an unfunded giver that adopted names no next_funding_txid, before its confirmation and after it (5.3)', async () => {
				const r = await unfundedGiver(kind);
				const G = r.G;
				let release!: () => void;
				r.p.hosts[G].lockConfirm = (): Promise<void> =>
					new Promise<void>((done) => (release = done));
				expect(await lockSide(r, r.K)).to.equal('ok');
				expect(await lockSide(r, G)).to.equal('ok');
				expect(adopted(r, G), 'the giver adopted').to.equal(true);
				expect(confirmedRows(r, G), 'unconfirmed').to.deep.equal([]);
				const before = await reconnect(r, G);
				expect(
					before.msg.nextFundingTxid?.toString('hex'),
					'adopted, unconfirmed'
				).to.equal(undefined);
				release();
				await settleLong(r.p);
				await lockSide(r, G);
				expect(confirmedRows(r, G), 'confirmed').to.have.length(1);
				const after = await reconnect(r, G);
				expect(
					after.msg.nextFundingTxid?.toString('hex'),
					'confirmed'
				).to.equal(undefined);
			});

			for (const when of ['before', 'after'] as const)
				it(`C2 (${when} our confirmation). the unfunded giver's next_funding_txid naming our adopted candidate is taken and answered with nothing, and its nonce entry for the candidate is kept, so the reestablish reads in the mixed state (5.3, v1.1 item 11)`, async () => {
					const r = await unfundedGiver(kind);
					const G = r.G;
					const K = r.K;
					if (when === 'before')
						r.p.hosts[K].lockConfirm = (): Promise<void> => never();
					// Our lock never reaches the giver, so it does not adopt.
					r.p.link.drop(lockFrom(K));
					expect(await lockSide(r, G)).to.equal('ok');
					expect(await lockSide(r, K)).to.equal('ok');
					expect(adopted(r, K), 'we adopted').to.equal(true);
					expect(adopted(r, G), 'the giver did not').to.equal(false);
					expect(confirmedRows(r, K), 'our confirmation').to.have.length(
						when === 'after' ? 1 : 0
					);
					const marks = marksOf(r, K);
					const { msg } = await reconnect(r, G);
					expect(
						msg.nextFundingTxid?.equals(internalHash(r.cand)),
						"the giver's next_funding_txid names the candidate"
					).to.equal(true);
					answeredNothing(r, K, marks, when + ' our confirmation');
					expect(lockKinds(r, K), 'nothing written').to.not.include(
						'reconcile'
					);
				});

			it('C3 (expected green). a retransmit flag 1 naming the adopted candidate keeps its refusal (5.3)', async () => {
				const r = await unfundedGiver(kind);
				const G = r.G;
				const K = r.K;
				r.p.hosts[K].lockConfirm = (): Promise<void> => never();
				r.p.link.drop(lockFrom(K));
				await lockSide(r, G);
				await lockSide(r, K);
				expect(adopted(r, K), 'we adopted').to.equal(true);
				r.p.disconnect();
				await r.p.settle();
				r.p.link.hold(reestablishFrom(G));
				r.p.link.connected = true;
				r.p.managers.forEach((m, i) =>
					m.handlePeerReconnected(r.p.nodeIds[1 - i])
				);
				await settleLong(r.p);
				const held = r.p.link.held.find(reestablishFrom(G));
				expect(held, "the giver's reestablish").to.not.equal(undefined);
				r.p.link.held.splice(0);
				const msg = decode(held!.payload);
				expect(
					msg.nextFundingTxid?.equals(internalHash(r.cand)),
					'names the candidate'
				).to.equal(true);
				const mark = r.p.link.sent.length;
				r.p.managers[K].handleMessage(
					r.p.nodeIds[G],
					MessageType.CHANNEL_REESTABLISH,
					encodeChannelReestablishMessage({
						...msg,
						nextFundingRetransmitFlags: 1
					})
				);
				await settleLong(r.p);
				expect(warnings(r, K, mark), 'refused').to.deep.equal([F.retransmit]);
			});
		});
	}
});
