/**
 * #2334: each live funding's proof bundle is stored once per channel, as an
 * `asset-update-bundle` journal event under the SHA-256 of its bytes, and a
 * round's secured members and peer exits name it as `{ bundle: hash }`
 * instead of carrying it.
 *
 * - T1: a round's stored rows do not grow by its bundles.
 * - T2: every reader gets the bytes the round wrote: the history's secured
 *   members, the batch's kept peer exits and the in-flight reader; each
 *   bundle precedes the first event that names it.
 * - T3: a journal of the earlier form (bundles inline, no bundle events)
 *   still reads, also mixed with the new form and across a round started
 *   in the earlier form.
 * - T4: a name with no bundle and a bundle of one hash with other bytes are
 *   refused.
 * - T5: a restore from a backup brings the bundles home.
 *
 * The fixture's bundles are 2 bytes, so each store's two funding sources
 * are wrapped to give each funding a distinct 64 KiB bundle. Members the
 * base lacks are reached through casts, so a red run shows the assertion.
 */
import { strict as assert } from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { isDeepStrictEqual } from 'util';
import Database from 'better-sqlite3';
import {
	setupFundedAssetUpdatePair,
	assetUpdateTestHost
} from './helpers/asset-splice-update';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { sha256 } from '../../src/lightning/crypto/provider';
import {
	assetUpdateHistory,
	inFlightAssetUpdates
} from '../../src/lightning/storage/asset-update-history';
import type { AssetSpliceUpdateBatch } from '../../src/lightning/channel/asset-splice-update-batch';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import { performAssetChannelRestore } from '../../src/cli/restore';
import { writeBackupMac } from '../../src/cli/backup-mac';

const SIZE = 64 * 1024;
const MAC = Buffer.alloc(32, 79);
type Fixture = Awaited<ReturnType<typeof setupFundedAssetUpdatePair>>;
type Device = Fixture['f']['devices'][number];
type Member = { fundingTxid: string; fundingProofs: unknown };
interface IRow {
	kind: string;
	id?: string;
	digest?: string;
	hash?: string;
	bytes?: string;
	stage?: string;
	height?: string;
	members?: Member[];
}

/** A distinct bundle of SIZE bytes for each of the fixture's 2-byte bundles. */
const grown = (small: string): string =>
	Buffer.alloc(SIZE, Buffer.from(small, 'hex')).toString('hex');
const hashOf = (bundle: string): string =>
	sha256(Buffer.from(bundle, 'hex')).toString('hex');

/** Give each funding of the store's round sources its grown bundle. */
function grow(store: SqliteStorage): void {
	const opening = store.loadFinalDaemonOpening.bind(store),
		info = store.loadAssetSpliceFundingInfo.bind(store);
	const big = <T extends { fundingProofs: string }>(b: T): T => ({
		...b,
		fundingProofs: grown(b.fundingProofs)
	});
	store.loadFinalDaemonOpening = ((id: string) => {
		const o = opening(id),
			e = o?.session.assetEvidence;
		return o && e
			? { ...o, session: { ...o.session, assetEvidence: big(e) } }
			: o;
	}) as typeof store.loadFinalDaemonOpening;
	store.loadAssetSpliceFundingInfo = ((id: string, closing?: string) => {
		const v = info(id, closing);
		return {
			...v,
			...(v.active && {
				active: { ...v.active, candidate: big(v.active.candidate) }
			}),
			pending: v.pending.map((p) => ({ ...p, candidate: big(p.candidate) }))
		};
	}) as typeof store.loadAssetSpliceFundingInfo;
}

/**
 * The earlier build's writer: each event appended as the base stores it,
 * a member's named bundle inline and no bundle event. The returned
 * function puts the store's own append back.
 */
function earlierBuild(store: SqliteStorage): () => void {
	const append = store.appendAssetSpliceEvent.bind(store),
		kept = new Map<string, string>();
	const inline = (m: Member): Member =>
		typeof m.fundingProofs === 'string'
			? m
			: {
					...m,
					fundingProofs: kept.get(
						(m.fundingProofs as { bundle: string }).bundle
					)!
			  };
	store.appendAssetSpliceEvent = ((id: string, head, event: IRow) => {
		if (event.kind === 'asset-update-bundle') {
			kept.set(event.hash!, event.bytes!);
			return head;
		}
		if (event.kind === 'asset-update-secured')
			event = { ...event, members: event.members!.map(inline) };
		if (event.kind === 'asset-update-stage' && event.stage === 'peer-exits') {
			const v = JSON.parse(Buffer.from(event.bytes!, 'hex').toString()) as {
				members: Member[];
			};
			event = {
				...event,
				bytes: Buffer.from(
					JSON.stringify({ ...v, members: v.members.map(inline) })
				).toString('hex')
			};
		}
		return append(id, head, event);
	}) as typeof store.appendAssetSpliceEvent;
	return () => {
		delete (store as unknown as Record<string, unknown>).appendAssetSpliceEvent;
	};
}

