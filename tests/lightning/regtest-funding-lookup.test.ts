/**
 * What a regtest wallet asks its Electrum server to prove a funding, and what
 * it makes of each answer: every request in order and by the turn it went out
 * in, every result, error text and stored row. Byte for byte as it was before
 * the rules for real blocks came beside it. The goldens
 * (fixtures/regtest-funding-lookup.json) were captured from this file on the
 * engine without those rules: run it with CAPTURE_FUNDING_LOOKUP_GOLDENS=1 to
 * capture them again.
 *
 * The lock's own window of 2,016 blocks is held by asset-conversion-lock-2
 * (L10) and asset-conversion-review-pins-5b (P18).
 */
import fs from 'fs';
import path from 'path';
import { expect } from 'chai';
import type { IAssetSpliceInclusionRecovery } from '../../src/lightning/chain/asset-splice-inclusion';
import { ChainBackendUnavailableError } from '../../src/lightning/chain/chain-watcher';
import { ElectrumBackend } from '../../src/lightning/chain/electrum-backend';
import { isUnansweredRead } from '../../src/lightning/chain/unanswered-read';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import type { IHeader } from '../../src/types/electrum';
import {
	finalDigest,
	setupAssetSpliceProofs
} from './helpers/asset-splice-proof-release';
import { scratch } from './helpers/channel-type-pairs';
import { HeaderChain } from './helpers/conversion-two-exits';
import { altered } from './helpers/funding-proof-server';

const FILE = path.join(__dirname, 'fixtures', 'regtest-funding-lookup.json');
const HEIGHT = 101;
const TXID = 'ab'.repeat(31) + 'cd';

function expectGolden(title: string, value: string[]): void {
	const goldens = fs.existsSync(FILE)
		? (JSON.parse(fs.readFileSync(FILE, 'utf8')) as Record<string, unknown>)
		: {};
	if (process.env.CAPTURE_FUNDING_LOOKUP_GOLDENS) {
		goldens[title] = value;
		fs.writeFileSync(FILE, JSON.stringify(goldens, null, '\t') + '\n');
	}
	expect(value).to.deep.equal(goldens[title]);
}

/** Requests of one turn, with neighbouring headers as one range. */
function inShort(requests: string[]): string {
	const out: string[] = [];
	let from: number | undefined, to: number | undefined, step: number;
	const flush = (): void => {
		if (from !== undefined)
			out.push(from === to ? `header ${from}` : `headers ${from} to ${to}`);
		from = to = undefined;
	};
	for (const request of requests) {
		const height = /^header (-?[0-9.]+)$/.exec(request)?.[1];
		if (height === undefined) {
			flush();
			out.push(request);
			continue;
		}
		const h = Number(height);
		if (from !== undefined && from === to && Math.abs(h - from) === 1)
			step = h - from;
		else if (from === undefined || h !== to! + step!) {
			flush();
			from = h;
		}
		to = h;
	}
	flush();
	return out.join(', ');
}

/** A server over a chain, the backend that asks it, and a line for each lookup. */
class Lookups {
	readonly log: string[] = [];
	chain: HeaderChain;
	/** The tip the wallet holds, when it is not the chain's. */
	accepted?: Partial<IHeader>;
	/** Changes the answer to a header or to the proof. */
	header?: (height: number, answer: object) => unknown;
	proof?: (answer: object) => unknown;
	/** Runs as a request goes out. */
	asked?: (request: string) => void;
	backend: ElectrumBackend;
	private readonly names = new Map<string, string>();
	private namedTo = '';
	private readonly turns: string[][] = [];
	private turn?: { requests: string[]; over: Promise<void> };
	private readonly members = {
		electrumNetwork: 'bitcoinRegtest',
		getBlockHeader: (): IHeader => ({ ...this.chain.tip(), ...this.accepted }),
		getBlockHex: async ({ height }: { height: number }): Promise<unknown> => {
			await this.goesOut(`header ${height}`);
			const answer = {
				isErr: (): boolean => false,
				value: this.chain.hexAt(height)
			};
			return this.header ? this.header(height, answer) : answer;
		},
		getTransactionMerkle: async (q: {
			tx_hash: string;
			height: number;
		}): Promise<unknown> => {
			await this.goesOut(`proof of ${this.named(q.tx_hash)} at ${q.height}`);
			const data = this.chain.branch(q.tx_hash, q.height) as object;
			const answer = { id: 1, error: false, method: 'getMerkle', data };
			return this.proof ? this.proof(answer) : answer;
		}
	};
	/** Any other member of Electrum that is read shows in the log. */
	readonly server = new Proxy(this.members, {
		get: (members, name): unknown => {
			if (!(name in members)) this.log.push('reads ' + String(name));
			return members[name as keyof typeof members];
		}
	});

