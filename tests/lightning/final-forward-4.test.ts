/**
 * #2187 Step 1 (P0), contract section 14 as amended (v1.1, SHOULD 1 and
 * NIT 1): invoice hints over a plain final channel by the owner's rule (H1,
 * H2) and the direct channel_update exchange (H3), in the three-node world
 * of helpers/final-forward-world.ts. H2 takes the listing of an asset
 * channel from a real generation 6 asset pair.
 */
import { expect } from 'chai';
import crypto from 'crypto';
import { ChannelState } from '../../src/lightning/channel/types';
import { decode as decodeInvoice } from '../../src/lightning/invoice/decode';
import {
	decodeChannelUpdateMessage,
	encodeChannelUpdateMessage
} from '../../src/lightning/gossip/messages';
import type { IChannelUpdateMessage } from '../../src/lightning/gossip/types';
import { signChannelUpdate } from '../../src/lightning/gossip/validation';
import { MessageType } from '../../src/lightning/message/types';
import type { IRoutingHintHop } from '../../src/lightning/invoice/types';
import { scratch } from './helpers/channel-type-pairs';
import { conversionPair } from './helpers/conversion-managers';
import { writableState } from './helpers/writable-state';
import {
	B_POLICY,
	DEFAULT_POLICY,
	field,
	finalForwardWorld,
	nodeKeyOf,
	settle,
	type IWorld
} from './helpers/final-forward-world';

type Hint = {
	pubkey: string;
	scid: string;
	fee: number;
	ppm: number;
	delta: number;
};

function hintsOf(node: IWorld['A'], extra?: IRoutingHintHop[][]): Hint[] {
	const inv = node.createInvoice({
		amountMsat: 10_000n,
		description: 'hint',
		...(extra ? { extraRoutingHints: extra } : {})
	});
	const decoded = decodeInvoice(inv.bolt11) as unknown as {
		routingHints?: IRoutingHintHop[][];
	};
	return (decoded.routingHints ?? []).map(
		([h]): Hint => ({
			pubkey: h.pubkey.toString('hex'),
			scid: h.shortChannelId.toString('hex'),
			fee: h.feeBaseMsat,
			ppm: h.feeProportionalMillionths,
			delta: h.cltvExpiryDelta
		})
	);
}

const bHint = (w: IWorld, policy = B_POLICY): Hint => ({
	pubkey: w.B.getNodeId(),
	scid: w.F.alias.B.toString('hex'),
	fee: policy.feeBaseMsat,
	ppm: policy.feePropMillionths,
	delta: policy.cltvDelta
});

const cHint = (w: IWorld, policy = DEFAULT_POLICY): Hint => ({
	pubkey: w.C.getNodeId(),
	scid: w.F.alias.C.toString('hex'),
	fee: policy.feeBaseMsat,
	ppm: policy.feePropMillionths,
	delta: policy.cltvDelta
});

const errorsOf = (node: IWorld['A']): string[] => {
	const out: string[] = [];
	node.on('node:error', (e: { code: string }) => out.push(e.code));
	return out;
};

