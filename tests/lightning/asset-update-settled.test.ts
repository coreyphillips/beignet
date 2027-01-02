/**
 * The settled rounds of an asset channel: of each round that both sides gave up
 * a later record of the journal keeps what can still be needed, and the rows of
 * its signing stages and of its secured state go, all but their SHA-256. The
 * peer can still send each old commitment: what the watch and the claims make of
 * it is the same before, after, and after a restart.
 *
 * Red on the base, which keeps every round whole.
 */
import { expect } from 'chai';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import Database from 'better-sqlite3';
import sinon from 'sinon';
import { Transaction } from 'bitcoinjs-lib';
import { writeBackupMac } from '../../src/cli/backup-mac';
import { writeAssetChannelFrame } from '../../src/cli/asset-channel-frame';
import { performAssetChannelRestore } from '../../src/cli/restore';
import { assetOpeningOutputClaims } from '../../src/lightning/chain/asset-opening-claims';
import { matchedAssetPayoutViews } from '../../src/lightning/chain/asset-splice-output-view';
import { finalChannelOutputClaims } from '../../src/lightning/chain/final-output-claims';
import {
	assetUpdateHistory,
	type IAssetUpdateSecured
} from '../../src/lightning/storage/asset-update-history';
import {
	FinalDeviceJournal,
	type ICuttingRecord
} from '../../src/lightning/storage/final-device-journal';
import { finalDataLoss } from '../../src/lightning/storage/final-data-loss';
import { FinalOpeningAuthority } from '../../src/lightning/storage/final-opening-authority';
import { finalPeerCommitments } from '../../src/lightning/storage/final-peer-commitments';
import {
	SqliteStorage,
	spareRoom as room
} from '../../src/lightning/storage/sqlite-storage';
import {
	ASSET,
	fee,
	fulfil,
	paymentsHost,
	paymentsWorld,
	v2Add,
	type PaymentsWorld
} from './helpers/asset-payments-round';
import { inside, outcomeOf, rowsOf } from './helpers/final-journal-cache';

/** The base has neither: its rounds all stay, and each test says so. */
const spareRoom = room ?? { part: 0, bytes: 0 };
const settledRounds = ((): { whole: number; from: number; most: number } => {
	try {
		const settled =
			require('../../src/lightning/storage/asset-update-settled') as typeof import('../../src/lightning/storage/asset-update-settled');
		return settled.settledRounds;
	} catch {
		return { whole: 2, from: 8, most: 16 };
	}
})();
const NEVER = Number.MAX_SAFE_INTEGER;
const CUT = /^sha256:[0-9a-f]{64}$/;
const SIGNING = [
	'offer',
	'peer-offer',
	'local-shares',
	'joint-shares',
	'local-htlcs',
	'verified',
	'peer-exits',
	'local-commits'
];

interface IRecord {
	kind: string;
	height?: string;
	stage?: string;
	cuts?: number[];
	rounds?: { height: string; members: { proofs: string }[] }[];
}
type Closing = { settleAssetUpdates?(id: string): boolean };

