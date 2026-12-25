/**
 * The BOLT messages of an asset update round (`start_batch` with its
 * `commitment_signed` members, and `revoke_and_ack`), read by the update
 * transport before it can take them (#2327): in the same turn as the peer's
 * `channel_reestablish`, which the channel's queue takes later, or while the
 * transport's own resume still waits in its queue. The transport keeps them,
 * as it keeps its custom frames, and takes both in arrival order.
 *
 * S lacks R's revocation of a round R has finished. A first reconnect
 * records what R replays of that round. The next one delivers R's
 * reestablish and that replay to S in one synchronous turn, as a socket read
 * that holds them all does. Everything R sends after it is lost, so S
 * finishes the round from that turn or not at all.
 *
 * - U1 (red at base): the whole replay in the reestablish's turn, with S the
 *   round's origin and its receiver, at both intent versions, and in an
 *   asset era a conversion made.
 * - U2 (red at base): the `revoke_and_ack` alone, at the receiver of a
 *   version 1 round, which has all but that.
 * - U3 (red at base): the resume waits behind a step of the connection
 *   before. Part of the replay is read with the reestablish and the rest
 *   while the resume waits, split at each place that could reorder it.
 * - U4 (red at base): the limit on what is kept.
 * - G1 (green at base): on a plain final channel the same messages still go
 *   to the channel's queue, behind the reestablish.
 * - G2 (green at base): a sender that did not negotiate asset splices is
 *   still refused and reported, once a message.
 * - G3 (green at base): with no round at S, a `revoke_and_ack` is still
 *   reported, once, and nothing is written.
 * - G4 (green at base): a `commitment_signed` outside a batch, as a replay of
 *   the opening's, still goes to the channel's queue.
 * - G5 (green at base): what a connection kept goes with it: the next
 *   connection takes none of it.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	conversionPair,
	type IConversionPair,
	type IWireMessage
} from './helpers/conversion-managers';
import { adoptBoth, lockRun } from './helpers/conversion-lock';
import { settleLong } from './helpers/conversion-two-exits';
import { fee, withPaymentsSwitch } from './helpers/asset-payments-round';
import { MessageType } from '../../src/lightning/message/types';
import { Feature } from '../../src/lightning/features/flags';
import { encodeStartBatchMessage } from '../../src/lightning/message/splice';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';

const OUTSIDE = 'Message is outside the stored final opening';

type Side = 0 | 1;
type Wire = Pick<IWireMessage, 'type' | 'payload' | 'name'>;

const sentBy =
	(from: Side) =>
	(m: IWireMessage): boolean =>
		m.from === from;
const headOf = (p: IConversionPair, i: Side): string => {
	const h = p.stores[i].assetSpliceUpdateHead(p.id);
	return `next=${h.nextNumber} inProgress=${!!h.inProgress}`;
};
const journalLength = (p: IConversionPair, i: Side): number =>
	p.stores[i].readAssetSpliceJournal(p.id).records.length;
const outside = (p: IConversionPair, i: Side): string[] =>
	p.errors[i].filter((t): boolean => t.includes(OUTSIDE));

/** The members of side i's manager a test reads. */
interface IInternals {
	assetUpdates?: {
		run(id: string, action: () => Promise<void>): Promise<void>;
	};
	finalTransport: {
		queue(peer: string, id: string, m?: { type: number }): void;
	};
}
const internals = (p: IConversionPair, i: Side): IInternals =>
	p.managers[i] as unknown as IInternals;

/** The types side i's manager puts on the final transport's queues from now on. */
function queuedAt(p: IConversionPair, i: Side): number[] {
	const types: number[] = [];
	const transport = internals(p, i).finalTransport;
	const queue = transport.queue.bind(transport);
	transport.queue = (peer, id, m): void => {
		if (m) types.push(m.type);
		queue(peer, id, m);
	};
	return types;
}

/** Everything one side sends, held from the reconnect on, its reestablish first. */
async function holdReconnect(p: IConversionPair, from: Side): Promise<void> {
	p.link.hold(sentBy(from));
	p.link.connected = true;
	p.managers.forEach((m, i): void => m.handlePeerReconnected(p.nodeIds[1 - i]));
	await settleLong(p);
	expect(
		p.link.held.map((m): string => m.name)[0],
		'the reestablish leads the held run'
	).to.equal('CHANNEL_REESTABLISH');
}