	constructor(
		depth: number,
		readonly txid = TXID,
		readonly callTimeoutMs = 4000
	) {
		this.chain = new HeaderChain(HEIGHT - 1);
		this.chain.include(txid, HEIGHT, HEIGHT + depth - 1);
		this.names.set(txid, 'TX');
		this.backend = this.newBackend();
	}

	newBackend(): ElectrumBackend {
		return new ElectrumBackend(this.server as never, this.callTimeoutMs);
	}

	private goesOut(request: string): Promise<void> {
		if (!this.turn) {
			const requests: string[] = [];
			this.turns.push(requests);
			this.turn = {
				requests,
				over: new Promise((done) =>
					setImmediate(() => {
						this.turn = undefined;
						done();
					})
				)
			};
		}
		this.turn.requests.push(request);
		this.asked?.(request);
		return this.turn.over;
	}

	/** The chain's hashes by height, a block mined again at a height with a prime more. */
	private named(text: string): string {
		const { height: top, hash: tip } = this.chain.tip();
		for (let h = HEIGHT - 1; tip !== this.namedTo && h <= top; h++) {
			const hash = this.chain.hashAt(h);
			if (this.names.has(hash)) continue;
			let name = `B${h}`;
			while ([...this.names.values()].includes(name)) name += "'";
			this.names.set(hash, name);
		}
		this.namedTo = tip;
		return text.replace(
			/[0-9a-f]{64}/g,
			(hash) => this.names.get(hash) ?? hash
		);
	}

	note(text: string): void {
		this.log.push(this.named(text));
	}

	async lookup(
		what = '',
		q: {
			txid?: string;
			height?: number;
			recovery?: IAssetSpliceInclusionRecovery;
		} = {}
	): Promise<void> {
		const from = this.turns.length;
		let end: string;
		try {
			const anchor = await this.backend.getAssetSpliceInclusion(
				q.txid ?? this.txid,
				q.height ?? HEIGHT,
				q.recovery
			);
			end = JSON.stringify(anchor);
		} catch (e) {
			const error = e as Error;
			end =
				error.name +
				(error instanceof ChainBackendUnavailableError ? ', unavailable' : '') +
				(isUnansweredRead(error) ? ', unanswered' : '') +
				`: ${error.message}`;
		}
		// What still goes out once the lookup has ended shows too.
		for (let n = 0; n < 5; n++) await new Promise((r) => setImmediate(r));
		const sent = this.turns.slice(from).map(inShort).join(' | ') || 'nothing';
		this.note(`${what && what + ': '}${sent} -> ${end}`);
	}
}

