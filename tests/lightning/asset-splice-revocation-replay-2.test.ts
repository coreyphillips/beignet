/**
 * #2187 Step 6, R1c, batch level: the guard on a replayed `local-revoke`.
 * A round at height 1 is secured on both devices; device 0's first
 * revocation is rewritten on its way to the journal (or not), then the
 * reestablish build (`assetSpliceReconnect`) renews device 0's nonces for
 * height 2, so the recomputed revocation differs from the stored one in
 * those nonces as well. Then a second `revocation()`, and the same call on
 * a new batch at height 1 (a restart).
 *
 * - RF1 to RF4 (pins, green at base; control: the comparison dropped, which
 *   resends the rewritten bytes): another secret (RF1), point (RF2) or
 *   funding order (RF3), or one member dropped (RF4): both calls throw
 *   "Conflicting asset update replay".
 * - RF5 (red at base): only the nonces rewritten: both calls return the
 *   stored bytes, and the stage is unchanged.
 * - RF6 (red at base): no rewrite, the renewal only (the replay after a
 *   reconnect): both calls return the stored bytes.
 *
 * In every case the calls write nothing: the journal's record count, the
 * authority's claim count and the height 2 reservations stay as they were.
 */
import { strict as assert } from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
	assetUpdateTestHost,
	setupFundedAssetUpdatePair
} from './helpers/asset-splice-update';
import type { AssetSpliceUpdateBatch } from '../../src/lightning/channel/asset-splice-update-batch';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import {
	decodeRevokeAndAckMessage,
	encodeRevokeAndAckMessage
} from '../../src/lightning/message/channel-commitment';
import { sha256 } from '../../src/lightning/crypto/provider';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';

type Revocation = ReturnType<typeof decodeRevokeAndAckMessage>;
interface IStageEvent {
	kind: string;
	stage?: string;
	bytes?: string;
}
type Append = (id: string, head: unknown, event: IStageEvent) => unknown;
interface ICounts {
	journal: number;
	claims: number;
	reservationsAt2: number;
}
interface IRecord {
	kind: string;
	local?: boolean;
	height?: string;
	values?: { nonce: string }[];
}

const CONFLICT = 'Conflicting asset update replay';
const enc = (m: Revocation): Buffer => encodeRevokeAndAckMessage(m);
const cases: {
	name: string;
	alter?: (m: Revocation) => Buffer;
	resent: boolean;
}[] = [
	{
		name: 'RF1 (pin, green at base). Another secret: refused',
		alter: (m): Buffer => {
			m.perCommitmentSecret[0] ^= 1;
			return enc(m);
		},
		resent: false
	},
	{
		name: 'RF2 (pin, green at base). Another next point: refused',
		alter: (m): Buffer => {
			m.nextPerCommitmentPoint = Buffer.from(
				'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
				'hex'
			);
			return enc(m);
		},
		resent: false
	},
	{
		name: 'RF3 (pin, green at base). The funding txids swapped, the nonces in place: refused',
		alter: (m): Buffer => {
			const n = m.nextLocalNonces!;
			const t = n[0].fundingTxid;
			n[0].fundingTxid = n[1].fundingTxid;
			n[1].fundingTxid = t;
			return enc(m);
		},
		resent: false
	},
	{
		name: 'RF4 (pin, green at base). One member dropped: refused with the text',
		alter: (m): Buffer => {
			m.nextLocalNonces = [m.nextLocalNonces![0]];
			return enc(m);
		},
		resent: false
	},
	{
		name: 'RF5 (red at base). Only the nonces rewritten: the stored bytes resent',
		alter: (m): Buffer => {
			const n = m.nextLocalNonces!;
			const t = n[0].nonce;
			n[0].nonce = n[1].nonce;
			n[1].nonce = t;
			return enc(m);
		},
		resent: true
	},
	{
		name: 'RF6 (red at base). No rewrite, the renewal only: the stored bytes resent, also after a restart',
		resent: true
	}
];

function counts(store: SqliteStorage, id: string): ICounts {
	const a = (
		store as unknown as {
			requireOpeningAuthority(): {
				db: { prepare(sql: string): { get(): { c: number } } };
			};
		}
	).requireOpeningAuthority();
	const recs = store.readAssetSpliceJournal<IRecord>(id).records;
	return {
		journal: recs.length,
		claims: a.db.prepare('SELECT count(*) AS c FROM claims').get().c,
		reservationsAt2: recs.filter(
			(r): boolean =>
				r.kind === 'asset-reconnect-nonces' && !!r.local && r.height === '2'
		).length
	};
}
/** The call's bytes, or the text it threw. */
function outcome(call: () => Buffer): Buffer | string {
	try {
		return call();
	} catch (e) {
		return (e as Error).message;
	}
}