describe('#2187 P0 final forwards, part 4: hints and the policy exchange', function () {
	this.timeout(150_000);
	let w: IWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
	});

	it("H1. C, with no ordinary channel, hints F by B's key, its peer alias and B's kept policy, else its own defaults; NO_ROUTING_HINTS for a usable F with no peer alias", async () => {
		w = await finalForwardWorld({ tag: 'ff4-h1' });
		expect(hintsOf(w.C)).to.deep.equal([bHint(w)]);
		w.close();
		w = await finalForwardWorld({ tag: 'ff4-h1b', usable: false });
		expect(hintsOf(w.C)).to.deep.equal([bHint(w, DEFAULT_POLICY)]);
		w.F.peerAlias.C = false;
		const errors = errorsOf(w.C);
		expect(hintsOf(w.C)).to.deep.equal([]);
		expect(errors).to.include('NO_ROUTING_HINTS');
	});

	it('H1. B, with A-B usable, hints A-B only, also while A is away; with A-B closed it hints F; an extra hint neither adds F nor holds it back', async () => {
		w = await finalForwardWorld({ tag: 'ff4-h1c' });
		const ab = hintsOf(w.B);
		expect(ab.map((h) => h.pubkey)).to.deep.equal([w.A.getNodeId()]);
		const extra: IRoutingHintHop[][] = [
			[
				{
					pubkey: Buffer.from(w.D.getNodeId(), 'hex'),
					shortChannelId: crypto.randomBytes(8),
					feeBaseMsat: 1,
					feeProportionalMillionths: 1,
					cltvExpiryDelta: 40
				}
			]
		];
		expect(hintsOf(w.B, extra).map((h) => h.pubkey)).to.deep.equal([
			w.A.getNodeId(),
			w.D.getNodeId()
		]);
		w.A.getChannelManager().handlePeerDisconnected(w.B.getNodeId());
		w.B.getChannelManager().handlePeerDisconnected(w.A.getNodeId());
		await settle();
		expect(w.B.getChannelManager().getChannel(w.ab)!.getState()).to.equal(
			ChannelState.AWAITING_REESTABLISH
		);
		expect(hintsOf(w.B).map((h) => h.pubkey)).to.deep.equal([w.A.getNodeId()]);
		writableState(w.B.getChannelManager().getChannel(w.ab)!).state =
			ChannelState.CLOSED;
		expect(hintsOf(w.B)).to.deep.equal([cHint(w)]);
		expect(hintsOf(w.B, extra).map((h) => h.pubkey)).to.deep.equal([
			w.C.getNodeId(),
			w.D.getNodeId()
		]);
	});

	it('H2 (generation 6). left out: an asset type, a held channel, SHUTTING_DOWN, before ready, a disabled policy; kept: AWAITING_REESTABLISH and CHANNEL_READY', async () => {
		const s = scratch('ff4-h2-');
		try {
			const asset = await conversionPair(s, 'asset', { generations: [6, 6] });
			const listed = asset.managers[0].finalOpeningInfo(asset.channelId)[0];
			expect(listed.auxiliary).to.equal(true);
			w = await finalForwardWorld({ tag: 'ff4-h2' });
			expect(hintsOf(w.C)).to.deep.equal([bHint(w)]);
			// An asset current type: listed auxiliary, no update status; and
			// each of the two alone.
			w.F.plain = false;
			expect(hintsOf(w.C), 'asset type').to.deep.equal([]);
			w.F.auxiliaryRow.C = false;
			expect(hintsOf(w.C), 'no update status').to.deep.equal([]);
			w.F.plain = true;
			w.F.auxiliaryRow.C = true;
			expect(hintsOf(w.C), 'listed auxiliary').to.deep.equal([]);
			w.F.auxiliaryRow.C = undefined;
			for (const [state, kept] of [
				[ChannelState.ERRORED, false],
				[ChannelState.SHUTTING_DOWN, false],
				[ChannelState.AWAITING_CHANNEL_READY, false],
				[ChannelState.AWAITING_REESTABLISH, true],
				[ChannelState.CHANNEL_READY, true]
			] as const) {
				w.F.state.C = state;
				expect(hintsOf(w.C), state).to.deep.equal(kept ? [bHint(w)] : []);
			}
			w.F.state.C = ChannelState.NORMAL;
			// NIT 1: B's update with the disable bit is kept, and holds the hint back.
			const update = latestUpdate(w, 'B');
			deliverUpdate(w, 'B', 'C', {
				...update,
				channelFlags: update.channelFlags | 0x02,
				timestamp: update.timestamp + 10
			});
			expect(hintsOf(w.C)).to.deep.equal([]);
		} finally {
			s.release();
		}
	});

	it("H3. B's update over F: named by C's alias, B's defaults, the peer minimum, dont_forward; C keeps it and queues no gossip; a wrong signer, an older or a far-future timestamp is ignored", async () => {
		w = await finalForwardWorld({ tag: 'ff4-h3' });
		const update = latestUpdate(w, 'B');
		expect(update.shortChannelId.toString('hex')).to.equal(
			w.F.alias.C.toString('hex')
		);
		expect(update).to.include({
			feeBaseMsat: B_POLICY.feeBaseMsat,
			feeProportionalMillionths: B_POLICY.feePropMillionths,
			cltvExpiryDelta: B_POLICY.cltvDelta
		});
		expect(update.htlcMinimumMsat).to.equal(1000n);
		expect(update.htlcMaximumMsat).to.equal(100_000_000n);
		expect(update.messageFlags & 0x02).to.equal(0x02);
		const kept = (): Map<string, Record<string, unknown>> =>
			field<Map<string, Record<string, unknown>>>(w!.C, 'finalPeerPolicies');
		expect(kept().get(w.F.id.toString('hex'))).to.include({
			feeBaseMsat: B_POLICY.feeBaseMsat,
			feeProportionalMillionths: B_POLICY.feePropMillionths,
			cltvExpiryDelta: B_POLICY.cltvDelta,
			timestamp: update.timestamp
		});
		// A newer update is kept, and nothing of it goes to the gossip queue.
		const queued: number[] = [];
		const C = w.C as unknown as Record<string, unknown>;
		const enqueue = C.enqueueBroadcastGossip as (...a: unknown[]) => unknown;
		C.enqueueBroadcastGossip = (...a: unknown[]): unknown => {
			queued.push(a[1] as number);
			return enqueue.apply(w!.C, a);
		};
		deliverUpdate(w, 'B', 'C', {
			...update,
			feeBaseMsat: 3000,
			timestamp: update.timestamp + 5
		});
		expect(kept().get(w.F.id.toString('hex'))).to.include({
			feeBaseMsat: 3000,
			timestamp: update.timestamp + 5
		});
		expect(queued).to.deep.equal([]);
		// Ignored: an older one, a far-future one, and one signed by another key.
		deliverUpdate(w, 'B', 'C', {
			...update,
			feeBaseMsat: 4000,
			timestamp: update.timestamp + 1
		});
		deliverUpdate(w, 'B', 'C', {
			...update,
			feeBaseMsat: 5000,
			timestamp: Math.floor(Date.now() / 1000) + 30 * 24 * 3600
		});
		deliverUpdate(
			w,
			'B',
			'C',
			{ ...update, feeBaseMsat: 6000, timestamp: update.timestamp + 20 },
			nodeKeyOf(w.tag, 'A')
		);
		expect(kept().get(w.F.id.toString('hex'))).to.include({
			feeBaseMsat: 3000,
			timestamp: update.timestamp + 5
		});
		expect(hintsOf(w.C)).to.deep.equal([{ ...bHint(w), fee: 3000 }]);
	});
});

/** The newest channel_update `from` sent its wallet peer over the wire. */
function latestUpdate(w: IWorld, from: 'B' | 'C'): IChannelUpdateMessage {
	const sent = w.wire.filter(
		(m) => m.from === from && m.type === MessageType.CHANNEL_UPDATE
	);
	expect(sent.length, 'a channel_update was sent').to.be.greaterThan(0);
	return decodeChannelUpdateMessage(sent[sent.length - 1].payload);
}

/** Deliver an update as `from` signs it (or as `key` does), to `to`. */
function deliverUpdate(
	w: IWorld,
	from: 'B' | 'C',
	to: 'B' | 'C',
	msg: IChannelUpdateMessage,
	key: Buffer = nodeKeyOf(w.tag, from)
): void {
	const payload = encodeChannelUpdateMessage({
		...msg,
		signature: Buffer.alloc(64)
	});
	signChannelUpdate(payload, key).copy(payload, 0);
	w.nodes[to].handlePeerMessage(
		w.nodes[from].getNodeId(),
		MessageType.CHANNEL_UPDATE,
		payload
	);
}
