/**
 * Our stfu while an update of ours is still missing from the commitment the
 * peer has signed for us (issue #2489).
 *
 * BOLT 2: a node "MUST NOT send `stfu` if any of the sender's htlc additions,
 * htlc removals or fee updates are pending for either peer". After the peer's
 * revoke_and_ack our removal, or our new fee, is settled on its commitment and
 * not yet on ours: the peer still owes the commitment_signed for it. Core
 * Lightning answers a stfu sent in that gap with a warning and disconnects,
 * which ends the splice it was sent for.
 *
 * The fixture drives real messages between two nodes. The peer signs when it is
 * told to, as Core Lightning does a moment after its revoke_and_ack, so the gap
 * is the one the wire produces.
 */

import { expect } from 'chai';
import { ChannelState, HtlcState } from '../../src/lightning/channel/types';
import { QuiescenceState } from '../../src/lightning/channel/quiescence';
import { Channel } from '../../src/lightning/channel/channel';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { MessageType } from '../../src/lightning/message/types';
import {
	decodeStfuMessage,
	encodeStfuMessage
} from '../../src/lightning/message/stfu';
import {
	buildGraph,
	createNode,
	makeExternalHash,
	openReadyChannel
} from './helpers/loopback-nodes';

const TAG = 'stfu-own-updates';
const HTLC_MSAT = 200_000_000n;

interface IGap {
	/** The side whose update is open: it asks for the pause. */
	us: LightningNode;
	/** It revoked for that update, and has not signed for it yet. */
	peer: LightningNode;
	channel: Channel;
	peerChannel: Channel;
	channelId: Buffer;
	/** What we sent since the gap opened, by name. */
	sent: string[];
	/** The initiator flag of each stfu we sent. */
	stfus: boolean[];
	errors: string[];
	/** The peer signs, after what is held back of it. */
	sign: () => void;
	/** From here on our revoke_and_ack does not arrive. */
	keepRevocation: () => void;
	disconnect: () => void;
	reconnect: () => void;
}

const open: LightningNode[] = [];

function channelOf(node: LightningNode, channelId: Buffer): Channel {
	return node.getChannelManager().getChannel(channelId) as unknown as Channel;
}

/** Two nodes, a ready channel, and a peer that signs when it is told to. */
function gapAfter(
	seed: number,
	update: 'fulfill' | 'fail' | 'fee' | 'unrevoked fee'
): IGap {
	const opener = createNode(TAG, seed);
	const acceptor = createNode(TAG, seed + 1);
	open.push(opener, acceptor);
	// Only the opener updates the fee; a removal is the payee's, the acceptor.
	const fee = update === 'fee' || update === 'unrevoked fee';
	const [us, peer] = fee ? [opener, acceptor] : [acceptor, opener];

	const signer = peer.getChannelManager();
	const signs = signer.autoSignAndSendCommitment.bind(signer);
	let later = false;
	signer.autoSignAndSendCommitment = (id): ReturnType<typeof signs> =>
		later ? { ok: true, actions: [] } : signs(id);

	/** The revoke_and_ack of each side that does not revoke yet. */
	const held: Array<() => void> = [];
	const silent = new Set<LightningNode>();
	let linked = true;
	/** While set, everything waits here: a reconnect answers nothing early. */
	let queue: Array<() => void> | undefined;
	const route = (from: LightningNode, to: LightningNode): void => {
		from.on('message:outbound', (pk: string, type: number, body: Buffer) => {
			if (pk !== to.getNodeId() || !linked) return;
			const deliver = (): void =>
				to.handlePeerMessage(from.getNodeId(), type, body);
			const stopped = silent.has(from) && type === MessageType.REVOKE_AND_ACK;
			if (queue) queue.push(deliver);
			else if (stopped) held.push(deliver);
			else deliver();
		});
	};
	route(opener, acceptor);
	route(acceptor, opener);
	const channelId = openReadyChannel(opener, acceptor);
	buildGraph(opener, acceptor, [channelId]);

	const { preimage, hash } = makeExternalHash();
	if (!fee) {
		const invoice = us.createInvoice({
			amountMsat: HTLC_MSAT,
			description: TAG,
			hold: true,
			paymentHash: hash
		});
		peer.sendPayment(invoice.bolt11);
		expect(us.listHeldHtlcs(), 'the payment stands at us').to.have.length(1);
	}

	later = true;
	if (update === 'unrevoked fee') silent.add(peer);
	if (update === 'fulfill') {
		expect(us.settleHeldHtlc(hash, preimage)).to.equal(true);
	} else if (update === 'fail') {
		expect(us.cancelHoldInvoice(hash)).to.deep.equal({ htlcsFailed: 1 });
	} else {
		const rate = channelOf(us, channelId).getFullState().localConfig
			.feeratePerKw;
		us.getChannelManager().updateChannelFee(channelId, rate + 50);
	}
	expect(
		channelOf(peer, channelId).needsCommitment(),
		'the peer owes its signature'
	).to.equal(true);
	expect(held).to.have.length(update === 'unrevoked fee' ? 1 : 0);

	const sent: string[] = [];
	const stfus: boolean[] = [];
	us.prependListener(
		'message:outbound',
		(_pk: string, type: number, body: Buffer) => {
			sent.push(MessageType[type]);
			if (type === MessageType.STFU) {
				stfus.push(decodeStfuMessage(body).initiator);
			}
		}
	);
	const errors: string[] = [];
	us.getChannelManager().on('error', (_id: Buffer | null, message: string) => {
		errors.push(message);
	});

	return {
		us,
		peer,
		channel: channelOf(us, channelId),
		peerChannel: channelOf(peer, channelId),
		channelId,
		sent,
		stfus,
		errors,
		sign: (): void => {
			later = false;
			silent.delete(peer);
			for (const deliver of held.splice(0)) deliver();
			signer.autoSignAndSendCommitment(channelId);
		},
		keepRevocation: (): void => {
			silent.add(us);
		},
		disconnect: (): void => {
			linked = false;
			held.length = 0;
			silent.clear();
			later = false;
			us.getChannelManager().handlePeerDisconnected(peer.getNodeId());
			peer.getChannelManager().handlePeerDisconnected(us.getNodeId());
		},
		reconnect: (): void => {
			linked = true;
			const first: Array<() => void> = [];
			queue = first;
			// The peer's reestablish first, so that its signature finds us ready.
			peer.getChannelManager().handlePeerReconnected(us.getNodeId());
			us.getChannelManager().handlePeerReconnected(peer.getNodeId());
			queue = undefined;
			for (const deliver of first) deliver();
		}
	};
}