const PREIMAGE = Buffer.alloc(32, 13);
const adds = (i: number): AssetUpdateChange[] => [
	{
		kind: 'add',
		htlc: {
			id: 0n,
			offeredBy: i ? 'peer' : 'local',
			amountMsat: 5000000n,
			cltvExpiry: 601000,
			paymentHash: sha256(PREIMAGE),
			allocations: [{ assetId: '4c'.repeat(32), units: 3n }]
		}
	},
	{
		kind: 'add',
		htlc: {
			id: 0n,
			offeredBy: i ? 'local' : 'peer',
			amountMsat: 2000000n,
			cltvExpiry: 601010,
			paymentHash: sha256(PREIMAGE),
			allocations: []
		}
	}
];
const settle =
	(id: bigint) =>
	(i: number): AssetUpdateChange[] => [
		{
			kind: 'fulfill',
			offeredBy: i ? 'local' : 'peer',
			id,
			preimage: PREIMAGE
		}
	];
const fee = (feeratePerKw: number) => (): AssetUpdateChange[] => [
	{ kind: 'fee', feeratePerKw }
];

/** Plain data, as JSON gives it, so key order and undefined fields do not count. */
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

type Batch = AssetSpliceUpdateBatch;
interface IInside {
	stage(name: string): Buffer | undefined;
	peerExits(): { members: Member[] };
}
/** The batch's private members, reached by name. */
const inside = (b: Batch): IInside => b as unknown as IInside;