/**
 * Reconnect and deliver `from`'s reestablish and `behind` to the other side
 * in one turn. Everything `from` sends after that turn is lost, unless
 * `after` is given: those are read next, each in a turn of its own.
 * Returns the other side's errors from the reconnect on.
 */
async function oneTurn(
	p: IConversionPair,
	from: Side,
	behind: readonly Wire[],
	after: readonly Wire[] = []
): Promise<() => string[]> {
	const other = (1 - from) as Side;
	const mark = p.errors[other].length;
	await holdReconnect(p, from);
	for (const m of behind) p.link.inject(from, m.type, m.payload);
	await settleLong(p);
	const all = sentBy(from);
	const turn = p.link.held.length;
	const before = p.link.delivered.filter(all).length;
	p.link.clearRules();
	p.link.burst(all);
	p.link.release(all);
	const late = new Set<Buffer>();
	p.link.drop((m): boolean => all(m) && !late.has(m.payload));
	const tap = (m: IWireMessage): void => {
		if (adding) late.add(m.payload);
	};
	let adding = false;
	p.link.taps.push(tap);
	await settleLong(p);
	expect(
		p.link.delivered.filter(all).length - before,
		'the run is read in one turn'
	).to.equal(turn);
	adding = true;
	for (const m of after) p.link.inject(from, m.type, m.payload);
	adding = false;
	await settleLong(p);
	return (): string[] => p.errors[other].slice(mark);
}

interface IUnrevoked {
	p: IConversionPair;
	/** The side that lacks the other's revocation of the round. */
	S: Side;
	R: Side;
	height: bigint;
	/** What R replays of the round, in its wire order. */
	replay: Wire[];
}

