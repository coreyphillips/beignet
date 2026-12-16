/**
 * Issue #2238: the direct channel_update over an asset channel of the private
 * splice profile, and the terms it gives the hint of an asset invoice. The
 * opener stands for the primary and the acceptor for the wallet behind it.
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { scratch } from './helpers/channel-type-pairs';
import { conversionPair } from './helpers/conversion-managers';
import { adoptBoth, lockRun } from './helpers/conversion-lock';
import { hashOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	profileNodePair,
	receivingOf,
	type IProfileNodePair,
	type IProfileNodePairOptions
} from './helpers/asset-payments-node';
import {
	QUOTE,
	profileForwardWorld,
	type IProfileForwardWorld
} from './helpers/asset-payments-forward';
import {
	assembled,
	installHtlcSplice,
	seedBook,
	startSplice
} from './helpers/asset-payments-anchor-6d';
import { pay, sponsorWorld } from './helpers/asset-payments-sponsor';
import { HeaderChain } from './helpers/conversion-two-exits';
import { spliceCoin } from './helpers/record-splice-host';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { hintsOf, type IHintHopView } from './helpers/auxiliary-invoice';
import { decodeChannelUpdateMessage } from '../../src/lightning/gossip/messages';
import type { IChannelUpdateMessage } from '../../src/lightning/gossip/types';
import { MessageType } from '../../src/lightning/message/types';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import type { LightningNode } from '../../src/lightning/node/lightning-node';

interface ITerms {
	feeBaseMsat: number;
	feeProportionalMillionths: number;
	cltvExpiryDelta: number;
}
const PRIMARY: ITerms = {
	feeBaseMsat: 2500,
	feeProportionalMillionths: 70,
	cltvExpiryDelta: 96
};
/** What a wallet's host names when its primary states no terms: lnd's defaults. */
const GUESS: ITerms = {
	feeBaseMsat: 1000,
	feeProportionalMillionths: 1,
	cltvExpiryDelta: 80
};
/** A primary's host that states other terms than its node forwards at. */
const STATED: ITerms = {
	feeBaseMsat: 9000,
	feeProportionalMillionths: 5,
	cltvExpiryDelta: 200
};
const INCORRECT_CLTV_EXPIRY = 0x1000 | 13;
const FEE_INSUFFICIENT = 0x1000 | 12;

type OnBuild = NonNullable<IProfileNodePairOptions['onBuild']>;

/**
 * Build option: the opener forwards at `policy.terms`, read at each build,
 * and a channel_update reaches the peer's node. The pair's link is the
 * managers' alone, and a node without a peer manager sends its own messages
 * by `message:outbound`.
 */
const primaryAt =
	(policy: { terms: ITerms }): OnBuild =>
	(_side, node, manager): void => {
		if (isOpener(node))
			Object.assign(node, {
				forwardingFeeBaseMsat: policy.terms.feeBaseMsat,
				forwardingFeePropMillionths: policy.terms.feeProportionalMillionths,
				forwardingCltvDelta: policy.terms.cltvExpiryDelta
			});
		const wire = (
			manager as unknown as {
				peerManager: {
					sendToPeer(peer: string, type: number, payload: Buffer): void;
				};
			}
		).peerManager;
		node.on('message:outbound', (peer, type, payload): void => {
			if (type === MessageType.CHANNEL_UPDATE)
				wire.sendToPeer(peer, type, payload);
		});
		// handlePeerMessage ends at the manager's handleMessage itself.
		const handle = manager.handleMessage.bind(manager);
		let inNode = false;
		manager.handleMessage = (peer, type, payload): void => {
			if (type !== MessageType.CHANNEL_UPDATE || inNode)
				return handle(peer, type, payload);
			inNode = true;
			try {
				node.handlePeerMessage(peer, type, payload);
			} finally {
				inNode = false;
			}
		};
	};
const isOpener = (node: LightningNode): boolean =>
	(node.getChannelManager() as ChannelManager).finalOpeningInfo()[0]
		.isOpener === true;

const aliasesOf = (
	w: Pick<IProfileNodePair, 'p'>,
	i: 0 | 1
): { local?: Buffer; peer?: Buffer } =>
	w.p.managers[i].finalAliases(w.p.channelId)[0];