describe('asset update rounds store each funding bundle once (#2334)', function () {
	this.timeout(200000);
	let dir: string, s: Fixture, id: string;
	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-update-bundles-'));
		s = await setupFundedAssetUpdatePair(dir);
		id = s.f.id;
		for (const d of s.f.devices) grow(d.store);
	});
	afterEach(() => {
		for (const d of s?.f.devices ?? []) d.store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** The grown bundle of each funding, by its txid. */
	const bundles = (): Map<string, string> => {
		const e = s.f.evidence(0);
		return new Map([
			[e.parent.fundingTxid, grown(e.parent.fundingProofs)],
			[e.candidate.fundingTxid, grown(e.candidate.fundingProofs)]
		]);
	};
	const records = (d: Device): IRow[] =>
		d.store.readAssetSpliceJournal<IRow>(id).records;
	/** The channel's asset splice rows in SQLite, in order. */
	const rows = (d: Device): { sequence: number; size: number }[] =>
		(d.store as unknown as { db: Database.Database }).db
			.prepare(
				"SELECT sequence, length(record) AS size FROM final_lifecycle_log WHERE scope='asset-splice' AND channel_id=? ORDER BY sequence"
			)
			.all(id) as { sequence: number; size: number }[];
	const stored = (rs: { size: number }[]): number =>
		rs.reduce((n, r) => n + r.size, 0);
	const stageMembers = (r: IRow): Member[] =>
		(
			JSON.parse(Buffer.from(r.bytes!, 'hex').toString()) as {
				members: Member[];
			}
		).members;
	/** Each round event's members, with the event's index. */
	const named = (rs: IRow[]): { at: number; height: string; m: Member }[] =>
		rs.flatMap((r, at) =>
			(r.kind === 'asset-update-secured'
				? r.members!
				: r.kind === 'asset-update-stage' && r.stage === 'peer-exits'
				? stageMembers(r)
				: []
			).map((m) => ({ at, height: r.height!, m }))
		);

	/** One round on both devices; `inFlight` runs once both signed the peer's commitment. */
	async function round(
		height: bigint,
		ops: (i: number) => AssetUpdateChange[],
		inFlight?: (b: Batch[]) => void
	): Promise<Batch[]> {
		const hosts = [assetUpdateTestHost(0), assetUpdateTestHost(1)];
		const b = s.f.devices.map((d, i) =>
			d.store.assetSpliceUpdateBatch(
				id,
				d.party.root,
				height,
				ops(i),
				() => 600900
			)
		);
		const offers = b.map((x) => x.offer());
		b.forEach((x, i) => x.acceptOffer(offers[1 - i]));
		const shares = (await Promise.all(
			b.map((x, i) => x.signAssetShares(hosts[i]))
		)) as [Buffer, Buffer];
		const children = (await Promise.all(
			b.map((x, i) => x.signAssetHtlcs(hosts[i], shares))
		)) as [Buffer, Buffer];
		for (const [i, x] of b.entries())
			await x.verifyAssetShares(hosts[i], shares, children);
		const wires = b.map((x) => x.commitments());
		inFlight?.(b);
		for (const [i, x] of b.entries())
			await x.acceptCommitments(hosts[i], wires[1 - i]);
		const revokes = b.map((x) => x.revocation());
		b.forEach((x, i) => x.receiveRevocation(revokes[1 - i]));
		return b;
	}

	/** The history's members are the stored ones with each bundle's bytes in place, in the same key order. */
	function readsAsWritten(d: Device): void {
		const want = bundles(),
			history = assetUpdateHistory(d.store, id);
		const secured = records(d).filter((r) => r.kind === 'asset-update-secured');
		assert(secured.length > 0);
		for (const r of secured) {
			const state = history.states.get(BigInt(r.height!))!;
			assert.equal(state.members.length, r.members!.length);
			for (const [i, m] of state.members.entries()) {
				assert(
					m.fundingProofs === want.get(m.fundingTxid),
					`height ${r.height} member ${i} holds its funding's bundle`
				);
				assert(
					JSON.stringify(m) ===
						JSON.stringify({
							...r.members![i],
							fundingProofs: m.fundingProofs
						}),
					`height ${r.height} member ${i} reads as written`
				);
			}
		}
	}

	it('T1: stores each bundle once and names it from every round, so a round does not grow by its bundles', async () => {
		const [d0, d1] = s.f.devices;
		const start = rows(d0).length;
		await round(1n, adds);
		const first = rows(d0).slice(start);
		await round(2n, settle(0n));
		const second = rows(d0).slice(start + first.length);
		// The base stores about 8 bytes a member a round per byte of bundle
		// (hex in the secured member, hex of JSON of hex in the peer exits,
		// then base64): about 1 MiB a round here.
		assert(
			stored(second) < SIZE,
			`round 2 stored ${stored(second)} bytes, a bundle is ${SIZE}`
		);
		// Round 1 holds the two bundles once each, in hex then base64.
		assert(
			stored(first) < 2 * ((2 * SIZE * 4) / 3) + SIZE,
			`round 1 stored ${stored(first)} bytes`
		);
		const want = [...bundles().values()].map(hashOf).sort();
		for (const d of [d0, d1]) {
			const rs = records(d);
			assert.deepEqual(
				rs
					.filter((r) => r.kind === 'asset-update-bundle')
					.map((r) => r.hash)
					.sort(),
				want,
				'one bundle event per funding'
			);
			const members = named(rs);
			// Two rounds, two events a round, two members an event.
			assert.equal(members.length, 8);
			for (const { m } of members)
				assert.deepEqual(m.fundingProofs, {
					bundle: hashOf(bundles().get(m.fundingTxid)!)
				});
		}
	});

	it('T2: every reader gets the bytes the round wrote, and each bundle precedes the first event naming it', async () => {
		await round(1n, adds);
		await round(2n, settle(0n), (b) => {
			for (const [i, x] of b.entries()) {
				const d = s.f.devices[i],
					exits = inside(x).peerExits();
				// The batch's own check before it signs, made here as bytes.
				assert(
					inside(x)
						.stage('peer-exits')
						?.equals(Buffer.from(JSON.stringify(exits))),
					'the kept peer exits are the packed ones'
				);
				const flight = inFlightAssetUpdates(assetUpdateHistory(d.store, id));
				assert.deepEqual([...flight.keys()], [2n]);
				assert(
					isDeepStrictEqual(
						plain(flight.get(2n)!.members),
						plain(exits.members)
					),
					'the in-flight reader gives the peer exits packed'
				);
			}
		});
		for (const d of s.f.devices) {
			readsAsWritten(d);
			const rs = records(d);
			for (const [at, r] of rs.entries())
				if (r.kind === 'asset-update-bundle')
					for (const n of named(rs))
						if ((n.m.fundingProofs as { bundle?: string }).bundle === r.hash)
							assert(n.at > at, 'a bundle precedes every event naming it');
		}
		// A restart reads the same: the replayed signatures and revocation
		// come back, and a third round runs on the reopened stores.
		for (const d of s.f.devices) {
			d.store.close();
			d.store = SqliteStorage.openFinalWallet(d.file, d.party.binding);
			grow(d.store);
			readsAsWritten(d);
		}
		await round(3n, fee(260));
		for (const d of s.f.devices) readsAsWritten(d);
	});

	it('T3: a journal of the earlier form still reads, also mixed and across a round begun in it', async () => {
		const restore = s.f.devices.map((d) => earlierBuild(d.store));
		await round(1n, adds);
		// Round 2 begins on the earlier build and is secured on this one.
		await round(2n, settle(0n), () => restore.forEach((r) => r()));
		await round(3n, fee(260));
		const want = [...bundles().values()].map(hashOf).sort();
		for (const d of s.f.devices) {
			const rs = records(d);
			const forms = named(rs).map(
				({ height, m }) =>
					height +
					':' +
					(typeof m.fundingProofs === 'string' ? 'inline' : 'named')
			);
			// Round 1 and round 2's peer exits inline; round 2's secured
			// state and round 3 named.
			assert.deepEqual(
				[...new Set(forms)],
				['1:inline', '2:inline', '2:named', '3:named']
			);
			const bundleEvents = rs.filter((r) => r.kind === 'asset-update-bundle');
			assert.deepEqual(bundleEvents.map((r) => r.hash).sort(), want);
			readsAsWritten(d);
		}
	});

	it('T4: refuses a name with no bundle and a bundle of one hash with other bytes', async () => {
		await round(1n, adds);
		const [d0, d1] = s.f.devices;
		// Round 2 signed on both sides, then on d1 a secured state at 2 that
		// names a bundle the journal does not hold: the read refuses it, and
		// the round stops there.
		await assert.rejects(
			round(2n, fee(260), () => {
				const one = records(d1).find((r) => r.kind === 'asset-update-secured')!;
				const forged = {
					...one,
					height: '2',
					digest: assetUpdateHistory(d1.store, id).digests.get(2n)!,
					members: one.members!.map(
						(m, i): Member =>
							i ? m : { ...m, fundingProofs: { bundle: 'ee'.repeat(32) } }
					)
				};
				d1.store.appendAssetSpliceEvent(
					id,
					d1.store.readAssetSpliceJournal(id),
					forged
				);
				assert.throws(
					() => assetUpdateHistory(d1.store, id),
					/^Error: Missing asset update funding bundle$/
				);
			}),
			/^Error: Missing asset update funding bundle$/
		);
		// On d0, a second bundle event under a held hash with other bytes.
		const held = records(d0).find((r) => r.kind === 'asset-update-bundle');
		assert(held, 'a bundle event');
		d0.store.appendAssetSpliceEvent(id, d0.store.readAssetSpliceJournal(id), {
			kind: 'asset-update-bundle',
			hash: held.hash,
			bytes: '00'
		});
		assert.throws(
			() => assetUpdateHistory(d0.store, id),
			/^Error: Invalid asset update funding bundle$/
		);
	});

	it('T5: a restore from a backup taken after the rounds brings every bundle home', async () => {
		// A repair needs a ready opening, as after channel_ready.
		const ready = s.f.devices.map((d) =>
			d.store.finalOpeningChannelReady(id, d.party.root)
		);
		s.f.devices.forEach((d, i) =>
			d.store.rememberFinalPeerChannelReady(id, ready[1 - i])
		);
		await round(1n, adds);
		await round(2n, settle(0n));
		const lock = path.join(dir, 'restore.lock');
		for (const [i, d] of s.f.devices.entries()) {
			const backup = path.join(dir, `backup-${i}.db`);
			await d.store.backup(backup);
			await writeBackupMac(MAC, backup);
			const journal = d.store.readAssetSpliceJournal(id),
				history = assetUpdateHistory(d.store, id);
			d.store.close();
			const target = new Database(d.file);
			try {
				for (const t of [
					'final_opening_candidates',
					'channel_key_indices',
					'final_lifecycle_log'
				])
					target.prepare(`DELETE FROM ${t} WHERE channel_id=?`).run(id);
			} finally {
				target.close();
			}
			const result = await performAssetChannelRestore(
				backup,
				d.file,
				lock,
				d.party.binding,
				id,
				MAC
			);
			assert.equal(result.openingRestored, true);
			assert.equal(result.currentSequence, journal.sequence);
			d.store = SqliteStorage.openFinalWallet(d.file, d.party.binding);
			grow(d.store);
			assert(
				isDeepStrictEqual(d.store.readAssetSpliceJournal(id), journal),
				'the journal comes home'
			);
			assert(
				isDeepStrictEqual(assetUpdateHistory(d.store, id), history),
				'the history reads as before'
			);
			assert.equal(
				records(d).filter((r) => r.kind === 'asset-update-bundle').length,
				2,
				'both bundles come home'
			);
			readsAsWritten(d);
		}
		await round(3n, fee(260));
	});
});