describe('Asset update revocation replay, the guard at batch level (#2187 Step 6, R1c)', function () {
	this.timeout(90000);
	for (const c of cases)
		it(c.name, async (): Promise<void> => {
			const dir = fs.mkdtempSync(
				path.join(os.tmpdir(), 'asset-revocation-replay-2-')
			);
			const f = await setupFundedAssetUpdatePair(dir, 5);
			try {
				const id = f.f.id;
				const ops = (i: number): AssetUpdateChange[] => [
					{
						kind: 'add',
						htlc: {
							id: 0n,
							offeredBy: i ? 'peer' : 'local',
							paymentHash: sha256(Buffer.alloc(32, 33)),
							cltvExpiry: 601100,
							amountMsat: 4000000n,
							allocations: [{ assetId: '4c'.repeat(32), units: 2n }]
						}
					}
				];
				const batches = f.f.devices.map(
					(d, i): AssetSpliceUpdateBatch =>
						d.store.assetSpliceUpdateBatch(
							id,
							d.party.root,
							1n,
							ops(i),
							(): number => 600900
						)
				);
				const offers = batches.map((b): Buffer => b.offer());
				batches.forEach((b, i): void => {
					b.acceptOffer(offers[1 - i]);
				});
				const h = [assetUpdateTestHost(0), assetUpdateTestHost(1)];
				const joins = (await Promise.all(
					batches.map((b, i): Promise<Buffer> => b.signAssetShares(h[i]))
				)) as [Buffer, Buffer];
				const kids = (await Promise.all(
					batches.map((b, i): Promise<Buffer> => b.signAssetHtlcs(h[i], joins))
				)) as [Buffer, Buffer];
				await Promise.all(
					batches.map(
						(b, i): Promise<void> => b.verifyAssetShares(h[i], joins, kids)
					)
				);
				const commits = batches.map((b): Buffer[] => b.commitments());
				await Promise.all(
					batches.map(
						(b, i): Promise<void> => b.acceptCommitments(h[i], commits[1 - i])
					)
				);
				const d0 = f.f.devices[0],
					store = d0.store,
					target = store as unknown as { appendAssetSpliceEvent: Append },
					orig: Append = target.appendAssetSpliceEvent.bind(store);
				let forged: Buffer | undefined;
				const alter = c.alter;
				if (alter)
					target.appendAssetSpliceEvent = (a, head, e): unknown => {
						if (e.kind === 'asset-update-stage' && e.stage === 'local-revoke') {
							forged = alter(
								decodeRevokeAndAckMessage(Buffer.from(e.bytes!, 'hex'), {
									finalTaproot: true
								})
							);
							e = { ...e, bytes: forged.toString('hex') };
						}
						return orig(a, head, e);
					};
				const first = batches[0].revocation();
				target.appendAssetSpliceEvent = orig;
				const stored = forged ?? first;
				const stage = (): string | undefined =>
					assetUpdateHistory(store, id).stages.get('1/local-revoke');
				assert.equal(stage(), stored.toString('hex'));
				// The reestablish build renews device 0's nonces for height 2.
				store.assetSpliceReconnect(id, d0.party.root, false);
				const renewed =
					store
						.readAssetSpliceJournal<IRecord>(id)
						.records.filter(
							(r): boolean =>
								r.kind === 'asset-reconnect-nonces' &&
								!!r.local &&
								r.height === '2'
						)
						.at(-1)?.values ?? [];
				const kept = decodeRevokeAndAckMessage(first, {
					finalTaproot: true
				}).nextLocalNonces!.map((n): string => n.nonce.toString('hex'));
				assert.equal(renewed.length, kept.length, 'renewed at height 2');
				assert(
					renewed.every((r): boolean => !kept.includes(r.nonce)),
					'the renewal changed every nonce'
				);
				const before = counts(store, id);
				const again = outcome((): Buffer => batches[0].revocation());
				const after = counts(store, id);
				const restart = outcome(
					(): Buffer =>
						store
							.assetSpliceUpdateBatch(
								id,
								d0.party.root,
								1n,
								ops(0),
								(): number => 600900
							)
							.revocation()
				);
				assert.deepEqual(after, before, 'the second call wrote nothing');
				assert.deepEqual(
					counts(store, id),
					before,
					'the restart wrote nothing'
				);
				assert.equal(stage(), stored.toString('hex'), 'the stage unchanged');
				for (const out of [again, restart])
					if (c.resent) {
						assert(Buffer.isBuffer(out), String(out));
						assert(out.equals(stored), 'the stored bytes resent');
					} else assert.equal(out, CONFLICT);
			} finally {
				for (const d of f.f.devices) d.store.close();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});
});