/** The channel_updates side `i` put on the link, oldest first. */
const updatesOf = (
	w: Pick<IProfileNodePair, 'p'>,
	i: 0 | 1
): IChannelUpdateMessage[] =>
	w.p.link.sent
		.filter((m) => m.from === i && m.type === MessageType.CHANNEL_UPDATE)
		.map((m) => decodeChannelUpdateMessage(m.payload));

/** The last hop of `wallet`'s asset invoice, whose host names `terms` over `scid` at `primary`. */
function lastHop(
	wallet: LightningNode,
	primary: string,
	terms: ITerms,
	scid: Buffer
): IHintHopView {
	const hints = hintsOf(
		wallet.createInvoice({
			amountMsat: 5_000n,
			description: 'an asset invoice',
			assetInvoice: {},
			extraRoutingHints: [
				[
					// Inherited fields, as a hop whose class has getters.
					Object.create({
						pubkey: Buffer.from(primary, 'hex'),
						shortChannelId: scid,
						...terms
					})
				]
			]
		}).bolt11
	);
	expect(hints).to.have.length(1);
	return hints[0][hints[0].length - 1];
}
const hopOf = (
	w: IProfileNodePair,
	terms: ITerms,
	scid: Buffer = QUOTE
): IHintHopView =>
	lastHop(w.receiver.node, w.p.nodeIds[w.sender.side], terms, scid);
const termsOf = (hop: IHintHopView): ITerms => ({
	feeBaseMsat: hop.feeBaseMsat,
	feeProportionalMillionths: hop.feeProportionalMillionths,
	cltvExpiryDelta: hop.cltvExpiryDelta
});