describe('What stays of the settled rounds of an asset channel', function () {
	this.timeout(200000);
	let w: PaymentsWorld;
	const set = { ...settledRounds },
		spare = { ...spareRoom };
	beforeEach(async () => {
		settledRounds.from = NEVER;
		w = await paymentsWorld({
			generation: 6,
			payments: [true, true],
			hosts: (i) => paymentsHost(i)
		});
	});
	afterEach(() => {
		sinon.restore();
		Object.assign(settledRounds, set);
		Object.assign(spareRoom, spare);
		w.close();
	});

	/** Rounds with a payment that comes and goes, and one of the fee, `count` in all. */
	async function rounds(count: number): Promise<void> {
		for (let k = 0; k < count; k++) {
			const next = Number(w.head(0).nextNumber),
				n = BigInt(Math.floor((next - 1) / 3));
			const round =
				next % 3 === 1
					? w.pay(0, [v2Add(n, Number(n) + 1)])
					: next % 3 === 2
					? w.pay(1, [fulfil(n, Number(n) + 1)])
					: w.start(0, [fee(300 + next)]);
			await w.drain();
			expect(await round).to.equal('resolved');
			expect(Number(w.head(0).nextNumber)).to.equal(next + 1);
			expect(Number(w.head(1).nextNumber)).to.equal(next + 1);
		}
	}
	const close = (i: number): boolean =>
		!!(w.store(i) as unknown as Closing).settleAssetUpdates?.(w.id);
	const logged: string[] = [];
	function restart(i: number): void {
		const d = w.f.devices[i];
		d.store.close();
		logged.splice(0);
		d.store = SqliteStorage.openFinalWallet(d.file, d.party.binding, {
			log: (m) => logged.push(m)
		});
		w.restart(i);
	}
	const states = (i: number): ReadonlyMap<bigint, { kind: string }> =>
		assetUpdateHistory(w.store(i), w.id).states;
	/** The heights of which this side's half is gone. */
	const givenUp = (i: number): number[] =>
		[...states(i)]
			.filter(([, s]) => s.kind !== 'asset-update-secured')
			.map(([h]) => Number(h));
	const journal = (i: number): IRecord[] =>
		w.store(i).readAssetSpliceJournal<IRecord>(w.id).records;
	const rows = (i: number): { sequence: number; record: string }[] =>
		rowsOf(w.store(i), w.id);
	const cutRows = (i: number): number[] =>
		rows(i).flatMap((r) => (CUT.test(r.record) ? [r.sequence] : []));
	const write = (i: number, sequence: number, record: string): void => {
		inside(w.store(i))
			.db.prepare(
				"UPDATE final_lifecycle_log SET record=? WHERE scope='asset-splice' AND channel_id=? AND sequence=?"
			)
			.run(record, w.id, sequence);
	};
	const digestOf = (text: string): string =>
		CUT.test(text)
			? text.slice(7)
			: createHash('sha256').update(text).digest('hex');
	/** The whole states by height, copied. */
	const wholeStates = (i: number): Map<bigint, IAssetUpdateSecured> =>
		structuredClone(
			assetUpdateHistory(w.store(i), w.id).states
		) as unknown as Map<bigint, IAssetUpdateSecured>;

	function canon(v: unknown): unknown {
		if (typeof v === 'bigint') return 'n' + v;
		if (typeof v === 'function') return 'f';
		if (Buffer.isBuffer(v)) return 'b' + v.toString('hex');
		if (v instanceof Transaction) return 't' + v.toHex();
		if (v instanceof Map) return canon([...v]);
		if (Array.isArray(v)) return v.map(canon);
		if (v && typeof v === 'object')
			return Object.fromEntries(
				Object.keys(v)
					.sort()
					.map((k) => [k, canon((v as Record<string, unknown>)[k])])
			);
		return v;
	}
	/** All that the watch and the claims make of a commitment, and what the asset host is given for it. */
	async function made(i: number, hex: string): Promise<unknown> {
		const storage = w.store(i),
			root = w.f.devices[i].party.root,
			parent = Transaction.fromHex(hex);
		const given: unknown[] = [];
		const note =
			(name: string) =>
			async (ctx: {
				revocation?: { signVirtual?(asset: string, digest: Buffer): Buffer };
			}): Promise<null> => {
				given.push([
					name,
					canon(ctx),
					canon(ctx.revocation?.signVirtual?.(ASSET, Buffer.alloc(32, 7)))
				]);
				return null;
			};
		const host = {
			assetSpliceRecoveryVersion: 1,
			recoverOutput: note('output'),
			recoverHtlc: note('htlc')
		};
		const views = matchedAssetPayoutViews(storage, w.id, parent).map(
			({ history: _history, ...v }) => canon(v)
		);
		const claims = finalChannelOutputClaims(
			{ storage, root },
			Buffer.from(w.id, 'hex'),
			parent,
			Buffer.from('0014' + 'ae'.repeat(20), 'hex'),
			5,
			host as never,
			(...told) => given.push(['trimmed', canon(told)]),
			() => 'asset',
			{ asset: assetOpeningOutputClaims }
		);
		for (const c of claims) await c.recover?.();
		const closing = storage.loadAssetSpliceFundingInfo(w.id, parent.getId())
			.closing as { funding: unknown; remoteRecovery: unknown } | undefined;
		return {
			views,
			claims: canon(claims),
			given,
			closing: canon([closing?.funding, closing?.remoteRecovery])
		};
	}
	type Made = { remote: unknown[]; local: unknown[] };
	/** The same of each commitment of every round, the peer's and this side's. */
	async function madeOfAll(
		i: number,
		all: ReadonlyMap<bigint, IAssetUpdateSecured>
	): Promise<Made> {
		const out: Made = { remote: [], local: [] };
		for (const s of all.values())
			for (const m of s.members) {
				out.remote.push(await made(i, m.remoteCommitment));
				out.local.push(await made(i, m.localCommitment));
			}
		return out;
	}

	it('S1. of each round that both sides gave up the signing stages and the secured state go, the rest stays, and the newest two stay whole', async () => {
		settledRounds.from = 1;
		await rounds(7);
		for (const i of [0, 1]) {
			expect(givenUp(i)).to.deep.equal([1, 2, 3, 4, 5]);
			const whole = journal(i);
			for (let h = 1; h <= 7; h++) {
				const left = whole.filter((r) => r.height === String(h));
				const stages = left.flatMap((r) => (r.stage ? [r.stage] : []));
				expect(
					stages.includes('intent') || stages.includes('intent-v2')
				).to.equal(true);
				expect(stages).to.include.members(['local-revoke', 'peer-revoke']);
				expect(
					left.some((r) => r.kind === 'asset-update-secured'),
					`secured ${h}`
				).to.equal(h > 5);
				expect(
					SIGNING.filter((s) => stages.includes(s)).length,
					`stages ${h}`
				).to.equal(h > 5 ? SIGNING.length : 0);
			}
			expect(cutRows(i)).to.have.length(5 * (SIGNING.length + 1));
			expect(w.errors[i]).to.deep.equal([]);
		}
	});

	it('S2. the watch and the claims make the same of every commitment of the peer and of this side before, after, and after a restart', async () => {
		await rounds(8);
		for (const i of [0, 1]) {
			const all = wholeStates(i);
			expect(all.size).to.equal(8);
			const before = await madeOfAll(i, all);
			const peers = finalPeerCommitments(
				w.store(i),
				w.id,
				[...all.values()].flatMap((s) =>
					s.members.map((m) => m.fundingTxid + ':' + m.outputIndex)
				),
				(f) => f()
			);
			// Each of the peer's is found, and punished once it is revoked.
			for (const [n, r] of before.remote.entries()) {
				const { views, claims } = r as { views: unknown[]; claims: unknown[] };
				expect(views, `view ${n}`).to.have.length(1);
				expect(!!(views[0] as { revoked?: string }).revoked).to.equal(
					n < 2 * 7
				);
				expect(claims.length, `claims ${n}`).to.be.greaterThan(0);
			}
			settledRounds.from = 1;
			close(i);
			settledRounds.from = NEVER;
			expect(givenUp(i)).to.deep.equal([1, 2, 3, 4, 5, 6]);
			const after = await madeOfAll(i, all);
			restart(i);
			expect(givenUp(i)).to.deep.equal([1, 2, 3, 4, 5, 6]);
			const again = await madeOfAll(i, all);
			const outpoints = [...all.values()].flatMap((s) =>
				s.members.map((m) => m.fundingTxid + ':' + m.outputIndex)
			);
			expect(
				finalPeerCommitments(w.store(i), w.id, outpoints, (f) => f())
			).to.deep.equal(peers);
			for (const now of [after, again]) {
				expect(now.remote).to.deep.equal(before.remote);
				// Of this side's the newest is claimed. Each older one is known for
				// what it is, and nothing is claimed of it.
				expect(now.local).to.deep.equal(before.local);
			}
		}
	});

	it('S3. every record keeps its place and its hash, and what is read is the same from memory and from the disk', async () => {
		await rounds(6);
		const before = rows(0),
			head = w.store(0).readAssetSpliceJournal(w.id);
		settledRounds.from = 1;
		close(0);
		const after = rows(0);
		expect(after).to.have.length(before.length + 1);
		expect(
			after.slice(0, -1).map((r) => [r.sequence, digestOf(r.record)])
		).to.deep.equal(before.map((r) => [r.sequence, digestOf(r.record)]));
		const records = journal(0);
		expect(records).to.have.length(head.records.length + 1);
		const cut = new Set(cutRows(0));
		expect(cut.size).to.be.greaterThan(0);
		for (const [k, r] of head.records.entries())
			if (!cut.has(k + 1)) expect(records[k]).to.deep.equal(r);
		const memory = structuredClone(assetUpdateHistory(w.store(0), w.id));
		restart(0);
		const disk = assetUpdateHistory(w.store(0), w.id);
		expect(disk.states).to.deep.equal(memory.states);
		expect(disk.digests).to.deep.equal(memory.digests);
		expect(new Map([...disk.stages].sort())).to.deep.equal(
			new Map([...memory.stages].sort())
		);
		expect(disk.latest).to.deep.equal(memory.latest);
		expect(journal(0)).to.deep.equal(records);
		// And the channel goes on.
		await w.reconnect();
		await rounds(3);
	});

	it('S4. a stop between the record and the cut leaves both, and the next start cuts', async () => {
		await rounds(6);
		settledRounds.from = 1;
		const stop = sinon
			.stub(FinalDeviceJournal.prototype, 'cutRows')
			.throws(new Error('stopped here'));
		expect(() => close(0)).to.throw('stopped here');
		expect(cutRows(0)).to.deep.equal([]);
		expect(journal(0).at(-1)!.kind).to.equal('asset-update-settled');
		// Already now no reader sees more of them than after the cut.
		expect(givenUp(0)).to.deep.equal([1, 2, 3, 4]);
		const memory = structuredClone(assetUpdateHistory(w.store(0), w.id).states);
		stop.restore();
		restart(0);
		expect(cutRows(0)).to.have.length(4 * (SIGNING.length + 1));
		expect(states(0)).to.deep.equal(memory);
		expect(logged).to.deep.equal([]);
		expect(
			journal(0).filter((r) => r.kind === 'asset-update-settled')
		).to.have.length(1);
	});

	interface IWritten {
		cuts?: number[];
		rounds?: {
			height: string;
			feerate?: number;
			extra?: string;
			members?: (Record<string, unknown> | null)[];
		}[];
	}
	/** Close a round at a time, each record as the store itself writes it but for one of `changes`. */
	function closeWith(
		changes: readonly ((r: Required<IWritten>) => unknown)[]
	): void {
		Object.assign(settledRounds, { from: 1, most: 1 });
		const append = w.store(0).appendAssetSpliceEvent.bind(w.store(0));
		let n = 0;
		const stub = sinon.stub(w.store(0), 'appendAssetSpliceEvent').callsFake(((
			id: string,
			head: never,
			event: IRecord
		) => {
			const e = structuredClone(event) as unknown as Required<IWritten>;
			changes[n++](e);
			return append(id, head, e as never);
		}) as never);
		while (n < changes.length) close(0);
		stub.restore();
		Object.assign(settledRounds, { ...set, from: NEVER });
	}
	const unfit = (): string[] =>
		logged.filter((m) => /does not fit the records/.test(m));

	it('S5. a record that does not have all of its rounds, or cannot be read, stands for nothing: their rows stay, the log says so once, and the channel goes on', async () => {
		await rounds(12);
		const whole = wholeStates(0);
		closeWith([
			(r): unknown => (r.rounds[0].members![0]!.proofs = 'AAAA'),
			(r): unknown => delete r.rounds[0].feerate,
			(r): unknown => (r.rounds[0].extra = 'more'),
			(r): unknown => (r.rounds[0].members![1]!.remoteCommitment = '00'),
			(r): unknown =>
				(r.rounds[0].members![0]!.fundingProofs = { bundle: 'ab'.repeat(32) }),
			(r): unknown => (r.rounds[0].members![0] = null),
			(r): unknown => delete r.rounds[0].members,
			(r): unknown => (r.rounds[0].height = '77'),
			(r): unknown => (r.rounds[0].height = 'x'),
			(r): unknown => delete (r as IWritten).rounds
		]);
		for (const k of [0, 1]) {
			expect(cutRows(0), String(k)).to.deep.equal([]);
			expect(wholeStates(0)).to.deep.equal(whole);
			restart(0);
			expect(unfit()).to.have.length(10);
		}
		await w.reconnect();
		await rounds(1);
		// What a record that cannot be read does not name is closed by a later one.
		settledRounds.from = 1;
		close(0);
		expect(givenUp(0)).to.deep.equal([6, 7, 8, 9, 10, 11]);
		expect(w.errors[0]).to.deep.equal([]);
	});

	it('S5b. one that names no rows, or rows after it, cuts none, and the wallet opens', async () => {
		await rounds(5);
		closeWith([
			(r): unknown => r.cuts.push(100000),
			(r): unknown => delete (r as IWritten).cuts
		]);
		for (const k of [0, 1]) {
			expect(cutRows(0), String(k)).to.deep.equal([]);
			restart(0);
			expect(unfit()).to.have.length(2);
		}
		await w.reconnect();
		await rounds(1);
		expect(w.errors[0]).to.deep.equal([]);
	});

	it('S6. the rows and their record are read from the disk before the cut, not from what SQLite still has in memory', async () => {
		await rounds(6);
		settledRounds.from = 1;
		const real = FinalDeviceJournal.prototype.cutRows;
		// Another process changes every copy of a row that the files have.
		const change = (i: number, sequence: number): void => {
			const { file } = w.f.devices[i];
			const row = rows(i).find((r) => r.sequence === sequence)!.record;
			execFileSync(process.execPath, [
				'-e',
				`const fs=require('fs'),[text,...files]=process.argv.slice(1);for(const f of files){if(!fs.existsSync(f))continue;const b=fs.readFileSync(f),n=Buffer.from(text),fd=fs.openSync(f,'r+');for(let i=b.indexOf(n);i>=0;i=b.indexOf(n,i+1))fs.writeSync(fd,Buffer.from('0'),0,1,i+20);fs.closeSync(fd)}`,
				row.slice(0, 60),
				file,
				file + '-wal'
			]);
		};
		// Of the one side the record, of the other a row that it stands for.
		for (const i of [0, 1]) {
			const at =
				journal(i).findIndex((r) => r.kind === 'asset-update-secured') + 1;
			const stub = sinon
				.stub(FinalDeviceJournal.prototype, 'cutRows')
				.callsFake(function <T extends ICuttingRecord>(
					this: FinalDeviceJournal,
					id: string,
					by: number,
					stands: (record: T, rows: readonly unknown[]) => boolean
				): boolean {
					change(i, i ? at : by);
					return real.call(this, id, by, stands as never);
				});
			expect(outcomeOf(() => close(i))).to.have.property('error');
			expect(stub.callCount).to.equal(1);
			stub.restore();
			expect(cutRows(i)).to.deep.equal([]);
		}
	});

	it('S7. a row that is cut and that no record stands for is refused, and so is one with another hash', async () => {
		await rounds(6);
		const [first] = rows(0).filter((_, k) => journal(0)[k].stage === 'offer');
		write(0, first.sequence, 'sha256:' + digestOf(first.record));
		expect(() => journal(0)).to.throw(/missing records/);
		expect(() => assetUpdateHistory(w.store(0), w.id)).to.throw();
		write(0, first.sequence, first.record);
		expect(journal(0).length).to.be.greaterThan(0);
		settledRounds.from = 1;
		close(0);
		const [cut] = cutRows(0);
		const kept = rows(0)[cut - 1].record;
		write(0, cut, 'sha256:' + '0'.repeat(64));
		expect(() => journal(0)).to.throw(/differs from the original device/);
		write(0, cut, kept);
		expect(givenUp(0)).to.deep.equal([1, 2, 3, 4]);
	});

	it('S8. a round that a splice or a switch names stays whole', async () => {
		await rounds(7);
		w.append(0, { kind: 'note', evidence: { stateNumber: '2' } });
		const own = inside(w.store(0)) as unknown as {
			finalJournal(): InstanceType<typeof FinalDeviceJournal>;
			db: { transaction(f: () => void): () => void };
		};
		const scoped = own.finalJournal();
		own.db.transaction(() => {
			scoped.append(
				'conversion-attempt',
				w.id,
				scoped.read('conversion-attempt', w.id),
				{ kind: 'note', state: '4' }
			);
		})();
		settledRounds.from = 1;
		close(0);
		expect(givenUp(0)).to.deep.equal([1, 3, 5]);
	});

	it('S9. a round does not fail over it: it is reported, and the next one closes', async () => {
		await rounds(4);
		settledRounds.from = 1;
		const stop = sinon
			.stub(FinalDeviceJournal.prototype, 'cutRows')
			.throws(new Error('disk full'));
		await rounds(1);
		expect(w.errors[0]).to.deep.equal([
			'Settled asset rounds stay whole: disk full'
		]);
		expect(cutRows(0)).to.deep.equal([]);
		stop.restore();
		await rounds(1);
		expect(givenUp(0)).to.deep.equal([1, 2, 3, 4]);
		expect(cutRows(0)).to.have.length(4 * (SIGNING.length + 1));
		expect(w.errors[0]).to.have.length(1);
	});

	it('S10. a start closes what a wallet has from before, in parts, and gives the room back', async () => {
		await rounds(9);
		const sizeOf = (): number => {
			inside(w.store(0)).db.pragma('wal_checkpoint(TRUNCATE)');
			return fs.statSync(w.f.devices[0].file).size;
		};
		const logSize = (): number =>
			rows(0).reduce((n, r) => n + r.record.length, 0);
		const before = { file: sizeOf(), log: logSize() };
		Object.assign(settledRounds, { from: 2, most: 3 });
		Object.assign(spareRoom, { part: 0, bytes: 1 });
		restart(0);
		// The seventh waits: one alone is too few.
		expect(givenUp(0)).to.deep.equal([1, 2, 3, 4, 5, 6]);
		expect(
			journal(0)
				.filter((r) => r.kind === 'asset-update-settled')
				.map((r) => r.rounds!.map(({ height }) => Number(height)))
		).to.deep.equal([
			[1, 2, 3],
			[4, 5, 6]
		]);
		expect(fs.statSync(w.f.devices[0].file + '-wal').size).to.equal(0);
		expect(logSize()).to.be.lessThan(before.log * 0.75);
		expect(sizeOf()).to.be.lessThan(before.file);
		expect(logged).to.deep.equal([]);
	});

	it('S11. a start goes on when the closing fails, and says so', async () => {
		await rounds(6);
		settledRounds.from = 1;
		sinon
			.stub(FinalDeviceJournal.prototype, 'cutRows')
			.throws(new Error('disk full'));
		restart(0);
		expect(logged).to.have.length(1);
		expect(logged[0]).to.match(/could not be made smaller: .*disk full/);
		expect(journal(0).length).to.be.greaterThan(0);
	});

	it('S12. no round is closed before both sides acknowledged the two after it', async () => {
		settledRounds.from = 1;
		await rounds(4);
		expect(givenUp(0)).to.deep.equal([1, 2]);
		// The peer's last revocation does not come: that round is not given up.
		w.dropNext(1, (m) => m.type === 133);
		void w.start(0, [fee(900)]);
		await w.drain();
		expect(w.stages(0, 5)).to.not.include('peer-revoke');
		close(0);
		expect(givenUp(0)).to.deep.equal([1, 2]);
		w.deliverAll();
		await w.reconnect();
		expect(w.stages(0, 5)).to.include('peer-revoke');
		close(0);
		expect(givenUp(0)).to.deep.equal([1, 2, 3]);
	});

	it('S13. a channel that fails does not keep the others from it', async () => {
		await rounds(6);
		settledRounds.from = 1;
		const real = SqliteStorage.prototype.loadFinalOpenings;
		const closes = sinon.stub(
			SqliteStorage.prototype as unknown as Required<Closing>,
			'settleAssetUpdates'
		);
		const other = 'ab'.repeat(32);
		closes.callThrough();
		closes.withArgs(other).throws(new Error('unread'));
		const both = sinon
			.stub(SqliteStorage.prototype, 'loadFinalOpenings')
			.callsFake(function (this: SqliteStorage) {
				const own = real.call(this);
				return new Error().stack!.includes('closeSettledRounds')
					? [{ ...own[0], channelId: other }, ...own]
					: own;
			});
		restart(0);
		both.restore();
		expect(logged).to.have.length(1);
		expect(logged[0]).to.match(/could not be made smaller: .*unread/);
		expect(givenUp(0)).to.deep.equal([1, 2, 3, 4]);
	});

	it('S14. a backup puts the channel back, one from before the closing, one from after it and one with a row cut that no record stands for: the records come from the signer', async () => {
		await rounds(6);
		const d = w.f.devices[0],
			{ store } = d,
			mac = Buffer.alloc(32, 79);
		// A repair needs a ready opening, as after channel_ready.
		const ready = w.f.devices.map((v) =>
			v.store.finalOpeningChannelReady(w.id, v.party.root)
		);
		store.rememberFinalPeerChannelReady(w.id, ready[1]);
		const take = async (name: string): Promise<string> => {
			const file = path.join(w.dir, name);
			await store.backup(file);
			await writeBackupMac(mac, file);
			return file;
		};
		const whole = wholeStates(0);
		const before = await madeOfAll(0, whole);
		const first = await take('before.db');
		settledRounds.from = 1;
		close(0);
		settledRounds.from = NEVER;
		const second = await take('after.db');
		const journalNow = journal(0),
			statesNow = structuredClone(states(0));
		// The same backup, with one more row cut than any record stands for.
		const third = await take('wrong.db');
		const wrong = new Database(third);
		const open = rows(0).find(
			(r) =>
				!CUT.test(r.record) && journalNow[r.sequence - 1].stage === 'intent-v2'
		)!;
		wrong
			.prepare(
				"UPDATE final_lifecycle_log SET record=? WHERE scope='asset-splice' AND sequence=?"
			)
			.run('sha256:' + digestOf(open.record), open.sequence);
		wrong.close();
		await writeBackupMac(mac, third);
		for (const file of [third, first, second]) {
			outcomeOf(() => d.store.close());
			const target = new Database(d.file);
			for (const t of [
				'final_opening_candidates',
				'channel_key_indices',
				'final_lifecycle_log'
			])
				target.prepare(`DELETE FROM ${t} WHERE channel_id=?`).run(w.id);
			target.close();
			const restored = await performAssetChannelRestore(
				file,
				d.file,
				path.join(w.dir, 'restore.lock'),
				d.party.binding,
				w.id,
				mac
			);
			expect(restored.currentSequence).to.equal(journalNow.length);
			d.store = SqliteStorage.openFinalWallet(d.file, d.party.binding);
			expect(journal(0)).to.deep.equal(journalNow);
			expect(states(0)).to.deep.equal(statesNow);
			expect((await madeOfAll(0, whole)).remote).to.deep.equal(before.remote);
		}
	});

	it('S15. it says nothing of what it keeps to anyone who reads the files: the record is encrypted as each is', async () => {
		await rounds(6);
		settledRounds.from = 1;
		close(0);
		const last = rows(0).at(-1)!.record;
		const kept = journal(0).at(-1)!;
		expect(kept.rounds).to.have.length(4);
		expect(last).to.not.include(kept.rounds![0].members[0].proofs);
		expect(last).to.not.include('settled');
	});

	/** What the signer has of each record of side `i`: its text, or null where that is gone. */
	function inSigner(i: number): (string | null)[] {
		const { db } = inside(w.store(i)).openingAuthority as unknown as {
			db: Database.Database;
		};
		const out: (string | null)[] = [];
		for (const { slot, claim } of db
			.prepare(
				"SELECT slot, claim FROM claims WHERE slot GLOB 'lifecycle/asset-splice/*'"
			)
			.all() as { slot: string; claim: string }[])
			out[Number(slot.slice(slot.lastIndexOf('/') + 1)) - 1] =
				claim.split('\n')[1] ?? null;
		return out;
	}
	/** The signer has whole what the database has whole, the same, and no more. */
	function expectSameInSigner(i: number): void {
		expect(inSigner(i)).to.deep.equal(
			rows(i).map((r) => (CUT.test(r.record) ? null : r.record))
		);
	}
	/** Rounds of the fee alone. */
	async function fees(count: number): Promise<void> {
		for (let k = 0; k < count; k++) {
			const round = w.start(0, [fee(400 + Number(w.head(0).nextNumber))]);
			await w.drain();
			expect(await round).to.equal('resolved');
		}
	}

	it('S16. the signer cuts what the database cuts, and nothing else', async () => {
		await rounds(5);
		for (const i of [0, 1]) expectSameInSigner(i);
		expect(inSigner(0)).to.not.include(null);
		settledRounds.from = 1;
		await rounds(3);
		for (const i of [0, 1]) {
			expect(givenUp(i)).to.deep.equal([1, 2, 3, 4, 5, 6]);
			expectSameInSigner(i);
			expect(inSigner(i).filter((t) => t === null)).to.have.length(
				6 * (SIGNING.length + 1)
			);
			restart(i);
			expectSameInSigner(i);
			expect(logged).to.deep.equal([]);
		}
	});

	it('S17. a stop between the cut in the database and the one in the signer leaves the text there, and the next start compares and cuts it', async () => {
		await rounds(6);
		settledRounds.from = 1;
		const stop = sinon
			.stub(FinalOpeningAuthority.prototype, 'cutRecords')
			.throws(new Error('stopped here'));
		expect(() => close(0)).to.throw('stopped here');
		expect(cutRows(0)).to.have.length(4 * (SIGNING.length + 1));
		expect(inSigner(0)).to.not.include(null);
		stop.restore();
		restart(0);
		expectSameInSigner(0);
		expect(cutRows(0)).to.have.length(4 * (SIGNING.length + 1));
		expect(logged).to.deep.equal([]);
	});

	it('S18. a database from before beside its newest signer becomes as the newest one, whatever it has of the closed rounds, and the channel goes on', async () => {
		const d = w.f.devices[0];
		const taken: string[] = [];
		// As a copy of the wallet's folder has it.
		const take = (): void => {
			const file = path.join(w.dir, `old-${taken.length}.db`);
			inside(d.store).db.pragma('wal_checkpoint(TRUNCATE)');
			fs.copyFileSync(d.file, file);
			taken.push(file);
		};
		take();
		await rounds(4);
		take();
		await rounds(4);
		take();
		const whole = wholeStates(0);
		const before = await madeOfAll(0, whole);
		settledRounds.from = 1;
		close(0);
		take();
		// Two that end in the middle of a round that was closed since.
		const secured = journal(0).findIndex((_, k) => CUT.test(rows(0)[k].record));
		for (const at of [secured + 3, secured + SIGNING.length + 3]) {
			const file = path.join(w.dir, `old-${taken.length}.db`);
			fs.copyFileSync(taken[2], file);
			const db = new Database(file);
			db.prepare(
				"DELETE FROM final_lifecycle_log WHERE scope='asset-splice' AND sequence>?"
			).run(at);
			db.close();
			taken.push(file);
		}
		const newest = rows(0),
			read = journal(0),
			signer = inSigner(0);
		for (const [k, file] of taken.entries()) {
			d.store.close();
			for (const end of ['-wal', '-shm'])
				fs.rmSync(d.file + end, { force: true });
			fs.copyFileSync(file, d.file);
			restart(0);
			expect(logged, String(k)).to.deep.equal([]);
			expect(finalDataLoss(w.store(0), w.id), String(k)).to.equal(undefined);
			expect(rows(0), String(k)).to.deep.equal(newest);
			expect(journal(0), String(k)).to.deep.equal(read);
			expect(inSigner(0), String(k)).to.deep.equal(signer);
			const after = await madeOfAll(0, whole);
			expect(after.remote, String(k)).to.deep.equal(before.remote);
			expect(after.local.slice(-4), String(k)).to.deep.equal(
				before.local.slice(-4)
			);
		}
		await w.reconnect();
		await rounds(2);
	});

	it('S19. a database that lost the channel gets it back from the signer and a recovery frame, an early or a late one', async () => {
		const d = w.f.devices[0],
			mac = Buffer.alloc(32, 79);
		const ready = w.f.devices.map((v) =>
			v.store.finalOpeningChannelReady(w.id, v.party.root)
		);
		d.store.rememberFinalPeerChannelReady(w.id, ready[1]);
		const frames: string[] = [];
		const take = (): void => {
			const file = path.join(w.dir, `frame-${frames.length}`);
			writeAssetChannelFrame(file, mac, () =>
				d.store.createAssetChannelRecoveryFrame(w.id)
			);
			frames.push(file);
		};
		take();
		await rounds(8);
		const whole = wholeStates(0);
		const before = await madeOfAll(0, whole);
		settledRounds.from = 1;
		close(0);
		take();
		const newest = rows(0),
			signer = inSigner(0);
		for (const frame of frames) {
			d.store.close();
			const target = new Database(d.file);
			for (const t of [
				'final_opening_candidates',
				'channel_key_indices',
				'final_lifecycle_log'
			])
				target.prepare(`DELETE FROM ${t} WHERE channel_id=?`).run(w.id);
			target.close();
			const result = await performAssetChannelRestore(
				frame,
				d.file,
				path.join(w.dir, 'restore.lock'),
				d.party.binding,
				w.id,
				mac
			);
			expect(result.openingRestored).to.equal(true);
			expect(result.currentSequence).to.equal(newest.length);
			restart(0);
			expect(logged).to.deep.equal([]);
			expect(finalDataLoss(w.store(0), w.id)).to.equal(undefined);
			expect(rows(0)).to.deep.equal(newest);
			expect(inSigner(0)).to.deep.equal(signer);
			const after = await madeOfAll(0, whole);
			expect(after.remote).to.deep.equal(before.remote);
			expect(after.local.slice(-4)).to.deep.equal(before.local.slice(-4));
		}
		await w.reconnect();
		await rounds(2);
	});

	it('S20. a round with a payment that has no end yet stays whole in both files, however old, and is closed once it has', async () => {
		settledRounds.from = 1;
		await fees(1);
		const round = w.pay(0, [v2Add(0n, 1)]);
		await w.drain();
		expect(await round).to.equal('resolved');
		await fees(6);
		for (const i of [0, 1]) {
			expect(givenUp(i)).to.deep.equal([1]);
			expectSameInSigner(i);
			restart(i);
			expect(givenUp(i)).to.deep.equal([1]);
		}
		await w.reconnect();
		const end = w.pay(1, [fulfil(0n, 1)]);
		await w.drain();
		expect(await end).to.equal('resolved');
		expect(givenUp(0)).to.deep.equal([1, 2, 3, 4, 5, 6, 7]);
		await fees(1);
		for (const i of [0, 1]) {
			expect(givenUp(i)).to.deep.equal([1, 2, 3, 4, 5, 6, 7, 8]);
			expectSameInSigner(i);
		}
	});

	it('S21. the signer cuts nothing when the files do not agree at that moment', async () => {
		await rounds(6);
		settledRounds.from = 1;
		const real = FinalOpeningAuthority.prototype.cutRecords;
		type Row = Parameters<typeof real>[3];
		const changes: ((row: Row, by: number, at: number) => Row)[] = [
			// The record is gone, is cut, or has another text in the database.
			(row, by) => (n) => (n === by ? undefined : row(n)),
			(row, by) => (n) => (n === by ? { ...row(n)!, cut: true } : row(n)),
			(row, by) => (n) => (n === by ? { ...row(n)!, hash: 'ab' } : row(n)),
			// A row is gone, is whole there, or has the SHA-256 of another text.
			(row, _, at) => (n) => (n === at ? undefined : row(n)),
			(row, _, at) => (n) => (n === at ? { ...row(n)!, cut: false } : row(n)),
			(row, _, at) => (n) => (n === at ? { ...row(n)!, hash: 'ab' } : row(n))
		];
		const stub = sinon
			.stub(FinalOpeningAuthority.prototype, 'cutRecords')
			.callsFake(function (
				this: FinalOpeningAuthority,
				...[j, by, cuts, row]: Parameters<typeof real>
			) {
				for (const change of changes)
					expect(
						real.call(this, j, by, cuts, change(row, by, cuts[7]))
					).to.equal(false);
				expect(inSigner(0)).to.not.include(null);
				return real.call(this, j, by, cuts, row);
			});
		close(0);
		expect(stub.callCount).to.equal(1);
		expectSameInSigner(0);
		expect(givenUp(0)).to.deep.equal([1, 2, 3, 4]);
	});

	it('S22. a start without room for the closed record opens, the next one names the disk and not the signer, and with room all is as it was', async () => {
		await rounds(6);
		const whole = wholeStates(0);
		const before = await madeOfAll(0, whole);
		settledRounds.from = 1;
		type Inside = Record<'closeSettledRounds' | 'takeFromSigner', () => void>;
		const store = SqliteStorage.prototype as unknown as Inside;
		/** From `step` on, the database gets no page more, and the signer does. */
		const full = (step: keyof Inside): void => {
			const real = store[step];
			sinon.stub(store, step).callsFake(function (this: Inside) {
				const { db } = this as unknown as { db: Database.Database };
				const pages = db.pragma('page_count', { simple: true });
				db.pragma(`max_page_count = ${pages}`);
				real.call(this);
			});
		};
		full('closeSettledRounds');
		restart(0);
		sinon.restore();
		expect(logged).to.have.length(1);
		expect(logged[0]).to.match(/could not be made smaller: .*disk is full/);
		full('takeFromSigner');
		expect(() => restart(0)).to.throw(/^database or disk is full$/);
		sinon.restore();
		restart(0);
		expect(logged).to.deep.equal([]);
		expect(givenUp(0)).to.deep.equal([1, 2, 3, 4]);
		expectSameInSigner(0);
		expect(await madeOfAll(0, whole)).to.deep.equal(before);
	});
});
