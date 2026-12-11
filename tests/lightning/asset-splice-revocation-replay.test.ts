/**
 * #2187 Step 6, R1c: an asset update round's own revocation, replayed after
 * a reconnect. A version 1 round is secured on one side without the peer's
 * revocation (the revoke_and_ack dropped), then the channel_reestablish
 * runs (FinalOpeningTransport, as the node does before the update
 * transport resumes). The reestablish renews each side's nonces for the
 * next height, so the replay's recomputed revocation differs from the
 * stored one in those nonces alone; the replay must resend the stored
 * bytes, and the next round signs on the renewed nonces.
 *
 * - RA1 (red at base): the first revoke_and_ack dropped, then the
 *   reestablish and new update transports (a crash): both rounds done,
 *   each side's `1/local-revoke` unchanged, the peer's `1/peer-revoke`
 *   and every revoke_and_ack the side sends after the reconnect equal to
 *   it, the renewal at height 2 kept.
 *   At the base the stuck side reports "Conflicting asset update replay".
 * - RA2 (red at base): RA1 with the same update transports (a plain
 *   reconnect).
 * - RA3 (red at base): RA2, then a fulfil round at height 2: each side
 *   offers, the peer holds and the authority signs with the renewed
 *   nonces only, never with the stale ones in `1/local-revoke`.
 * - RA4 (pin, green at base; control: RA1): RA1 with no reestablish; no
 *   renewal, so nothing differs.
 * - RA5 (red at base): both revoke_and_acks dropped, then the reestablish
 *   and a crash: each side's `1/peer-revoke` is the other's stored
 *   `1/local-revoke`, carried first by the replay, then RA3's round. At
 *   the base both sides report the conflict and the next start throws
 *   "Another asset update is awaiting settlement".
 *
 * The batch-level guard cases are in asset-splice-revocation-replay-2.
 */
import { strict as assert } from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { signatureRoundFixture } from './helpers/asset-splice-signature-round';
import {
	assetUpdateTestHost,
	setupFundedAssetUpdatePair
} from './helpers/asset-splice-update';
import { AssetSpliceUpdateTransport } from '../../src/lightning/channel/asset-splice-update-transport';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import { FinalOpeningTransport } from '../../src/lightning/channel/final-opening-transport';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	decodeCustomMessage
} from '../../src/lightning/message/custom';
import { decodeRevokeAndAckMessage } from '../../src/lightning/message/channel-commitment';
import { MessageType as M } from '../../src/lightning/message/types';
import { sha256 } from '../../src/lightning/crypto/provider';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';

type DevicePair = ReturnType<typeof signatureRoundFixture>;
interface IPacket {
	from: number;
	type: number;
	wire: Buffer;
}
interface INonce {
	txid: string;
	nonce: string;
}
interface IRecord {
	kind: string;
	local?: boolean;
	height?: string;
	values?: INonce[];
}
interface IAuthority {
	read(slot: string): { result: string | null } | null;
}

function markReady(f: DevicePair): void {
	const ready = f.f.devices.map(
		(d): Buffer => d.store.finalOpeningChannelReady(f.f.id, d.party.root)
	);
	f.f.devices.forEach((d, i): void => {
		d.store.rememberFinalPeerChannelReady(f.f.id, ready[1 - i], true);
	});
}
/** The channel_reestablish exchange, as asset-splice-reestablish.test.ts. */
function reestablishPair(f: DevicePair): () => Promise<void> {
	const id = f.f.id,
		sent: { from: number; type: M; payload: Buffer }[] = [],
		refusals: string[] = [];
	const peer = (i: number): string => f.f.devices[1 - i].party.binding.nodeId;
	const transports = f.f.devices.map(
		(d, i): FinalOpeningTransport =>
			new FinalOpeningTransport(
				{ storage: d.store, root: d.party.root },
				async (): Promise<'unspent'> => 'unspent',
				(): null => null,
				(_peer, type, payload): void => {
					sent.push({ from: i, type, payload });
				},
				(): never => {
					throw Error('Unexpected opening rebroadcast');
				},
				(_id, message): void => {
					refusals.push(message);
				},
				(): { alias: boolean; splice: boolean } => ({
					alias: true,
					splice: true
				})
			)
	);
	return async (): Promise<void> => {
		sent.length = 0;
		transports.forEach((t, i): void => {
			t.disconnected(peer(i));
			t.assetSpliceSpendable(id, true);
			t.reconnected(peer(i), id);
		});
		const raw = sent.filter((m): boolean => m.type === M.CHANNEL_REESTABLISH);
		assert.equal(raw.length, 2);
		for (const m of raw)
			transports[1 - m.from].queue(peer(1 - m.from), id, {
				type: m.type,
				payload: m.payload
			});
		await new Promise<void>((done): void => {
			setImmediate(done);
		});
		assert.deepEqual(refusals, []);
		assert(transports.every((t): boolean => t.connected(id)));
	};
}