describe("Asset update rounds: BOLT messages read with their sender's reestablish (#2327)", function () {
	this.timeout(120000);
	const s = scratch('asset-update-early-bolt-frames-');
	afterEach((): void => s.release());

	/**
	 * A fee round the opener started, R's revocation of it lost, then a
	 * reconnect that records R's replay and cuts before any of it is read.
	 */
	async function unrevoked(
		at: 'origin' | 'receiver',
		version: 1 | 2,
		kind: 'asset' | 'era' = 'asset'
	): Promise<IUnrevoked> {
		const payments = version === 2;
		let p: IConversionPair;
		if (kind === 'era') {
			const r = await lockRun(s, 'plain', { payments });
			await adoptBoth(r);
			p = r.p;
		} else p = await conversionPair(s, 'asset', { payments });
		// Only the opener changes the fee, so it is the round's origin.
		const S = at === 'origin' ? p.opener : ((1 - p.opener) as Side);
		const R = (1 - S) as Side;
		const height = p.stores[S].assetSpliceUpdateHead(p.id).nextNumber;
		p.link.drop({ from: R, name: 'REVOKE_AND_ACK' });
		void p.managers[p.opener]
			.startAssetSpliceUpdate(p.channelId, [fee(400)])
			.catch((): void => undefined);
		await settleLong(p);
		p.link.clearRules();
		expect(
			p.stores[S].assetSpliceUpdateHead(p.id).inProgress?.stateNumber,
			"S's round is in progress"
		).to.equal(height);
		expect(headOf(p, R), "R's round is done").to.equal(
			`next=${height + 1n} inProgress=false`
		);
		p.disconnect();
		p.link.hold(
			(m): boolean => m.from === R && m.name !== 'CHANNEL_REESTABLISH'
		);
		p.link.connected = true;
		p.managers.forEach((m, i): void =>
			m.handlePeerReconnected(p.nodeIds[1 - i])
		);
		await settleLong(p);
		const replay = p.link.held.map(
			({ type, payload, name }): Wire => ({
				type,
				payload: Buffer.from(payload),
				name
			})
		);
		p.disconnect();
		p.link.lose();
		p.link.clearRules();
		const names = replay.map((m): string => m.name);
		expect(names.at(-1)).to.equal('REVOKE_AND_ACK');
		expect(names).to.include('START_BATCH');
		expect(names).to.include('COMMITMENT_SIGNED');
		expect(p.errors).to.deep.equal([[], []]);
		return { p, S, R, height, replay };
	}

	/** S finished the round. */
	function finished({ p, S, height }: IUnrevoked): void {
		expect(
			assetUpdateHistory(p.stores[S], p.id).stages.has(height + '/peer-revoke'),
			"S holds R's revocation"
		).to.equal(true);
		expect(headOf(p, S)).to.equal(`next=${height + 1n} inProgress=false`);
	}

	for (const [at, version, kind] of [
		['origin', 2, 'asset'],
		['receiver', 2, 'asset'],
		['origin', 1, 'asset'],
		['receiver', 1, 'asset'],
		['origin', 2, 'era'],
		['receiver', 2, 'era']
	] as const)
		it(`U1 (${at}, version ${version}, ${kind}). the round's replay, read with its sender's reestablish, is taken in order with no error, and the round ends`, async (): Promise<void> => {
			await withPaymentsSwitch(async (): Promise<void> => {
				const u = await unrevoked(at, version, kind);
				const errors = await oneTurn(u.p, u.R, u.replay);
				finished(u);
				expect(errors(), 'no error at S').to.deep.equal([]);
			});
		});

	it("U2. a revoke_and_ack alone, read with its sender's reestablish at the receiver of a version 1 round, ends the round with no error", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const u = await unrevoked('receiver', 1);
			const errors = await oneTurn(u.p, u.R, u.replay.slice(-1));
			finished(u);
			expect(errors(), 'no error at S').to.deep.equal([]);
		});
	});

	for (const [name, split] of [
		['all of it', (): number => 0],
		['all behind the first frame', (): number => 1],
		[
			'the batch and the revocation',
			(names: string[]): number => names.indexOf('START_BATCH')
		],
		[
			"the batch's members and the revocation",
			(names: string[]): number => names.indexOf('COMMITMENT_SIGNED')
		],
		['the revocation', (names: string[]): number => names.length - 1]
	] as const)
		it(`U3 (${name}). read while the resume waits behind a step of the connection before, the rest of the replay is taken behind what was read with the reestablish, and the round ends`, async (): Promise<void> => {
			await withPaymentsSwitch(async (): Promise<void> => {
				const u = await unrevoked('origin', 2);
				const { p, S, R, replay } = u;
				const at = split(replay.map((m): string => m.name));
				let open!: () => void;
				const gate = new Promise<void>((done) => (open = done));
				// A host still answering a step of the connection before.
				void internals(p, S).assetUpdates!.run(p.id, (): Promise<void> => gate);
				const errors = await oneTurn(
					p,
					R,
					replay.slice(0, at),
					replay.slice(at)
				);
				expect(headOf(p, S), 'the resume waits').to.equal(
					`next=${u.height} inProgress=true`
				);
				open();
				await settleLong(p);
				finished(u);
				expect(errors(), 'no error at S').to.deep.equal([]);
			});
		});

	it('U4. what is kept for a reestablish has the limit the frames have: the message past it is reported, and the round still ends', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const u = await unrevoked('receiver', 1);
			const [last] = u.replay.slice(-1);
			const errors = await oneTurn(
				u.p,
				u.R,
				Array.from({ length: 161 }, (): Wire => last)
			);
			finished(u);
			// The store takes 160, and the queue, which holds the resume, refuses
			// the last of them.
			expect(errors()).to.deep.equal([
				'Too many asset update frames before reestablishment',
				'Error: Too many queued asset update frames'
			]);
		});
	});

	/** Update messages built by hand, in one side's name. */
	const revocation = (id: Buffer): Wire => ({
		type: MessageType.REVOKE_AND_ACK,
		payload: Buffer.concat([id, Buffer.alloc(65, 2)]),
		name: 'REVOKE_AND_ACK'
	});
	const batch = (id: Buffer): Wire => ({
		type: MessageType.START_BATCH,
		payload: encodeStartBatchMessage({
			channelId: id,
			batchSize: 1,
			messageType: MessageType.COMMITMENT_SIGNED
		}),
		name: 'START_BATCH'
	});

	it("G1. on a plain final channel a revoke_and_ack read with its sender's reestablish goes to the channel's queue behind it, and its start_batch to the plain batch", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const p = await conversionPair(s, 'plain', { payments: true });
			expect(
				internals(p, 0).assetUpdates,
				'the update transport is there'
			).to.not.equal(undefined);
			p.disconnect();
			const queued = queuedAt(p, 0);
			await oneTurn(p, 1, [batch(p.channelId), revocation(p.channelId)]);
			expect(
				queued.filter(
					(t): boolean =>
						t === MessageType.CHANNEL_REESTABLISH ||
						t === MessageType.REVOKE_AND_ACK
				)
			).to.deep.equal([
				MessageType.CHANNEL_REESTABLISH,
				MessageType.REVOKE_AND_ACK
			]);
			expect(outside(p, 0)).to.deep.equal([]);
		});
	});

	it('G2. a sender that did not negotiate asset splices: its start_batch and revoke_and_ack, read with its reestablish, are still refused and reported, and the round is as it was', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { p, S, R, height } = await unrevoked('receiver', 1);
			p.inits[R].clearBit(Feature.OPTION_ASSET_SPLICE);
			p.inits[R].clearBit(Feature.OPTION_ASSET_SPLICE + 1);
			await oneTurn(p, R, [batch(p.channelId), revocation(p.channelId)]);
			expect(outside(p, S)).to.deep.equal([OUTSIDE, OUTSIDE]);
			expect(headOf(p, S)).to.equal(`next=${height} inProgress=true`);
		});
	});

	it("G3. with no round at the reader, a revoke_and_ack read with its sender's reestablish is still reported, once, and writes nothing", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const p = await conversionPair(s, 'asset', { payments: true });
			p.disconnect();
			const quiet = await oneTurn(p, 1, []);
			expect(quiet()).to.deep.equal([]);
			const each = journalLength(p, 0);
			p.disconnect();
			p.link.clearRules();
			await oneTurn(p, 1, []);
			const reconnects = journalLength(p, 0) - each;
			p.disconnect();
			p.link.clearRules();
			const errors = await oneTurn(p, 1, [revocation(p.channelId)]);
			expect(errors()).to.deep.equal([OUTSIDE]);
			expect(journalLength(p, 0) - each).to.equal(2 * reconnects);
		});
	});

	it("G4. a commitment_signed outside a batch, the opening's own, read with its sender's reestablish, goes to the channel's queue behind it with no error", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const p = await conversionPair(s, 'asset', { payments: true });
			const payload = p.stores[0].loadReceivedOpeningCommitment(p.id)!;
			expect(!!payload, 'the opening commitment is stored').to.equal(true);
			p.disconnect();
			const queued = queuedAt(p, 0);
			const errors = await oneTurn(p, 1, [
				{
					type: MessageType.COMMITMENT_SIGNED,
					payload,
					name: 'COMMITMENT_SIGNED'
				}
			]);
			expect(
				queued.filter((t): boolean => t !== MessageType.CHANNEL_READY)
			).to.deep.equal([
				MessageType.CHANNEL_REESTABLISH,
				MessageType.COMMITMENT_SIGNED
			]);
			expect(errors()).to.deep.equal([]);
		});
	});

	it('G5. a replay read before a reestablish that never came goes with its connection: the next one takes none of it', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { p, S, R, height, replay } = await unrevoked('receiver', 1);
			await holdReconnect(p, R);
			for (const m of replay) p.link.inject(R, m.type, m.payload);
			await settleLong(p);
			// The reestablish is lost, and the run behind it read.
			p.link.held.shift();
			p.link.clearRules();
			p.link.burst(sentBy(R));
			p.link.release(sentBy(R));
			await settleLong(p);
			p.disconnect();
			await oneTurn(p, R, []);
			expect(headOf(p, S)).to.equal(`next=${height} inProgress=true`);
		});
	});
	it("G6. with no round at the reader, a start_batch read with its sender's reestablish whose member is read after the resume ended is still reported, once", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const p = await conversionPair(s, 'asset', { payments: true });
			p.disconnect();
			// The opening's own, which the base's channel queue passes over.
			const member: Wire = {
				type: MessageType.COMMITMENT_SIGNED,
				payload: p.stores[0].loadReceivedOpeningCommitment(p.id)!,
				name: 'COMMITMENT_SIGNED'
			};
			const errors = await oneTurn(p, 1, [batch(p.channelId)], [member]);
			expect(errors()).to.deep.equal([OUTSIDE]);
		});
	});
});
