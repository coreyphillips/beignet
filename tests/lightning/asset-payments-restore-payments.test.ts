/**
 * #2187 Step 7, contract section 9 with v1.1 (7b.1): `restore
 * asset-channel` with payments in flight, proven with no new code (green
 * at base by design, section 0.4). Each case takes the frame before the
 * payment, closes the node's store, deletes the three tables' rows of the
 * channel (as tests/cli/asset-channel-restore.test.ts does), repairs with
 * `performAssetChannelRestore`, reopens the store and crashes the node
 * onto it.
 *
 * - R1 (5, 6): a forward with its outbox add pending and B's own part to C
 *   pending at the next id: the repair answers the opening restored and
 *   the journal as before; after the start each add goes out under its
 *   own id, no id reused; the forward settles once, B's payment COMPLETED
 *   once, one history row. Once more through an authenticated database
 *   backup (v1.1 NIT-8).
 * - R2: C's fulfil irrevocable with B's delivery refused once (O7's
 *   recipe): after the repair it is delivered once, the preimage committed
 *   and F settled once.
 * - R3: R's sponsored claim on S's commitment with its coin kept (6c3's
 *   heldWorld): after the repair the claim takes the same coin, which
 *   stays held.
 * - R4: with the opening deleted, openFinalWallet throws, and the links,
 *   rows and payments are unchanged; the journal after the repair is the
 *   one before.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import { join } from 'path';
import Database from 'better-sqlite3';
import { scratch, type IAssetTypePair } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	internals,
	payInvoice,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { QUOTE, profileForwardWorld } from './helpers/asset-payments-forward';
import { carrierSat, outputOfValue } from './helpers/asset-payments-chain';
import { outpointOf, pay } from './helpers/asset-payments-sponsor';
import { pointOf } from './helpers/asset-payments-raise';
import { heldWorld, held, prune } from './helpers/asset-payments-held';
import { performAssetChannelRestore } from '../../src/cli/restore';
import { writeBackupMac } from '../../src/cli/backup-mac';
import { writeAssetChannelFrame } from '../../src/cli/asset-channel-frame';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';

const MISSING = 'Original wallet is missing its authorized opening exit';
const TABLES = [
	'final_opening_candidates',
	'channel_key_indices',
	'final_lifecycle_log'
];
const MAC = Buffer.alloc(32, 79);
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);

type Source = 'frame' | 'backup';

/** The repair's source of side i's channel, taken now. */
async function takeSource(
	s: ReturnType<typeof scratch>,
	pair: IProfileNodePair,
	i: 0 | 1,
	kind: Source
): Promise<string> {
	const file = join(s.dir(), `${kind}-${i}.db`);
	if (kind === 'frame')
		writeAssetChannelFrame(file, MAC, () =>
			pair.p.stores[i].createAssetChannelRecoveryFrame(pair.p.id)
		);
	else {
		await pair.p.stores[i].backup(file);
		await writeBackupMac(MAC, file);
	}
	return file;
}

/** A table's rows as JSON text, read from the file with no store open. */
function rowsOfTable(file: string, sql: string): string[] {
	const db = new Database(file, { readonly: true });
	try {
		return (db.prepare(sql).all() as unknown[]).map((r): string =>
			JSON.stringify(r, (_k, v) => (Buffer.isBuffer(v) ? v.toString('hex') : v))
		);
	} finally {
		db.close();
	}
}

interface IRepaired {
	/** What openFinalWallet threw before the repair. */
	threw?: string;
	result: { openingRestored: boolean; currentSequence: number };
	sequenceBefore: number;
	sequenceAfter: number;
	/** Links, forward rows and payments, before the open and after it threw. */
	tables: [string[], string[]];
}

/**
 * Close side i's node and store, delete the channel's three tables' rows,
 * try to open the wallet, repair from `source`, reopen the store into the
 * pair and crash side i onto it (no reconnect).
 */