const records = (store: SqliteStorage, id: string): IRecord[] =>
	store.readAssetSpliceJournal<IRecord>(id).records;
/** The last reconnect reservation of one side (local) or its peer's. */
const reservation = (
	store: SqliteStorage,
	id: string,
	local: boolean,
	height: string
): INonce[] | undefined =>
	records(store, id)
		.filter(
			(r): boolean =>
				r.kind === 'asset-reconnect-nonces' &&
				!!r.local === local &&
				r.height === height
		)
		.at(-1)?.values;
const revokeNonces = (hex: string): INonce[] =>
	decodeRevokeAndAckMessage(Buffer.from(hex, 'hex'), {
		finalTaproot: true
	}).nextLocalNonces!.map(
		(n): INonce => ({
			txid: Buffer.from(n.fundingTxid).reverse().toString('hex'),
			nonce: n.nonce.toString('hex')
		})
	);
const byTxid = (l: INonce[]): Record<string, string> =>
	Object.fromEntries(l.map((v): [string, string] => [v.txid, v.nonce]));
const authority = (store: SqliteStorage): IAuthority =>
	(
		store as unknown as { requireOpeningAuthority(): IAuthority }
	).requireOpeningAuthority();

interface IScenario {
	/** Revoke_and_acks dropped before the reconnect. */
	drop: 1 | 2;
	/** Run the channel_reestablish at the reconnect. */
	reestablish: boolean;
	/** New update transports at the reconnect. */
	crash: boolean;
}
interface IWorld {
	f: DevicePair['f'];
	id: string;
	errors: string[];
	done: number[];
	unhandled: string[];
	/** Every revoke_and_ack sent after the reconnect. */
	resent: IPacket[];
	pump(until: () => boolean): Promise<void>;
	reconnect(): Promise<void>;
	start(i: number, changes: AssetUpdateChange[]): Promise<void>;
	heads(): string[];
	stage(i: number, name: string): string | undefined;
	dropped(): number;
	close(): void;
}

async function world(dir: string, sc: IScenario): Promise<IWorld> {
	const pair = await setupFundedAssetUpdatePair(dir, 5),
		f = pair.f,
		id = f.id,
		errors: string[] = [],
		done: number[] = [],
		unhandled: string[] = [],
		packets: IPacket[] = [],
		resent: IPacket[] = [];
	let reconnected = false,
		dropping: number = sc.drop;
	const cycle = sc.reestablish
		? (markReady(pair), reestablishPair(pair))
		: undefined;
	if (cycle) await cycle();
	const makeSides = (): AssetSpliceUpdateTransport[] =>
		f.devices.map(
			({ store, party }, i): AssetSpliceUpdateTransport =>
				new AssetSpliceUpdateTransport(
					{ storage: store, root: party.root },
					assetUpdateTestHost(i),
					(x): { peer: string; originalInitiator: boolean } | undefined =>
						x === id
							? {
									peer: f.devices[1 - i].party.binding.nodeId,
									originalInitiator: i === 0
							  }
							: undefined,
					(): number => 600900,
					(_peer, type, wire): void => {
						packets.push({ from: i, type, wire });
						if (reconnected && type === M.REVOKE_AND_ACK)
							resent.push({ from: i, type, wire: Buffer.from(wire) });
					},
					async (): Promise<void> => {
						done.push(i);
					},
					(_id, err): void => {
						errors.push(err);
					}
				)
		);
	let sides = makeSides();
	const peerOf = (i: number): string => f.devices[1 - i].party.binding.nodeId;
	return {
		f,
		id,
		errors,
		done,
		unhandled,
		resent,
		async pump(until: () => boolean): Promise<void> {
			let idle = 0;
			for (let tries = 0; tries < 4000 && !until() && idle < 200; tries++) {
				const msg = packets.shift();
				if (msg) {
					idle = 0;
					if (dropping && msg.type === M.REVOKE_AND_ACK) {
						dropping--;
						continue;
					}
					const to = sides[1 - msg.from];
					if (msg.type === BEIGNET_CUSTOM_MESSAGE_TYPE)
						to.custom(
							peerOf(1 - msg.from),
							decodeCustomMessage(msg.wire).payload
						);
					else if (!to.handle(peerOf(1 - msg.from), msg.type, msg.wire))
						unhandled.push(msg.from + ':' + msg.type);
				} else idle++;
				await new Promise<void>((resolve): void => {
					setImmediate(resolve);
				});
			}
		},
		async reconnect(): Promise<void> {
			for (const [i, side] of sides.entries()) side.disconnected(peerOf(i));
			packets.length = 0;
			if (cycle) await cycle();
			if (sc.crash) sides = makeSides();
			reconnected = true;
			for (const [i, side] of sides.entries()) side.resume(peerOf(i), id);
		},
		async start(i: number, changes: AssetUpdateChange[]): Promise<void> {
			await sides[i].start(id, changes);
		},
		heads(): string[] {
			return f.devices.map((d): string => {
				const h = d.store.assetSpliceUpdateHead(id);
				return `next=${h.nextNumber} inProgress=${!!h.inProgress}`;
			});
		},
		stage(i: number, name: string): string | undefined {
			return assetUpdateHistory(f.devices[i].store, id).stages.get(name);
		},
		dropped(): number {
			return sc.drop - dropping;
		},
		close(): void {
			for (const d of f.devices) d.store.close();
		}
	};
}

