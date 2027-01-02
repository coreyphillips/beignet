/**
 * A channel opened with `announce: false` says so to the peer, and neither
 * side announces it: over open_channel, over open_channel2, and for a final
 * channel, which never is.
 */
import { expect } from 'chai';
import type { Channel } from '../../src/lightning/channel/channel';
import { decodeOpenChannelMessage } from '../../src/lightning/message/channel-open';
import { decodeOpenChannel2Message } from '../../src/lightning/message/dual-funding';
import { MessageType } from '../../src/lightning/message/types';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { InvalidChannelOpenError } from '../../src/lightning/node/types';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { makeBasepoints } from './helpers/async-world';
import { scratch } from './helpers/channel-type-pairs';
import { plainNodes } from './helpers/final-life';

const PEER = getPublicKey(Buffer.alloc(32, 5)).toString('hex');

describe('A channel that is not to be announced', function () {
	this.timeout(10_000);
	let node: LightningNode;
	let sent: { type: number; payload: Buffer }[];
	/** A new node, connected to a peer that takes v2 openings, or to one that does not. */
	const connect = (dualFund: boolean): void => {
		node?.destroy();
		sent = [];
		node = new LightningNode({
			nodePrivateKey: Buffer.alloc(32, 1),
			perCommitmentSeed: Buffer.alloc(32, 2),
			channelBasepoints: makeBasepoints(Buffer.alloc(32, 3)),
			fundingPrivkey: Buffer.alloc(32, 4),
			localFeatures: LightningNode.defaultFeatures()
		});
		node.on('node:error', () => undefined);
		const features = FeatureFlags.empty();
		features.setOptional(Feature.STATIC_REMOTE_KEY);
		features.setOptional(Feature.ANCHOR_ZERO_FEE_HTLC);
		if (dualFund) features.setOptional(Feature.DUAL_FUND);
		const peers = {
			getPeer: (): object => ({ getRemoteInit: () => ({ features }) }),
			sendToPeer: (_: string, type: number, payload: Buffer): void =>
				void sent.push({ type, payload }),
			destroy: (): void => undefined
		};
		Object.assign(node, {
			peerManager: peers,
			fundingProvider: {
				quoteDualFundingMax: (): object => ({ fundingSatoshis: 90_000n }),
				selectMaxDualFundingInputs: async (): Promise<object> => ({})
			}
		});
		Object.assign(node.getChannelManager(), { peerManager: peers });
	};
	afterEach(() => node?.destroy());

	/** The flag on the wire, and what this side keeps of it. */
	const said = (channel: Channel): [number, number, boolean] => {
		expect(sent).to.have.length(1);
		const [{ type, payload }] = sent;
		const { channelFlags } =
			type === MessageType.OPEN_CHANNEL
				? decodeOpenChannelMessage(payload)
				: decodeOpenChannel2Message(payload);
		return [type, channelFlags, channel.getFullState().announceChannel];
	};
	const open = (announce?: boolean, max = false): Channel =>
		node.openChannel(PEER, 100_000n, undefined, 2, max, false, announce);

	for (const [name, dualFund, type, max] of [
		['open_channel', false, MessageType.OPEN_CHANNEL, false],
		['open_channel2', true, MessageType.OPEN_CHANNEL2, false],
		['open_channel2 with all the sats', true, MessageType.OPEN_CHANNEL2, true]
	] as const)
		it(`says so in ${name}`, () => {
			for (const announce of [false, true, undefined]) {
				connect(dualFund);
				const announced = announce !== false;
				expect(said(open(announce, max))).to.deep.equal([
					type,
					Number(announced),
					announced
				]);
			}
		});

	it('says so for a v2 opening that is asked for by name', () => {
		for (const announce of [false, undefined]) {
			connect(true);
			const channel = node.openChannelV2(PEER, {
				fundingSatoshis: 100_000n,
				announce
			});
			const announced = announce !== false;
			expect(said(channel)).to.deep.equal([
				MessageType.OPEN_CHANNEL2,
				Number(announced),
				announced
			]);
		}
	});

	it('may be said of a final channel, which nobody announces', () => {
		const s = scratch('open-unannounced-');
		try {
			const live = plainNodes(s, [{}, {}]);
			const openFinal = (announce: boolean): Channel =>
				live.nodes[0].node.openChannelV2(live.nodes[1].node.getNodeId(), {
					fundingSatoshis: 400_000n,
					fundingFeeratePerkw: 1000,
					commitmentFeeratePerkw: 1000,
					finalTaproot: true,
					announce
				});
			expect(() => openFinal(true)).to.throw(
				InvalidChannelOpenError,
				'Unsupported final Taproot opening option: announce'
			);
			expect(live.sent).to.deep.equal([]);
			openFinal(false);
			expect(live.sent[0].type).to.equal(MessageType.OPEN_CHANNEL2);
			live.close();
		} finally {
			s.release();
		}
	});

	it('takes nothing but a boolean for it', () => {
		for (const announce of ['false', 0, null] as unknown as boolean[])
			for (const ask of [
				(): Channel => open(announce),
				(): Channel =>
					node.openChannelV2(PEER, { fundingSatoshis: 100_000n, announce })
			])
				for (const dualFund of [false, true]) {
					connect(dualFund);
					expect(ask).to.throw(
						InvalidChannelOpenError,
						'announce must be a boolean'
					);
					expect(sent).to.deep.equal([]);
				}
	});
});