describe('Routed asset payments: the peer policy over the private splice profile (#2238)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-peer-policy-');
	afterEach(() => s.release());

	it("each side sends its peer a private channel_update named by the peer's alias, with its own fee and delta", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, {
				generation: 5,
				onBuild: primaryAt({ terms: PRIMARY })
			});
			const [primary, wallet] = [w.sender.side, w.receiver.side];
			const sent = updatesOf(w, primary);
			expect(sent, 'one for the connection').to.have.length(1);
			expect(sent[0]).to.include(PRIMARY);
			expect(sent[0].shortChannelId).to.deep.equal(aliasesOf(w, wallet).local);
			expect(sent[0].messageFlags & 0x02, 'dont_forward').to.equal(0x02);
			expect(updatesOf(w, wallet)[0]).to.include({
				feeBaseMsat: 1000,
				feeProportionalMillionths: 1,
				cltvExpiryDelta: 40
			});
			w.close();
		});
	});

	it('a delta under the 40 blocks an asset leg is held to is sent as 40', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, {
				generation: 5,
				onBuild: primaryAt({ terms: { ...PRIMARY, cltvExpiryDelta: 18 } })
			});
			expect(updatesOf(w, w.sender.side)[0].cltvExpiryDelta).to.equal(40);
			w.close();
		});
	});

	it("an asset invoice's hint carries the update's fee and delta, without the host's terms and with them, and the host's short channel id", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, {
				generation: 5,
				onBuild: primaryAt({ terms: PRIMARY })
			});
			for (const [name, terms] of [
				['without', GUESS],
				['with', STATED]
			] as const)
				for (const scid of [QUOTE, aliasesOf(w, w.receiver.side).peer!])
					expect(hopOf(w, terms, scid), name).to.deep.equal({
						pubkey: w.p.nodeIds[w.sender.side],
						shortChannelId: scid.toString('hex'),
						...PRIMARY
					});
			w.close();
		});
	});

	it("a primary that comes back with another policy sends it, and the next hint carries it; a wallet with no update of it names its host's terms", async () => {
		await withPaymentsSwitch(async () => {
			const policy = { terms: PRIMARY };
			const w = await profileNodePair(s, {
				generation: 5,
				onBuild: primaryAt(policy)
			});
			policy.terms = { ...PRIMARY, feeBaseMsat: 3100 };
			// BOLT 7 timestamps are whole seconds, and a restarted primary does not
			// know its last one: it signs the same second again.
			const last = updatesOf(w, w.sender.side)[0].timestamp;
			const clock = sinon.stub(Date, 'now').returns(last * 1000);
			try {
				await w.restart(w.sender.side);
			} finally {
				clock.restore();
			}
			expect(
				updatesOf(w, w.sender.side).map((u) => [u.timestamp, u.feeBaseMsat])
			).to.deep.equal([
				[last, 2500],
				[last, 3100]
			]);
			expect(termsOf(hopOf(w, STATED))).to.deep.equal(policy.terms);
			// What was kept is in memory alone, and a primary of an earlier build
			// sends no update.
			w.p.link.drop((m) => m.type === MessageType.CHANNEL_UPDATE);
			await w.restart(w.receiver.side);
			expect(termsOf(hopOf(w, STATED)), 'no update kept').to.deep.equal(STATED);
			w.p.link.clearRules();
			w.cut();
			await w.reconnect();
			expect(termsOf(hopOf(w, STATED))).to.deep.equal(policy.terms);
			w.close();
		});
	});

	it('a connection made while a replacement funding waits for its lock sends the update once that funding is mined, and one made after that sends it at the reconnect', async () => {
		await withPaymentsSwitch(async () => {
			const c = await sponsorWorld(s, { generation: 6 });
			const { w, S, R } = c;
			const { p } = w;
			for (const i of [S, R])
				primaryAt({ terms: PRIMARY })(i, c.node(i), c.manager(i));
			await pay(c, 0);
			seedBook(c, spliceCoin('policy'));
			installHtlcSplice(c, 'policy');
			expect(await startSplice(c.manager(S), p.channelId)).to.equal('ok');
			const child = (await assembled(c))!;
			const headers = new HeaderChain();
			headers.include(child.getId(), c.book.tip + 1);
			for (const i of [S, R])
				(
					c.node(i) as unknown as {
						_chainBackend: Record<string, unknown>;
					}
				)._chainBackend.getAssetSpliceInclusion = (
					...a: Parameters<HeaderChain['prove']>
				): unknown => {
					headers.extend(c.book.tip);
					return headers.prove(...a);
				};
			// The pair's own reconnect would report the opening at depth again.
			const reconnect = async (): Promise<void> => {
				w.cut();
				p.link.connected = true;
				for (const i of [S, R])
					c.manager(i).handlePeerReconnected(p.nodeIds[1 - i]);
				await w.settle();
			};
			const state = (): object => ({
				locked: [S, R].map((i) =>
					(
						c.manager(i) as unknown as {
							finalTransport: { hasDepth(id: string): boolean };
						}
					).finalTransport.hasDepth(p.id)
				),
				taking: [S, R].map((i) => receivingOf(c.manager(i), p.channelId)?.now),
				sent: updatesOf(w, S).length - before
			});
			const hint = (): ITerms =>
				termsOf(lastHop(c.node(R), p.nodeIds[S], GUESS, QUOTE));
			const before = updatesOf(w, S).length;
			await reconnect();
			expect(state(), 'not mined').to.deep.equal({
				locked: [false, false],
				taking: [false, false],
				sent: 0
			});
			await c.mine(child);
			expect(state(), 'mined').to.deep.equal({
				locked: [false, false],
				taking: [true, true],
				sent: 1
			});
			expect(hint()).to.deep.equal(PRIMARY);
			Object.assign(c.node(S), { forwardingFeeBaseMsat: 3100 });
			await reconnect();
			expect(state(), 'reconnected').to.deep.equal({
				locked: [false, false],
				taking: [true, true],
				sent: 2
			});
			expect(hint()).to.deep.equal({ ...PRIMARY, feeBaseMsat: 3100 });
			c.close();
		});
	}).timeout(90000);

	it("with an overlay channel to the same peer, a quote's hint covers both and a hint over the overlay stays the host's", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, {
				generation: 5,
				onBuild: primaryAt({ terms: PRIMARY })
			});
			const overlay = Buffer.alloc(8, 5);
			const channel = {
				getFullState: (): object => ({
					auxiliaryState: {},
					localConfig: { maxAcceptedHtlcs: 8 },
					remoteConfig: { maxAcceptedHtlcs: 8 }
				}),
				acceptsNewHtlcs: (): boolean => true
			};
			const manager = w.receiver.manager as unknown as Record<string, unknown>;
			manager.getChannelsByPeer = (): unknown[] => [channel];
			manager.getChannelsByScid = (scid: Buffer): unknown[] =>
				scid.equals(overlay) ? [channel] : [];
			expect(termsOf(hopOf(w, STATED))).to.deep.equal({
				feeBaseMsat: STATED.feeBaseMsat,
				feeProportionalMillionths: PRIMARY.feeProportionalMillionths,
				cltvExpiryDelta: STATED.cltvExpiryDelta
			});
			expect(termsOf(hopOf(w, GUESS, overlay))).to.deep.equal(GUESS);
			expect(
				termsOf(hopOf(w, STATED, aliasesOf(w, w.receiver.side).peer!)),
				'the alias names the profile channel'
			).to.deep.equal(PRIMARY);
			w.close();
		});
	});

	it("a forward that pays the hint's fee and delta is taken, and one a millisatoshi or a block short is refused", async () => {
		await withPaymentsSwitch(async () => {
			const w: IProfileForwardWorld = await profileForwardWorld(s, {
				generation: 5,
				onBuild: primaryAt({ terms: PRIMARY })
			});
			const hop = lastHop(w.C.node, w.p.nodeIds[w.B.side], GUESS, QUOTE);
			const amountMsat = 5_000_000n;
			const incomingMsat =
				amountMsat +
				BigInt(hop.feeBaseMsat) +
				(amountMsat * BigInt(hop.feeProportionalMillionths)) / 1_000_000n;
			const outgoingCltv = w.tip() + 144;
			const cltv = outgoingCltv + hop.cltvExpiryDelta;
			const add = { scid: QUOTE, amountMsat, outgoingCltv };
			w.lane.add({
				...add,
				hash: hashOf(1),
				incomingMsat: incomingMsat - 1n,
				cltv
			});
			w.lane.add({
				...add,
				hash: hashOf(2),
				incomingMsat,
				cltv: cltv - 1
			});
			await w.settle();
			expect(w.lane.failed).to.deep.equal([
				`0 origin 0 code ${FEE_INSUFFICIENT}`,
				`1 origin 0 code ${INCORRECT_CLTV_EXPIRY}`
			]);
			const { paymentHash, paymentSecret } = w.invoice({ amountMsat });
			w.lane.add({
				...add,
				hash: paymentHash,
				secret: paymentSecret,
				incomingMsat,
				cltv
			});
			await w.settle();
			expect(w.lane.fulfilled).to.have.length(1);
			expect(w.lane.failed).to.have.length(2);
			w.close();
		});
	});

	it("'channel:asset-usable' fires on both sides at each reconnect and at an adoption to asset, and not without the host's payments version", async () => {
		await withPaymentsSwitch(async () => {
			const heardOn = (managers: ChannelManager[]): [string[], string[]] => {
				const heard: [string[], string[]] = [[], []];
				managers.forEach((m, i) =>
					m.on('channel:asset-usable', (id: Buffer): void => {
						heard[i].push(id.toString('hex'));
					})
				);
				return heard;
			};
			const asset = await conversionPair(s, 'asset', {
				generations: [6, 6],
				payments: true
			});
			const heard = heardOn(asset.managers);
			asset.disconnect();
			await asset.reconnect();
			expect(heard, 'no payments version').to.deep.equal([[], []]);
			const declare = (hosts: readonly object[]): void =>
				hosts.forEach((h) =>
					Object.assign(h, { assetSplicePaymentsVersion: 1 })
				);
			declare(asset.dualFunding);
			for (const n of [1, 2]) {
				asset.disconnect();
				await asset.reconnect();
				expect(heard).to.deep.equal([
					Array(n).fill(asset.id),
					Array(n).fill(asset.id)
				]);
			}
			const r = await lockRun(s, 'plain', { payments: true });
			declare(r.p.dualFunding);
			const adopted = heardOn(r.p.managers);
			await adoptBoth(r);
			expect(adopted, 'adoption').to.deep.equal([[r.p.id], [r.p.id]]);
		});
	});
});