const add: AssetUpdateChange[] = [
	{
		kind: 'add',
		htlc: {
			offeredBy: 'local',
			id: 0n,
			amountMsat: 5000000n,
			cltvExpiry: 601000,
			paymentHash: sha256(Buffer.alloc(32, 13)),
			allocations: [{ assetId: '4c'.repeat(32), units: 3n }]
		}
	}
];
const fulfil: AssetUpdateChange[] = [
	{
		kind: 'fulfill',
		offeredBy: 'peer',
		id: 0n,
		preimage: Buffer.alloc(32, 13)
	}
];

/**
 * The round at height 1 up to the reconnect: device 0 starts the add, the
 * dropped revoke_and_acks leave `stuck` heads, and each side's stored
 * `1/local-revoke` is returned.
 */
async function secureWithoutRevocation(
	w: IWorld,
	drop: 1 | 2
): Promise<string[]> {
	await w.start(0, add);
	await w.pump((): boolean => false);
	assert.equal(w.dropped(), drop, 'the drops happened');
	assert.deepEqual(
		w.heads(),
		drop === 1
			? ['next=1 inProgress=true', 'next=2 inProgress=false']
			: ['next=1 inProgress=true', 'next=1 inProgress=true']
	);
	const first = [0, 1].map((i): string => w.stage(i, '1/local-revoke')!);
	assert(first.every(Boolean), 'both revocations stored before the reconnect');
	return first;
}

/** The replay healed the round: both done, no report, the stages kept. */
function assertReplayed(w: IWorld, first: string[]): void {
	assert.deepEqual(w.errors, []);
	assert.deepEqual(w.unhandled, []);
	assert.deepEqual([...w.done].sort(), [0, 1]);
	assert.deepEqual(w.heads(), [
		'next=2 inProgress=false',
		'next=2 inProgress=false'
	]);
	for (const i of [0, 1]) {
		assert.equal(w.stage(i, '1/local-revoke'), first[i], `side ${i} unchanged`);
		assert.equal(
			w.stage(1 - i, '1/peer-revoke'),
			first[i],
			`side ${1 - i} holds side ${i}'s first revocation`
		);
	}
	for (const i of [0, 1]) {
		const sent = w.resent.filter((p): boolean => p.from === i);
		assert(sent.length > 0, `device ${i} resent its revocation`);
		for (const p of sent)
			assert.equal(p.wire.toString('hex'), first[i], 'resent as first saved');
	}
}

/**
 * After the round at height 2, for each side X with peer Y: the stale
 * nonces (X's `1/local-revoke`) are not the renewed ones (X's last local
 * reservation at 2); Y holds the renewed ones; X offered exactly them and
 * Y took that offer; X's authority signed with each renewed nonce and
 * never claimed a stale one.
 */