/** A stfu that the peer sent on its own, before its signature. */
function peerAsks(gap: IGap): void {
	gap.us.handlePeerMessage(
		gap.peer.getNodeId(),
		MessageType.STFU,
		encodeStfuMessage({ channelId: gap.channelId, initiator: true })
	);
}

describe('stfu waits for the signature on an update of ours (issue #2489)', function () {
	this.timeout(60_000);

	afterEach(() => {
		for (const node of open.splice(0)) node.destroy();
	});

	(['fulfill', 'fail', 'fee', 'unrevoked fee'] as const).forEach(
		(update, i) => {
			it(`goes out right after our revoke_and_ack (${update})`, () => {
				const gap = gapAfter(100 + 10 * i, update);
				const asked = gap.us
					.getChannelManager()
					.initiateQuiescence(gap.channelId);
				expect(asked.ok, asked.error).to.equal(true);
				expect(gap.sent, 'nothing leaves before the signature').to.deep.equal(
					[]
				);
				expect(gap.channel.isQuiescing(), 'and nothing new starts').to.equal(
					true
				);

				gap.sign();
				expect(gap.sent.slice(0, 2)).to.deep.equal(['REVOKE_AND_ACK', 'STFU']);
				expect(gap.stfus).to.deep.equal([true]);
				expect(gap.channel.isQuiescent(), 'the pause stands').to.equal(true);
				expect(gap.channel.isQuiescenceInitiator()).to.equal(true);
				expect(gap.peerChannel.isQuiescent()).to.equal(true);
				expect(gap.errors).to.deep.equal([]);
			});
		}
	);

	it('goes out at once where nothing of ours is open', () => {
		const gap = gapAfter(200, 'fulfill');
		gap.sign();
		gap.sent.length = 0;
		gap.us.getChannelManager().initiateQuiescence(gap.channelId);
		expect(gap.sent).to.deep.equal(['STFU']);
		expect(gap.channel.isQuiescent()).to.equal(true);
	});

	it('a payment that the peer adds before it signs is settled first', () => {
		const gap = gapAfter(260, 'fulfill');
		gap.us.getChannelManager().initiateQuiescence(gap.channelId);
		const invoice = gap.us.createInvoice({
			amountMsat: 10_000_000n,
			description: TAG,
			hold: true,
			paymentHash: makeExternalHash().hash
		});
		gap.peer.sendPayment(invoice.bolt11);
		expect(gap.sent).to.deep.equal([]);

		// We owe the peer a signature for it, and Core Lightning takes no stfu
		// from a side that owes it one.
		gap.sign();
		expect(gap.sent.slice(0, 3)).to.deep.equal([
			'REVOKE_AND_ACK',
			'COMMITMENT_SIGNED',
			'STFU'
		]);
		const { htlcs } = gap.channel.getFullState();
		expect([...htlcs.values()].map((h) => h.state)).to.deep.equal([
			HtlcState.COMMITTED
		]);
		expect(gap.channel.isQuiescent()).to.equal(true);
		expect(gap.errors).to.deep.equal([]);
	});

	it('a fee of the peer does not hold ours back', () => {
		const gap = gapAfter(270, 'fee');
		gap.keepRevocation();
		gap.sign();
		const { pendingFeeratePerKw } = gap.peerChannel.getFullState();
		expect(pendingFeeratePerKw, 'its round is open').to.not.equal(undefined);
		const sent: string[] = [];
		gap.peer.prependListener('message:outbound', (_pk: string, type: number) =>
			sent.push(MessageType[type])
		);
		const asked = gap.peer
			.getChannelManager()
			.initiateQuiescence(gap.channelId);
		expect(asked.ok, asked.error).to.equal(true);
		expect(sent).to.deep.equal(['STFU']);
	});

	it('a splice asked for in the gap starts once the peer has signed', () => {
		const gap = gapAfter(210, 'fulfill');
		const asked = gap.us
			.getChannelManager()
			.initiateSplice(gap.channelId, -100_000n, 1_000);
		expect(asked.ok, asked.error).to.equal(true);
		expect(gap.sent).to.deep.equal([]);
		gap.sign();
		expect(gap.sent.slice(0, 3)).to.deep.equal([
			'REVOKE_AND_ACK',
			'STFU',
			'SPLICE'
		]);
	});

	it('the reply to a stfu of the peer waits as well', () => {
		const gap = gapAfter(220, 'fulfill');
		peerAsks(gap);
		expect(gap.channel.getQuiescenceState()).to.equal(
			QuiescenceState.RECEIVED_STFU
		);
		expect(gap.sent).to.deep.equal([]);
		gap.sign();
		expect(gap.sent.slice(0, 2)).to.deep.equal(['REVOKE_AND_ACK', 'STFU']);
		expect(gap.stfus, 'as a reply').to.deep.equal([false]);
		expect(gap.channel.isQuiescent()).to.equal(true);
		expect(gap.channel.isQuiescenceInitiator()).to.equal(false);
	});

	it('a stfu of the peer that comes first takes the session, and the splice is given back', () => {
		const gap = gapAfter(230, 'fulfill');
		const asked = gap.us
			.getChannelManager()
			.initiateSplice(gap.channelId, -100_000n, 1_000);
		expect(asked.ok, asked.error).to.equal(true);
		peerAsks(gap);
		expect(gap.errors.join()).to.match(/Splice request dropped/);
		expect(gap.channel.isQuiescenceInitiator()).to.equal(false);
		gap.sign();
		expect(gap.stfus, 'one stfu, as the reply').to.deep.equal([false]);
		expect(gap.sent, 'and no splice of ours').to.not.include('SPLICE');
	});

	it('a peer that never signs is disconnected by the watchdog, as for a pending HTLC', () => {
		const gap = gapAfter(250, 'fulfill');
		const manager = gap.us.getChannelManager();
		const timeouts: string[] = [];
		manager.on('quiescence:timeout', (id: string) => timeouts.push(id));
		manager.initiateQuiescence(gap.channelId);
		const fire = (): void =>
			(
				manager as unknown as { _onQuiescenceTimeout(id: string): void }
			)._onQuiescenceTimeout(gap.channelId.toString('hex'));
		fire();
		expect(timeouts).to.have.length(1);

		gap.sign();
		expect(gap.channel.isQuiescent()).to.equal(true);
		fire();
		expect(timeouts, 'an idle pause stands').to.have.length(1);
	});

	it('is forgotten with the connection', () => {
		const gap = gapAfter(240, 'fulfill');
		gap.us.getChannelManager().initiateQuiescence(gap.channelId);
		gap.disconnect();
		expect(gap.channel.isStfuOwed()).to.equal(false);
		gap.reconnect();
		expect(gap.channel.getFullState().state).to.equal(ChannelState.NORMAL);
		expect(gap.channel.getFullState().signedLocalRemovals).to.equal(undefined);
		expect(gap.sent).to.not.include('STFU');
		expect(gap.channel.isQuiescing()).to.equal(false);
	});
});