async function deleteAndRepair(
	s: ReturnType<typeof scratch>,
	pair: IProfileNodePair,
	tp: IAssetTypePair,
	i: 0 | 1,
	source: string
): Promise<IRepaired> {
	const id = pair.p.id;
	const file = tp.files[i];
	const sequenceBefore = pair.p.stores[i].readAssetSpliceJournal(id).sequence;
	const node = (i === pair.sender.side ? pair.sender : pair.receiver)
		.node as unknown as { destroy(): void; removeAllListeners(): void };
	node.removeAllListeners();
	node.destroy();
	node.destroy = (): void => undefined;
	pair.p.stores[i].close();
	const db = new Database(file);
	for (const t of TABLES)
		db.prepare(`DELETE FROM ${t} WHERE channel_id=?`).run(id);
	db.close();
	const read = (): string[] => [
		...rowsOfTable(file, 'SELECT * FROM forwarded_htlcs ORDER BY 1'),
		...rowsOfTable(
			file,
			"SELECT * FROM metadata WHERE key LIKE 'asset_forward:row:%' ORDER BY key"
		),
		...rowsOfTable(file, 'SELECT * FROM payments ORDER BY 1')
	];
	const tablesBefore = read();
	let threw: string | undefined;
	try {
		SqliteStorage.openFinalWallet(file, tp.bindings[i]).close();
	} catch (err) {
		threw = (err as Error).message;
	}
	const tablesAfter = read();
	const result = await performAssetChannelRestore(
		source,
		file,
		join(s.dir(), 'restore.lock'),
		tp.bindings[i],
		id,
		MAC
	);
	const store = SqliteStorage.openFinalWallet(file, tp.bindings[i]);
	pair.p.stores[i] = store;
	await pair.crash(i, { connect: false });
	return {
		threw,
		result,
		sequenceBefore,
		sequenceAfter: store.readAssetSpliceJournal(id).sequence,
		tables: [tablesBefore, tablesAfter]
	};
}