function assertRenewedNonces(w: IWorld, first: string[]): void {
	for (const x of [0, 1]) {
		const y = 1 - x,
			sx = w.f.devices[x].store,
			sy = w.f.devices[y].store,
			stale = revokeNonces(first[x]),
			renewed = reservation(sx, w.id, true, '2') ?? [];
		assert.equal(renewed.length, stale.length, `side ${x}: renewed`);
		assert(
			stale.every(
				(s): boolean => !renewed.some((r): boolean => r.nonce === s.nonce)
			),
			`side ${x}: the stale nonces share none with the renewed`
		);
		assert.deepEqual(
			byTxid(reservation(sy, w.id, false, '2') ?? []),
			byTxid(renewed),
			`side ${y} holds side ${x}'s renewed nonces`
		);
		const offer = w.stage(x, '2/offer');
		assert(offer, `side ${x}: 2/offer`);
		const offered = (
			JSON.parse(Buffer.from(offer, 'hex').toString()) as { nonces: string[] }
		).nonces;
		assert.deepEqual(
			[...offered].sort(),
			renewed.map((r): string => r.nonce).sort(),
			`side ${x} offered the renewed nonces`
		);
		assert.equal(w.stage(y, '2/peer-offer'), offer);
		const a = authority(sx);
		for (const r of renewed)
			assert(
				a.read('commitment/nonce/' + r.nonce)?.result,
				`side ${x} signed with a renewed nonce`
			);
		for (const s of stale)
			assert.equal(
				a.read('commitment/nonce/' + s.nonce),
				null,
				`side ${x} never claimed a stale nonce`
			);
	}
}

describe('Asset update revocation replay after a reconnect (#2187 Step 6, R1c)', function () {
	this.timeout(90000);
	let dir: string | undefined;
	let w: IWorld | undefined;
	beforeEach((): void => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-revocation-replay-'));
	});
	afterEach((): void => {
		w?.close();
		w = undefined;
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	for (const [name, crash] of [
		[
			'RA1 (red at base). The first revoke_and_ack dropped, then the reestablish and a crash: the stored revocation is resent as first saved, both rounds done',
			true
		],
		[
			'RA2 (red at base). RA1 with a plain reconnect (the same update transports)',
			false
		]
	] as const)
		it(name, async (): Promise<void> => {
			w = await world(dir!, { drop: 1, reestablish: true, crash });
			const first = await secureWithoutRevocation(w, 1);
			await w.reconnect();
			await w.pump((): boolean => w!.done.length >= 2);
			assertReplayed(w, first);
			for (const d of w.f.devices)
				assert(
					reservation(d.store, w.id, true, '2'),
					'the renewal at height 2 kept'
				);
		});

	it('RA3 (red at base). RA2, then a fulfil round at height 2: offered, held and signed on the renewed nonces, never on the stale ones', async (): Promise<void> => {
		w = await world(dir!, { drop: 1, reestablish: true, crash: false });
		const first = await secureWithoutRevocation(w, 1);
		await w.reconnect();
		await w.pump((): boolean => w!.done.length >= 2);
		assertReplayed(w, first);
		await w.start(1, fulfil);
		await w.pump((): boolean => w!.done.length >= 4);
		assert.deepEqual(w.errors, []);
		assert.equal(w.done.length, 4);
		assert.deepEqual(w.heads(), [
			'next=3 inProgress=false',
			'next=3 inProgress=false'
		]);
		assertRenewedNonces(w, first);
	});

	it('RA4 (pin, green at base; control: RA1). RA1 with no reestablish: nothing renewed, the stored revocation resent, both rounds done', async (): Promise<void> => {
		w = await world(dir!, { drop: 1, reestablish: false, crash: true });
		const first = await secureWithoutRevocation(w, 1);
		await w.reconnect();
		await w.pump((): boolean => w!.done.length >= 2);
		assertReplayed(w, first);
		for (const d of w.f.devices)
			assert.equal(reservation(d.store, w.id, true, '2'), undefined);
	});

	it("RA5 (red at base). Both revoke_and_acks dropped, then the reestablish and a crash: each side's first revocation reaches the peer through the replay, then the next round signs on the renewed nonces", async (): Promise<void> => {
		w = await world(dir!, { drop: 2, reestablish: true, crash: true });
		const first = await secureWithoutRevocation(w, 2);
		for (const i of [0, 1])
			assert.equal(
				w.stage(i, '1/peer-revoke'),
				undefined,
				'no peer revocation'
			);
		await w.reconnect();
		await w.pump((): boolean => w!.done.length >= 2);
		assertReplayed(w, first);
		await w.start(1, fulfil);
		await w.pump((): boolean => w!.done.length >= 4);
		assert.deepEqual(w.errors, []);
		assert.deepEqual(w.heads(), [
			'next=3 inProgress=false',
			'next=3 inProgress=false'
		]);
		assertRenewedNonces(w, first);
	});
});
