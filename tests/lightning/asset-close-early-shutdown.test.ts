/**
 * A peer's `shutdown` for an asset channel of the private splice profile,
 * read in the same turn as its `channel_reestablish`. The reestablish is
 * taken on the channel's queue, so the `shutdown` is dispatched before this
 * side has read the reestablish. The close transport keeps it, as it keeps
 * the close's frames, and takes it when the reestablish is read.
 *
 * Each case cuts the link, reconnects, holds the sender's reestablish and
 * `shutdown`, then delivers the two in one synchronous turn, as a socket
 * read that holds both frames does. No block is mined after the reconnect.
 *
 * - E1 (red at base): both shutdowns were on record before the cut. The
 *   repeated `shutdown` was dropped and reported ("Message is outside the
 *   stored final opening"); the close still completed.
 *   (a) The acceptor's, at an opener whose signature the cut lost.
 *   (b) The opener's, at the acceptor, after a cut at the acceptor's layout.
 * - E2 (red at base): the cut lost the starter's first `shutdown`, so the
 *   other side has no close. The dropped `shutdown` was the only one: the
 *   other side never answered, and the close waited for another reconnect.
 * - E3 (red at base): a `shutdown` that is on record already, read again on the
 *   connection or on the next one, ran the whole signing step. It is answered
 *   from what is stored, and the signer is not asked.
 * - G1 (green at base): on a plain final channel, with the asset close
 *   negotiated at both sides, a `shutdown` read with its sender's
 *   reestablish still goes to the channel's queue, behind the reestablish,
 *   as the plain close takes it.
 * - G2 (green at base): an asset channel whose sender did not negotiate the
 *   asset close: its `shutdown`, read with its reestablish, is still
 *   refused and reported, and no close is recorded.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	conversionPair,
	PAIR_HEIGHT,
	type IConversionPair,
	type IWireMessage
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { encodeShutdownMessage } from '../../src/lightning/message/channel-close';
import { MessageType } from '../../src/lightning/message/types';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { nextIdOf, profileAdd } from './helpers/asset-payments-outbox';
import { CloseHostStub } from './helpers/asset-close-host';
import { NOTHING, shutdownAgain } from './helpers/close-messages';
import {
	SCRIPTS,
	closeOf,
	closed,
	run,
	start
} from './helpers/asset-close-run';

const OUTSIDE = 'Message is outside the stored final opening';

/** Everything side `from` sends. */
const sentBy =
	(from: 0 | 1) =>
	(m: IWireMessage): boolean =>
		m.from === from;

/**
 * Reconnect with everything `from` sends held, in its wire order, then
 * deliver the held run to the other side in one turn, as one socket read
 * that holds the reestablish and the messages behind it. Returns the other
 * side's errors from the reconnect on.
 */
async function oneTurn(
	p: IConversionPair,
	from: 0 | 1,
	shutdown?: Buffer
): Promise<() => string[]> {
	const all = sentBy(from);
	const other = (1 - from) as 0 | 1;
	const mark = p.errors[other].length;
	p.link.hold(all);
	p.link.connected = true;
	p.managers.forEach((m, i): void => m.handlePeerReconnected(p.nodeIds[1 - i]));
	// A test's own shutdown, sent in `from`'s name after its reestablish.
	if (shutdown) p.link.inject(from, MessageType.SHUTDOWN, shutdown);
	await settleLong(p);
	const held = p.link.held.map((m): string => m.name);
	expect(held[0], 'the reestablish leads the held run').to.equal(
		'CHANNEL_REESTABLISH'
	);
	expect(held, 'the shutdown waits behind it').to.include('SHUTDOWN');
	p.link.clearRules();
	p.link.burst(all);
	p.link.release(all);
	await settleLong(p);
	return (): string[] => p.errors[other].slice(mark);
}

const outside = (p: IConversionPair, i: 0 | 1): string[] =>
	p.errors[i].filter((t): boolean => t.includes(OUTSIDE));