describe('Routed asset payments: restore asset-channel with payments in flight (#2187 Step 7, section 9 with v1.1, R1 to R4)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-restore-payments-');
	afterEach(() => s.release());

	for (const [generation, kind] of [
		[5, 'frame'],
		[6, 'frame'],
		[5, 'backup']
	] as const)
		it(`R1 (${generation}, ${kind}). a forward's outbox add and B's own part pending at the next id: after the repair each goes out under its own id, the forward settles once, B's payment COMPLETED once, one history row`, async () => {
			await withPaymentsSwitch(async () => {
				let tp: IAssetTypePair | undefined;
				const w = await profileForwardWorld(s, {
					generation,
					afterTypePair: (x): void => {
						tp = x;
					}
				});
				const B = w.B.side;
				const source = await takeSource(s, w.pair, B, kind);
				const k = w.nextId();
				const inv = w.invoice();
				w.lane.add({
					scid: w.alias(),
					hash: inv.paymentHash,
					secret: inv.paymentSecret
				});
				const own = w.invoice();
				payInvoice(w.pair, own);
				// Both adds in the outbox, cut before their round.
				w.cut();
				expect(w.nextId()).to.equal(k + 2n);
				const r = await deleteAndRepair(s, w.pair, tp!, B, source);
				expect(r.threw).to.equal(MISSING);
				expect(r.result.openingRestored).to.equal(true);
				expect(r.result.currentSequence).to.equal(r.sequenceBefore);
				expect(r.sequenceAfter).to.equal(r.sequenceBefore);
				await w.reconnect();
				await w.settle();
				await w.settle();
				expect(
					w.pair.asked[w.C.side].map((a) =>
						String((a as { htlcId: bigint }).htlcId)
					)
				).to.deep.equal([String(k), String(k + 1n)]);
				expect(w.nextId()).to.equal(k + 2n);
				expect(w.lane.fulfilled.length).to.equal(1);
				expect(w.B.node.getPayment(own.paymentHash)?.status).to.equal(
					'COMPLETED'
				);
				expect(
					w.B.node
						.listPayments()
						.filter((p) => p.paymentHash.equals(own.paymentHash)).length
				).to.equal(1);
				expect(w.pair.received[w.C.side].sort()).to.deep.equal(
					[hex8(inv.paymentHash), hex8(own.paymentHash)].sort()
				);
				expect(w.history().length).to.equal(1);
				expect(w.links()).to.deep.equal([]);
				w.close();
			});
		});

	it("R2. C's fulfil irrevocable with B's delivery refused once: after the repair it is delivered once, the preimage committed, F settled once", async () => {
		await withPaymentsSwitch(async () => {
			let tp: IAssetTypePair | undefined;
			const w = await profileForwardWorld(s, {
				generation: 5,
				afterTypePair: (x): void => {
					tp = x;
				}
			});
			const B = w.B.side;
			const source = await takeSource(s, w.pair, B, 'frame');
			const node = internals(w.B.node) as unknown as Record<
				string,
				(...a: unknown[]) => unknown
			>;
			const own = node.handleHtlcFulfilled.bind(w.B.node);
			let once = true;
			node.handleHtlcFulfilled = (...a: unknown[]): unknown => {
				if (once) {
					once = false;
					throw new Error('consumer down');
				}
				return own(...a);
			};
			const inv = w.invoice();
			w.lane.add({
				scid: QUOTE,
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			await w.settle();
			expect(once).to.equal(false);
			expect(w.lane.fulfilled).to.deep.equal([]);
			const r = await deleteAndRepair(s, w.pair, tp!, B, source);
			expect(r.result.openingRestored).to.equal(true);
			await w.reconnect();
			await w.settle();
			await w.block();
			expect(w.lane.fulfilled.length).to.equal(1);
			expect(
				!!w.B.store.loadPreimage(inv.paymentHash.toString('hex'))
			).to.equal(true);
			expect(w.history().length).to.equal(1);
			expect(w.links()).to.deep.equal([]);
			w.close();
		});
	});

	it("R3. R's sponsored claim on S's commitment with its coin kept: after the repair the claim takes the same coin, which stays held", async () => {
		await withPaymentsSwitch(async () => {
			let tp: IAssetTypePair | undefined;
			const c = await heldWorld(s, {
				generation: 5,
				coins: { R: [100_000, 50_000, 5_000] },
				afterTypePair: (x): void => {
					tp = x;
				}
			});
			try {
				const R = c.R;
				const source = await takeSource(s, c.w, R, 'frame');
				c.refuseFulfils(R);
				await pay(c, 0);
				await prune(c, R);
				const parent = c.exit(c.S);
				const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
				const h = await c.mine(parent);
				const first = c.spends(R, at).slice(-1)[0];
				const coin = first.ins.slice(1).map(pointOf);
				expect(coin).to.have.length(1);
				const r = await deleteAndRepair(s, c.w, tp!, R, source);
				expect(r.result.openingRestored).to.equal(true);
				await c.w.reconnect();
				await c.advanceTo(h + 1);
				const again = c.spends(R, at).slice(-1)[0];
				expect(again.ins.slice(1).map(pointOf)).to.deep.equal(coin);
				expect(held(c, R).has(coin[0])).to.equal(true);
			} finally {
				c.close();
			}
		});
	});

	it('R4. the opening deleted: openFinalWallet throws, the links, rows and payments unchanged; the journal after the repair is the one before', async () => {
		await withPaymentsSwitch(async () => {
			let tp: IAssetTypePair | undefined;
			const w = await profileForwardWorld(s, {
				generation: 5,
				afterTypePair: (x): void => {
					tp = x;
				}
			});
			const B = w.B.side;
			const source = await takeSource(s, w.pair, B, 'frame');
			const inv = w.invoice({ hold: true });
			w.lane.add({
				scid: w.alias(),
				hash: inv.paymentHash,
				secret: inv.paymentSecret
			});
			await w.settle();
			expect(w.links().length).to.equal(1);
			const r = await deleteAndRepair(s, w.pair, tp!, B, source);
			expect(r.threw).to.equal(MISSING);
			expect(r.tables[1]).to.deep.equal(r.tables[0]);
			expect(r.tables[0].length).to.be.greaterThan(1);
			expect(r.sequenceAfter).to.equal(r.sequenceBefore);
			w.close();
		});
	});
});