describe('What a regtest wallet asks its server to prove a funding', function () {
	this.timeout(60000);
	const s = scratch('regtest-funding-lookup-');
	afterEach(() => s.release());

	it('asks for the block and the proof together, then for the headers up to the tip', async function () {
		const log: string[] = [];
		for (const depth of [1, 2, 17, 18, 40]) {
			const l = new Lookups(depth);
			await l.lookup(`${depth} confirmations`);
			log.push(...l.log);
		}
		expectGolden(this.test!.title, log);
	});

	it('asks again each time, and for each who asks', async function () {
		const l = new Lookups(3);
		await l.lookup('first');
		await l.lookup('again');
		l.chain.extend(HEIGHT + 3);
		await l.lookup('after a block');
		await Promise.all([l.lookup('two at once'), l.lookup('two at once')]);
		expectGolden(this.test!.title, l.log);
	});

	it('reads 2,016 headers and no more without a journal', async function () {
		const l = new Lookups(2016);
		await l.lookup('2,016 confirmations');
		l.chain.extend(HEIGHT + 2016);
		await l.lookup('2,017 confirmations');
		expectGolden(this.test!.title, l.log);
	});

	it('refuses a question or a tip that makes no sense before it asks', async function () {
		const l = new Lookups(3);
		await l.lookup('a short txid', { txid: 'ab'.repeat(31) });
		await l.lookup('a txid in capitals', { txid: TXID.toUpperCase() });
		for (const height of [0, -1, 1.5, HEIGHT + 3, NaN])
			await l.lookup(`height ${height}`, { height });
		const { hex } = l.chain.tip();
		for (const [what, tip] of Object.entries({
			'a tip too high': { height: 2 ** 32 },
			'a tip without a header': { hex: '' },
			'a tip header with a byte more': { hex: hex + '00' },
			'a tip of another difficulty': {
				hex: altered(hex, (raw) => raw.writeUInt32LE(0x1d00ffff, 72))
			},
			'a tip without work': { hex: altered(hex, () => undefined, false) },
			'a tip under another hash': { hash: 'ee'.repeat(32) }
		})) {
			l.accepted = tip;
			await l.lookup(what);
		}
		expectGolden(this.test!.title, l.log);
	});

	it('refuses a wrong header wherever it is', async function () {
		const l = new Lookups(20);
		for (const at of [HEIGHT, HEIGHT + 1, HEIGHT + 18, HEIGHT + 19])
			for (const [what, change] of Object.entries({
				'in capitals': (hex: string): unknown => hex.toUpperCase(),
				short: (hex: string): unknown => hex.slice(2),
				'no text': (): unknown => 7,
				'of another difficulty': (hex: string): unknown =>
					altered(hex, (raw) => raw.writeUInt32LE(0x207ffffe, 72)),
				'without work': (hex: string): unknown =>
					altered(hex, () => undefined, false),
				'of another block': (hex: string): unknown =>
					altered(hex, (raw) => raw.writeUInt32LE(7, 68)),
				'of the next height': (): unknown =>
					l.chain.hexAt(Math.min(at + 1, HEIGHT + 18))
			})) {
				l.header = (height, answer): unknown =>
					height === at
						? { ...answer, value: change(l.chain.hexAt(height)) }
						: answer;
				await l.lookup(`header ${at} ${what}`);
			}
		expectGolden(this.test!.title, l.log);
	});

	it('refuses a wrong proof', async function () {
		const l = new Lookups(3);
		const branch = l.chain.branch(TXID, HEIGHT) as { merkle: string[] };
		for (const [what, data] of Object.entries({
			'of another height': { ...branch, block_height: HEIGHT + 1 },
			'at position 0': { ...branch, pos: 0 },
			'at position 3 of 2': { ...branch, pos: 3 },
			'at position 1.5': { ...branch, pos: 1.5 },
			'without a position': { ...branch, pos: undefined },
			'without a branch': { ...branch, merkle: undefined },
			'with 33 levels': { ...branch, merkle: Array(33).fill('11'.repeat(32)) },
			'with a short hash': { ...branch, merkle: ['11'] },
			'with another hash': { ...branch, merkle: ['11'.repeat(32)] },
			empty: null
		})) {
			l.proof = (answer): unknown => ({ ...answer, data });
			await l.lookup(what);
			l.proof = (): unknown => data;
			await l.lookup(what + ', bare');
		}
		for (const answer of ['no proof', 7]) {
			l.proof = (): unknown => answer;
			await l.lookup(`the answer ${JSON.stringify(answer)}`);
		}
		expectGolden(this.test!.title, l.log);
	});

	it('takes an error or no answer as the chain being unavailable', async function () {
		const l = new Lookups(20);
		for (const at of [HEIGHT, HEIGHT + 1, HEIGHT + 18]) {
			l.header = (height, answer): unknown =>
				height === at ? { ...answer, isErr: (): boolean => true } : answer;
			await l.lookup(`no header ${at}`);
			l.header = (height, answer): unknown => {
				if (height === at) throw new Error('close connect');
				return answer;
			};
			await l.lookup(`the connection lost at header ${at}`);
		}
		l.header = undefined;
		for (const answer of [
			null,
			undefined,
			{ error: true, data: 'Timed Out.' },
			{ error: { code: 1, message: 'not in block' } }
		]) {
			l.proof = (): unknown => answer;
			await l.lookup(`the proof ${JSON.stringify(answer)}`);
		}
		l.proof = (): unknown => {
			throw new Error('close connect');
		};
		await l.lookup('the connection lost at the proof');
		expectGolden(this.test!.title, l.log);
	});

	it('gives a whole lookup one time limit, and asks nothing after it', async function () {
		const log: string[] = [];
		for (const what of ['header 101', 'proof of', 'header 110']) {
			const l = new Lookups(20, TXID, 40);
			let late = (): void => undefined;
			const never = (request: string, answer: object): unknown =>
				request.startsWith(what)
					? new Promise((done) => (late = (): void => done(answer)))
					: answer;
			l.header = (height, answer): unknown => never(`header ${height}`, answer);
			l.proof = (answer): unknown => never('proof of', answer);
			await l.lookup(`no answer to ${what}`);
			const before = l.log.length;
			late();
			for (let n = 0; n < 5; n++) await new Promise((r) => setImmediate(r));
			expect(l.log.length).to.equal(before);
			log.push(...l.log);
		}
		expectGolden(this.test!.title, log);
	});

	it('stops when the tip, the server or its network changes', async function () {
		const log: string[] = [];
		for (const at of ['proof of', 'header 102', 'header 118'])
			for (const [what, change] of Object.entries<(l: Lookups) => void>({
				'a new block': (l) => l.chain.extend(HEIGHT + 20),
				'a replaced tip': (l) => l.chain.remine(HEIGHT + 19),
				'another server': (l) =>
					l.backend.setElectrum(new Lookups(20).server as never),
				'another network': (l) => {
					(l.server as { electrumNetwork: string }).electrumNetwork = 'bitcoin';
				}
			})) {
				const l = new Lookups(20);
				l.asked = (request): void => {
					if (!request.startsWith(at)) return;
					l.asked = undefined;
					change(l);
				};
				await l.lookup(`${what} at ${at}`);
				log.push(...l.log);
			}
		expectGolden(this.test!.title, log);
	});

	it('is refused on every other network', async function () {
		const l = new Lookups(3);
		for (const network of [
			'bitcoin',
			'bitcoinTestnet',
			'bitcoinSignet',
			'other'
		]) {
			(l.server as { electrumNetwork: string }).electrumNetwork = network;
			await l.lookup(network);
		}
		expectGolden(this.test!.title, l.log);
	});

	it('goes back more than 2,016 headers in steps, each with a row', async function () {
		const f = setupAssetSpliceProofs(s.dir());
		s.closing(() => f.devices.forEach((d) => d.store.close()));
		f.retain(0);
		const d = f.devices[0];
		const txid = f.candidates[0].tx.getId();
		const l = new Lookups(2058, txid);
		const rows = (): string[] =>
			d.store
				.readAssetSpliceJournal(f.id)
				.records.filter(
					(r) => (r as { kind: string }).kind === 'inclusion-progress'
				)
				.map((r) => JSON.stringify(r));
		let seen = 0;
		const step = async (
			what: string,
			store = d.store,
			over: Partial<IAssetSpliceInclusionRecovery> = {},
			asked = txid
		): Promise<void> => {
			await l.lookup(what, {
				txid: asked,
				recovery: { store, channelId: f.id, finalDigest, ...over }
			});
			const now = rows();
			for (const row of now.slice(seen)) l.note('row ' + row);
			seen = now.length;
		};
		const restart = (): void => {
			d.store.close();
			d.store = SqliteStorage.openFinalWallet(d.file, d.party.binding);
			l.backend = l.newBackend();
		};
		await step('step 1');
		await step('step 2');
		restart();
		await step('step 3, after a restart');
		l.chain.extend(l.chain.tipHeight + 2);
		await step('step 4, two blocks on');
		l.header = (height, answer): unknown =>
			height === 1600 ? { ...answer, isErr: (): boolean => true } : answer;
		await step('no header 1600');
		l.header = (height, answer): unknown =>
			height === 1600 ? { ...answer, value: l.chain.hexAt(1601) } : answer;
		await step('header 1601 for 1600');
		l.header = undefined;
		for (let n = 5; !l.log.at(-2)!.includes('confirmations'); n++) {
			expect(n).to.be.lessThan(40);
			await step(`step ${n}`);
		}
		await step('proved, the same tip');
		await step('proved, the same tip again');
		l.proof = (answer): unknown => ({ ...answer, data: { pos: 0 } });
		l.chain.extend(l.chain.tipHeight + 1);
		await step('a block on, a wrong proof');
		l.proof = undefined;
		await step('a block on');
		l.chain.extend(l.chain.tipHeight + 129);
		await step('129 blocks on');
		l.chain.remine(l.chain.tipHeight - 2);
		await step('a replaced tip');
		await step('another transaction', d.store, {}, TXID);
		await step('another splice', d.store, { finalDigest: 'f2'.repeat(32) });
		const copy = path.join(s.dir(), 'copy');
		await d.store.backup(copy);
		const other = SqliteStorage.openFinalWallet(copy, d.party.binding);
		s.closing(() => other.close());
		await step('a copy of the wallet', other);
		expectGolden(this.test!.title, l.log);
	});
});