describe("Cooperative close of an asset channel: a shutdown read with its sender's reestablish", function () {
	this.timeout(120000);
	const s = scratch('asset-close-early-shutdown-');
	afterEach((): void => s.release());

	it("E1 (a). the acceptor's shutdown, read with its reestablish at an opener whose signature the cut lost, is taken with no error, and the close completes", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			p.link.cutAt({ from: O, name: 'asset_close:final' });
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			expect(p.link.connected, 'the signature cuts').to.equal(false);
			expect(!!closeOf(r, O)!.peerShutdown).to.equal(true);
			expect(!!closeOf(r, O)!.asset?.agreed).to.equal(true);
			const errors = await oneTurn(p, A);
			expect(outside(p, O)).to.deep.equal([]);
			closed(r);
			expect(errors(), 'no error at the opener').to.deep.equal([]);
		});
	});

	it("E1 (b). the opener's shutdown, read with its reestablish at the acceptor after a cut at the acceptor's layout, is taken with no error, and the close completes", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			p.link.cutAt({ from: A, name: 'asset_close:layout' });
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			expect(p.link.connected, 'the layout cuts').to.equal(false);
			expect(!!closeOf(r, A)!.peerShutdown).to.equal(true);
			const errors = await oneTurn(p, O);
			expect(outside(p, A)).to.deep.equal([]);
			closed(r);
			expect(errors(), 'no error at the acceptor').to.deep.equal([]);
		});
	});

	for (const by of ['acceptor', 'opener'] as const)
		it(`E2 (${by}). the ${by}'s first shutdown, lost to a cut and then read with its reestablish, opens the close at the other side, and the close completes with no error`, async (): Promise<void> => {
			await withPaymentsSwitch(async (): Promise<void> => {
				const r = await run(s, 5);
				const { p } = r;
				const starter = by === 'opener' ? r.O : r.A;
				const other = (1 - starter) as 0 | 1;
				p.link.cutAt({ from: starter, name: 'SHUTDOWN' });
				expect(start(r, starter).ok).to.equal(true);
				await settleLong(p);
				expect(p.link.connected, 'the shutdown cuts').to.equal(false);
				expect(closeOf(r, other), 'no close at the other side').to.equal(null);
				const errors = await oneTurn(p, starter);
				expect(
					!!closeOf(r, other)?.peerShutdown,
					'the other side holds the shutdown'
				).to.equal(true);
				closed(r);
				expect(outside(p, other)).to.deep.equal([]);
				expect(errors(), 'no error at the other side').to.deep.equal([]);
			});
		});

	for (const from of ['opener', 'acceptor'] as const)
		it(`E3 (${from}). the ${from}'s shutdown again while the close is agreed asks nothing of the signer, and the close goes on`, async (): Promise<void> => {
			await withPaymentsSwitch(async (): Promise<void> => {
				const r = await run(s, 5);
				const { p } = r;
				p.link.hold((m) => m.name.startsWith('asset_close'));
				expect(start(r, r.O).ok).to.equal(true);
				await settleLong(p);
				expect(
					await shutdownAgain(p, from === 'opener' ? r.O : r.A)
				).to.deep.equal(NOTHING);
				p.link.clearRules();
				p.link.release();
				await settleLong(p);
				closed(r);
			});
		});

	it('E3 (round). again while a round is under way: ours is made when the round ends', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const r = await run(s, 6);
			const { p, O, A } = r;
			p.link.hold('asset_update');
			const id = nextIdOf(p.stores[O], p.id);
			profileAdd(p.managers[O], p.channelId, id, 121, {
				cltvExpiry: PAIR_HEIGHT + 400
			});
			await settleLong(p);
			expect(start(r, A).ok).to.equal(true);
			await settleLong(p);
			expect(closeOf(r, O)!.localShutdown).to.equal(undefined);
			expect(await shutdownAgain(p, A)).to.deep.equal(NOTHING);
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			expect(
				p.managers[A].fulfillHtlc(p.channelId, id, preimageOf(121)).ok
			).to.equal(true);
			await settleLong(p);
			closed(r);
		});
	});

	it('E3 (reconnect). both sides send their stored shutdown again on a new connection, byte for byte and without a step of the signer', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			p.link.cutAt({ from: O, name: 'asset_close:layout' });
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			expect(p.link.connected).to.equal(false);
			const stored = ([0, 1] as const).map((i) => closeOf(r, i)!.localShutdown);
			const steps = [0, 0];
			for (const i of [O, A]) {
				const store = p.stores[i];
				const step = store.assetCloseStep.bind(store);
				store.assetCloseStep = (...args): never => {
					steps[i]++;
					return step(...args) as never;
				};
			}
			const mark = p.link.sent.length;
			p.link.clearRules();
			p.link.hold((m) => m.name.startsWith('asset_close'));
			await p.reconnect();
			await settleLong(p);
			expect(steps).to.deep.equal([0, 0]);
			for (const i of [0, 1])
				expect(
					p.link.sent
						.slice(mark)
						.filter((m) => m.from === i && m.name === 'SHUTDOWN')
						.map((m) => m.payload.toString('hex'))
				).to.deep.equal([stored[i]]);
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			closed(r);
		});
	});

	/** The closing hosts of `run`, by side; `without` gets none. */
	const closeHosts = (without?: 0 | 1): [object?, object?] => {
		const hosts: [object?, object?] = [];
		for (const i of [0, 1] as const)
			if (i !== without)
				hosts[i] = Object.assign(new CloseHostStub(i), {
					assetSplicePaymentsVersion: 1,
					checkAssetUpdate: (): void => undefined
				});
		return hosts;
	};
	const shutdownOf = (p: IConversionPair, from: 0 | 1): Buffer =>
		encodeShutdownMessage({
			channelId: p.channelId,
			scriptPubkey: SCRIPTS[from]
		});
	/** The types side i's manager put on the final transport's queues. */
	const queuedAt = (p: IConversionPair, i: 0 | 1): number[] => {
		const types: number[] = [];
		const transport = (
			p.managers[i] as unknown as {
				finalTransport: {
					queue(peer: string, id: string, m?: { type: number }): void;
				};
			}
		).finalTransport;
		const queue = transport.queue.bind(transport);
		transport.queue = (peer, id, m): void => {
			if (m) types.push(m.type);
			queue(peer, id, m);
		};
		return types;
	};

	it("G1. on a plain final channel with the asset close negotiated, a shutdown read with its sender's reestablish goes to the channel's queue behind it", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const p = await conversionPair(s, 'plain', {
				payments: true,
				closeHosts: closeHosts()
			});
			for (const m of p.managers)
				expect(
					(m as unknown as { assetClose?: object }).assetClose,
					'the asset close transport is there'
				).to.not.equal(undefined);
			p.disconnect();
			const queued = queuedAt(p, 0);
			await oneTurn(p, 1, shutdownOf(p, 1));
			expect(
				queued.filter(
					(t): boolean =>
						t === MessageType.CHANNEL_REESTABLISH || t === MessageType.SHUTDOWN
				)
			).to.deep.equal([MessageType.CHANNEL_REESTABLISH, MessageType.SHUTDOWN]);
			expect(outside(p, 0)).to.deep.equal([]);
		});
	});

	it('G2. an asset channel whose sender did not negotiate the asset close: its shutdown read with its reestablish is still refused and reported, and no close is recorded', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const probe = await run(s, 5);
			const sender = probe.A;
			const r = await run(s, 5, { closeHosts: closeHosts(sender) });
			const { p } = r;
			const receiver = (1 - sender) as 0 | 1;
			expect(
				(p.managers[receiver] as unknown as { assetClose?: object }).assetClose,
				"the receiver's asset close transport is there"
			).to.not.equal(undefined);
			p.disconnect();
			await oneTurn(p, sender, shutdownOf(p, sender));
			expect(outside(p, receiver)).to.deep.equal([OUTSIDE]);
			expect(closeOf(r, receiver)).to.equal(null);
		});
	});
});
