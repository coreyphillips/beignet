/**
 * #2333: after a restart, the coordinator proves an asset era's adopted
 * in-era child again and asks the host to import it again (the journal
 * already holds the import). When the host's answer comes after the gate's
 * last evaluation, the gate opens at that answer, not at the next check.
 * The world: a plain opening converted to asset with the payments pair,
 * then an in-era asset splice adopted on both sides (as
 * asset-era-gate-reopen.test.ts builds it). Then one side crashes and is
 * built again over its store: the node's start pass, the tip and the
 * splice watches, with no report of the child until a case makes it.
 *
 * - I1 (red at base): the regtest shape. The boot's check of the child
 *   meets the host's refusal of the import and the watcher's report leaves
 *   the gate closed. The reconnect proves the child again and asks the
 *   import again, which the host holds while the reestablish runs (the
 *   peer's splice_locked held) and an add is admitted. At the answer our
 *   splice_locked goes, then the gate opens, before any message is
 *   delivered; the listing is ready, restore-ready is emitted once and the
 *   add is committed on both sides, with no block, no report and the
 *   peer's splice_locked still held.
 * - I2 (pin, green at base): an import that lands before the child's
 *   report opens nothing; the report opens the gate. Then a settle that
 *   changes nothing evaluates nothing new: a chain check that finds the
 *   import in place evaluates no gate, and the peer's splice_locked that
 *   finds it in place evaluates once, by the receive's own settle.
 * - I3 (red at base): the gate stays closed while a re-proof holds it. An
 *   import answered for a proof the re-proof superseded evaluates nothing
 *   and asks nothing; the re-proof lands that answer, with no second import,
 *   and opens the gate at its own end, before any report, and with the peer
 *   away its opening asks the update transport nothing; the reestablish then
 *   emits restore-ready once.
 * - I4 (red at base): a reconnect re-proof that finds the import in place,
 *   after a check that could not prove the child closed the gate. At the
 *   re-proof's end the gate is evaluated once and opens, before the
 *   reestablish has run, so nothing pumps ahead of its resume; after it the
 *   listing is ready, with no block and the peer's splice_locked still held.
 * - I5 (pin, green at base): the same, its re-proof superseded by a chain
 *   check during its lookup: it ends with the gate closed while the check
 *   holds it, asking nothing; the check's report opens it.
 * - I6 (#2314): a reconnect re-proof whose lookup outlasts the reestablish,
 *   with the gate open throughout: restore-ready is emitted once at the
 *   re-proof's end, with no block, no report and the peer's splice_locked
 *   still held.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import type { IAssetSpliceConfirmation } from '../../src/lightning/channel/asset-splice-confirmation';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { ChannelState } from '../../src/lightning/channel/types';
import { encodeSpliceLockedMessage } from '../../src/lightning/message/splice';
import { scratch } from './helpers/channel-type-pairs';
import type { IConversionPair } from './helpers/conversion-managers';
import {
	adoptBoth,
	assetEraSplice,
	lockRun,
	type IAssetEraChild,
	type ILockRun
} from './helpers/conversion-lock';
import { settleLong } from './helpers/conversion-two-exits';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { nextIdOf, profileAdd } from './helpers/asset-payments-outbox';
import { channelViewOf } from './helpers/asset-payments-node';

type Scratch = ReturnType<typeof scratch>;
const ok = { ok: true, actions: [] };
/** The host's refusal of an import for now, as a crossing lock makes it. */
const REFUSED = 'The host holds its lock: try the import again';

/** Both hosts declare the payments version. */
function declare(p: IConversionPair): void {
	for (const h of p.dualFunding)
		(
			h as unknown as { assetSplicePaymentsVersion?: number }
		).assetSplicePaymentsVersion = 1;
}
const tipOf = (p: IConversionPair, i: 0 | 1): number =>
	(p.managers[i] as unknown as { _currentBlockHeight: number })
		._currentBlockHeight;
const tips = (p: IConversionPair): number[] => [tipOf(p, 0), tipOf(p, 1)];
/** Side i's asset splice gate: the final transport's depth. */
const gateOf = (p: IConversionPair, i: 0 | 1): boolean =>
	(
		p.managers[i] as unknown as {
			finalTransport: { hasDepth(id: string): boolean };
		}
	).finalTransport.hasDepth(p.id);
/** Side i's listed state of the channel. */
const stateOf = (p: IConversionPair, i: 0 | 1): ChannelState | undefined =>
	p.managers[i].finalOpeningInfo(p.channelId)[0]?.state;
/** Side i's view as these tests compare it. */
function viewOf(p: IConversionPair, i: 0 | 1): Record<string, unknown> {
	const v = channelViewOf(p.stores[i], p.id);
	return {
		htlcs: v.htlcs.length,
		outbox: v.outbox,
		roundInProgress: v.roundInProgress
	};
}
const quiet = { htlcs: 0, outbox: 0, roundInProgress: false };
const committed = { htlcs: 1, outbox: 0, roundInProgress: false };
const waiting = { htlcs: 1, outbox: 1, roundInProgress: false };

/** Each `fundingVerified` of the manager's update transport, by channel. */
function asks(m: ChannelManager): string[] {
	const t = (
		m as unknown as { assetUpdates: { fundingVerified(id: string): void } }
	).assetUpdates;
	const calls: string[] = [];
	const call = t.fundingVerified.bind(t);
	t.fundingVerified = (id: string): void => {
		calls.push(id);
		call(id);
	};
	return calls;
}
/** Each evaluation of the manager's depth gates, by channel. */
function evaluations(m: ChannelManager): string[] {
	const own = m as unknown as { updateFinalDepth(id: string): void };
	const calls: string[] = [];
	const call = own.updateFinalDepth.bind(m);
	own.updateFinalDepth = (id: string): void => {
		calls.push(id);
		call(id);
	};
	return calls;
}

/** Side i's host imports: answered, refused for now, or held until `answer`. */
interface IImports {
	mode: 'answer' | 'refuse' | 'hold';
	/** The import calls made, answered or not. */
	calls: number;
	/** Answer every held import. */
	answer(): void;
}
function importsOf(p: IConversionPair, i: 0 | 1): IImports {
	const host = p.dualFunding[i] as unknown as {
		confirmSpliceFunding(ctx: IAssetSpliceConfirmation): Promise<void>;
	};
	const confirm = host.confirmSpliceFunding.bind(host);
	let held: (() => void)[] = [];
	const imports: IImports = {
		mode: 'answer',
		calls: 0,
		answer(): void {
			const out = held;
			held = [];
			for (const go of out) go();
		}
	};
	host.confirmSpliceFunding = async (
		ctx: IAssetSpliceConfirmation
	): Promise<void> => {
		imports.calls++;
		if (imports.mode === 'refuse') throw new Error(REFUSED);
		if (imports.mode === 'hold')
			await new Promise<void>((resolve): void => {
				held.push(resolve);
			});
		await confirm(ctx);
	};
	return imports;
}

/** Let promise chains and immediates run until `done`, a bounded number of turns. */
async function until(done: () => boolean): Promise<void> {
	for (let n = 0; n < 200 && !done(); n++)
		await new Promise<void>((resolve): void => {
			setImmediate(resolve);
		});
	expect(done(), 'the awaited step came').to.equal(true);
}

/**
 * The world: a converted era with the payments pair and an adopted in-era
 * asset splice child, both gates open.
 */
async function eraWorld(
	s: Scratch,
	label: string
): Promise<{ r: ILockRun; child: IAssetEraChild }> {
	const r = await lockRun(s, 'plain', { payments: true });
	await adoptBoth(r);
	declare(r.p);
	const child = await assetEraSplice(r, label);
	for (const i of [0, 1] as const) {
		expect(gateOf(r.p, i), label + ': side ' + i + "'s gate is open").to.equal(
			true
		);
		expect(viewOf(r.p, i), label + ': side ' + i + ' is quiet').to.deep.equal(
			quiet
		);
	}
	return { r, child };
}

/**
 * Side i crashes and is built again over its store, then starts as the node
 * does before any peer: its start pass, the tip and the splice watches. No
 * funding is reported. Returns its restore-ready emissions.
 */
function boot(r: ILockRun, i: 0 | 1): string[] {
	const { p } = r;
	p.crash(i);
	const m = p.managers[i];
	const ready: string[] = [];
	m.on('channel:restore-ready', (id: Buffer): void => {
		ready.push(id.toString('hex'));
	});
	m.deliverAssetSpliceUpdates();
	m.handleNewBlock(r.chain.tipHeight);
	m.restoreFinalOpeningBroadcasts();
	return ready;
}

/** The watcher's report of the child to side i, at its height and depth. */
function reportChild(r: ILockRun, i: 0 | 1, child: IAssetEraChild): void {
	const m = r.p.managers[i];
	m.observeFinalFunding(r.p.id, child.txid, child.height!, false);
	m.handleFundingConfirmed(r.p.channelId, child.txid as never);
}

/** Side i's chain check of the child; `lookup` can hold its proof. */
function check(
	r: ILockRun,
	i: 0 | 1,
	child: IAssetEraChild,
	lookup: Promise<void> = Promise.resolve()
): Promise<void> {
	return r.p.managers[i].observeAssetSpliceFunding(
		r.p.id,
		child.txid,
		child.height!,
		async (h: number): Promise<IAssetSpliceAnchor> => {
			await lookup;
			return r.chain.prove(child.txid, h);
		},
		(): boolean => true
	);
}

/** Both sides see the peer again; nothing is delivered yet. */
function reconnect(p: IConversionPair): void {
	p.link.connected = true;
	p.managers.forEach((m, i): void => m.handlePeerReconnected(p.nodeIds[1 - i]));
}
/** Both sides connect and reestablish; nobody reports a funding. */
async function reestablish(p: IConversionPair): Promise<void> {
	reconnect(p);
	await settleLong(p);
}
/** Let promise chains and immediates run `n` turns, delivering nothing. */
async function turns(n: number): Promise<void> {
	for (let k = 0; k < n; k++)
		await new Promise<void>((resolve): void => {
			setImmediate(resolve);
		});
}

/** Lookups of the child that can be held, each until its own release. */
interface IHeldLookups {
	/** The releases of the lookups held so far, in order. */
	holds: (() => void)[];
	/** Whether a lookup that starts now is held. */
	holding: boolean;
	/** Whether a lookup that starts now fails. */
	failing: boolean;
	prove(h: number): Promise<IAssetSpliceAnchor>;
}
function heldLookups(r: ILockRun, child: IAssetEraChild): IHeldLookups {
	const lookups: IHeldLookups = {
		holds: [],
		holding: false,
		failing: false,
		async prove(h: number): Promise<IAssetSpliceAnchor> {
			if (lookups.failing) throw new Error('Asset splice header unavailable');
			if (lookups.holding)
				await new Promise<void>((resolve): void => {
					lookups.holds.push(resolve);
				});
			return r.chain.prove(child.txid, h);
		}
	};
	return lookups;
}
/** Side i's chain check of the child through `lookups`. */
const checkThrough = (
	r: ILockRun,
	i: 0 | 1,
	child: IAssetEraChild,
	lookups: IHeldLookups
): Promise<void> =>
	r.p.managers[i].observeAssetSpliceFunding(
		r.p.id,
		child.txid,
		child.height!,
		(h: number): Promise<IAssetSpliceAnchor> => lookups.prove(h),
		(): boolean => true
	);
/** A chain check of side i that cannot prove the child, and the report after it, which closes the gate. */
async function failedCheck(
	r: ILockRun,
	i: 0 | 1,
	child: IAssetEraChild,
	lookups: IHeldLookups
): Promise<void> {
	lookups.failing = true;
	const outcome = await checkThrough(r, i, child, lookups).then(
		(): string => 'proved',
		(e: Error): string => e.message
	);
	lookups.failing = false;
	expect(outcome).to.equal('Asset splice header unavailable');
	reportChild(r, i, child);
	expect(gateOf(r.p, i), 'the failed check closes the gate').to.equal(false);
}
/** Whether side i's final transport holds an established connection. */
const connectedOf = (p: IConversionPair, i: 0 | 1): boolean =>
	(
		p.managers[i] as unknown as {
			finalTransport: { connected(id: string): boolean };
		}
	).finalTransport.connected(p.id);

/** Side i admits an add of payment `n` at its next id. */
function addAt(p: IConversionPair, i: 0 | 1, n: number): void {
	const id = nextIdOf(p.stores[i], p.id);
	expect(
		profileAdd(p.managers[i], p.channelId, id, n, {
			cltvExpiry: tipOf(p, i) + 400
		}),
		'side ' + i + ' admits payment ' + n
	).to.deep.equal(ok);
}

/** What either side sent since `from`, as "<side>:<name>". */
const sentSince = (p: IConversionPair, from: number): string[] =>
	p.link.sent.slice(from).map((x): string => x.from + ':' + x.name);

describe('An asset era child imported again after a restart: its gate opens at the import (#2333)', function () {
	this.timeout(180000);
	const s = scratch('asset-era-import-wake-');
	afterEach((): void => s.release());

	it("I1 (red at base). the import asked again at the reconnect is answered after the gate's last evaluation: the gate opens at the answer, the channel is ready and the add that waited is committed, with no recheck and no block", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, child } = await eraWorld(s, 'I1');
			const { p } = r;
			const i = p.opener,
				k = (1 - i) as 0 | 1;
			const imports = importsOf(p, i);
			const ready = boot(r, i);
			// The boot's check meets the host's refusal; the watcher reports after it.
			imports.mode = 'refuse';
			expect(
				await check(r, i, child).then(
					(): string => 'answered',
					(e: Error): string => e.message
				),
				"the boot's check meets the refusal"
			).to.equal(REFUSED);
			reportChild(r, i, child);
			expect(gateOf(p, i), 'the report leaves the gate closed').to.equal(false);
			// The reconnect proves the child again; its import is held.
			imports.mode = 'hold';
			p.link.hold({ from: k, name: 'SPLICE_LOCKED' });
			await reestablish(p);
			addAt(p, i, 1);
			await settleLong(p);
			const before = tips(p);
			expect(
				{
					imports: imports.calls,
					gate: gateOf(p, i),
					state: stateOf(p, i),
					ready: [...ready],
					views: [viewOf(p, i), viewOf(p, k)]
				},
				'the import is asked again and held: the gate is closed and the add waits'
			).to.deep.equal({
				imports: 2,
				gate: false,
				state: ChannelState.AWAITING_FUNDING_CONFIRMED,
				ready: [],
				views: [waiting, quiet]
			});
			// The gate as our own splice_locked goes on the link.
			const atLock: boolean[] = [];
			p.link.taps.push((x): void => {
				if (x.from === i && x.name === 'SPLICE_LOCKED')
					atLock.push(gateOf(p, i));
			});
			const delivered = p.link.delivered.length;
			imports.answer();
			await until((): boolean => atLock.length > 0);
			expect(
				{
					atLock: [...atLock],
					gate: gateOf(p, i),
					delivered: p.link.delivered.length - delivered
				},
				'at the answer our lock goes, then the gate opens, before anything is delivered'
			).to.deep.equal({ atLock: [false], gate: true, delivered: 0 });
			await settleLong(p);
			expect(
				{
					imports: imports.calls,
					gate: gateOf(p, i),
					state: stateOf(p, i),
					ready,
					views: [viewOf(p, i), viewOf(p, k)],
					held: p.link.held.map((x): string => x.from + ':' + x.name)
				},
				"at the answer the gate opens, the channel is ready and the add is committed on both sides, the peer's lock still held"
			).to.deep.equal({
				imports: 2,
				gate: true,
				state: ChannelState.CHANNEL_READY,
				ready: [p.id],
				views: [committed, committed],
				held: [`${k}:SPLICE_LOCKED`]
			});
			expect(tips(p), 'no block').to.deep.equal(before);
			expect(p.errors, 'no error').to.deep.equal([[], []]);
		});
	});

	it("I2 (pin, green at base). an import that lands before the child's report opens nothing; a settle that changes nothing evaluates nothing new: a chain check none, the peer's splice_locked once, by the receive's own settle", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, child } = await eraWorld(s, 'I2');
			const { p } = r;
			const i = p.opener,
				k = (1 - i) as 0 | 1;
			const imports = importsOf(p, i);
			boot(r, i);
			const m = p.managers[i];
			await check(r, i, child);
			expect(
				{ imports: imports.calls, gate: gateOf(p, i) },
				"the boot's check lands the import, and the child not yet reported keeps the gate closed"
			).to.deep.equal({ imports: 1, gate: false });
			reportChild(r, i, child);
			expect(gateOf(p, i), "the watcher's report opens the gate").to.equal(
				true
			);
			const evaluated = evaluations(m),
				asked = asks(m);
			const since = p.link.sent.length;
			await check(r, i, child);
			// `evaluated` is what this pins. With the peer away #2331's check end
			// asks nothing either (it needs a connection), and `sent` pins that
			// our lock is not sent again.
			expect(
				{
					gate: gateOf(p, i),
					evaluated: [...evaluated],
					asked: [...asked],
					sent: sentSince(p, since)
				},
				'a chain check that finds the import in place evaluates no gate'
			).to.deep.equal({ gate: true, evaluated: [], asked: [], sent: [] });
			expect(
				await m.receiveAssetSpliceLocked(
					p.nodeIds[k],
					encodeSpliceLockedMessage({
						channelId: p.channelId,
						fundingTxid: Buffer.from(child.txid, 'hex').reverse()
					})
				),
				"the peer's splice_locked is taken"
			).to.equal(true);
			expect(
				{
					imports: imports.calls,
					gate: gateOf(p, i),
					evaluated,
					asked,
					sent: sentSince(p, since)
				},
				"the peer's splice_locked that finds it in place evaluates once, by the receive's own settle"
			).to.deep.equal({
				imports: 1,
				gate: true,
				evaluated: [p.id],
				asked: [],
				sent: []
			});
			expect(p.errors, 'no error').to.deep.equal([[], []]);
		});
	});

	it("I3 (red at base). the gate stays closed while a re-proof holds it: the superseded proof's import answer evaluates nothing; the re-proof lands it and opens the gate at its end, its opening with the peer away asks nothing, and the reestablish emits restore-ready once", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, child } = await eraWorld(s, 'I3');
			const { p } = r;
			const i = p.opener;
			const imports = importsOf(p, i);
			const ready = boot(r, i);
			const m = p.managers[i];
			reportChild(r, i, child);
			expect(gateOf(p, i), 'the report leaves the gate closed').to.equal(false);
			// A check whose import is held.
			imports.mode = 'hold';
			const first = check(r, i, child);
			await until((): boolean => imports.calls === 1);
			imports.mode = 'answer';
			// The re-proof: the next check, its lookup held.
			let release!: () => void;
			const lookup = new Promise<void>((resolve): void => {
				release = resolve;
			});
			const second = check(r, i, child, lookup);
			reportChild(r, i, child);
			const evaluated = evaluations(m),
				asked = asks(m);
			imports.answer();
			await first;
			await settleLong(p);
			expect(
				{
					gate: gateOf(p, i),
					available: m.isAssetSpliceFundingAvailable(p.id, child.txid),
					evaluated: [...evaluated],
					asked: [...asked]
				},
				"the superseded proof's import answer evaluates nothing, and the gate stays closed"
			).to.deep.equal({
				gate: false,
				available: false,
				evaluated: [],
				asked: []
			});
			release();
			await second;
			expect(
				{ gate: gateOf(p, i), evaluated: [...evaluated] },
				'the re-proof lands the answer and opens the gate at its end, before any report'
			).to.deep.equal({ gate: true, evaluated: [p.id] });
			reportChild(r, i, child);
			await settleLong(p);
			expect(
				{
					imports: imports.calls,
					gate: gateOf(p, i),
					asked: [...asked],
					ready: [...ready]
				},
				'the import is asked once and the gate opens, which with the peer away asks nothing'
			).to.deep.equal({ imports: 1, gate: true, asked: [], ready: [] });
			await reestablish(p);
			expect(
				{ gate: gateOf(p, i), ready },
				'the reestablish emits restore-ready once'
			).to.deep.equal({ gate: true, ready: [p.id] });
			expect(p.errors, 'no error').to.deep.equal([[], []]);
		});
	});

	it("I4 (red at base). a reconnect re-proof finds the import in place after a failed check closed the gate: at the re-proof's end the gate is evaluated once and opens, nothing pumps before the reestablish's resume, and the listing is ready after it", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, child } = await eraWorld(s, 'I4');
			const { p } = r;
			const i = p.opener,
				k = (1 - i) as 0 | 1;
			const imports = importsOf(p, i);
			const ready = boot(r, i);
			const m = p.managers[i];
			const lookups = heldLookups(r, child);
			await checkThrough(r, i, child, lookups);
			reportChild(r, i, child);
			expect(
				gateOf(p, i),
				"the boot's check and the report open the gate"
			).to.equal(true);
			p.link.hold({ from: k, name: 'SPLICE_LOCKED' });
			await failedCheck(r, i, child, lookups);
			// The reconnect proves the child again, its lookup held.
			lookups.holding = true;
			reconnect(p);
			await until((): boolean => lookups.holds.length === 1);
			lookups.holding = false;
			const before = tips(p);
			const evaluated = evaluations(m),
				asked = asks(m);
			lookups.holds[0]();
			await until((): boolean =>
				m.isAssetSpliceFundingAvailable(p.id, child.txid)
			);
			await turns(2);
			expect(
				{
					gate: gateOf(p, i),
					evaluated: [...evaluated],
					connected: connectedOf(p, i),
					asked: [...asked]
				},
				"at the re-proof's end the gate is evaluated once and opens, before the reestablish, and nothing pumps"
			).to.deep.equal({
				gate: true,
				evaluated: [p.id],
				connected: false,
				asked: []
			});
			await settleLong(p);
			expect(
				{
					imports: imports.calls,
					gate: gateOf(p, i),
					state: stateOf(p, i),
					connected: connectedOf(p, i),
					ready,
					held: p.link.held.map((x): string => x.from + ':' + x.name)
				},
				"after the reestablish the listing is ready, the peer's lock still held"
			).to.deep.equal({
				imports: 1,
				gate: true,
				state: ChannelState.CHANNEL_READY,
				connected: true,
				ready: [p.id],
				held: [`${k}:SPLICE_LOCKED`]
			});
			expect(tips(p), 'no block').to.deep.equal(before);
			expect(p.errors, 'no error').to.deep.equal([[], []]);
		});
	});

	it("I5 (pin, green at base). a reconnect re-proof that a chain check supersedes during its lookup ends with the gate closed while the check holds it, asking nothing; the check's report opens it", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, child } = await eraWorld(s, 'I5');
			const { p } = r;
			const i = p.opener,
				k = (1 - i) as 0 | 1;
			boot(r, i);
			const m = p.managers[i];
			const lookups = heldLookups(r, child);
			await checkThrough(r, i, child, lookups);
			reportChild(r, i, child);
			expect(
				gateOf(p, i),
				"the boot's check and the report open the gate"
			).to.equal(true);
			p.link.hold({ from: k, name: 'SPLICE_LOCKED' });
			await failedCheck(r, i, child, lookups);
			// The reconnect proves the child again, its lookup held.
			lookups.holding = true;
			reconnect(p);
			await until((): boolean => lookups.holds.length === 1);
			// A chain check supersedes it, its lookup held, and a report lands inside.
			const supersedes = checkThrough(r, i, child, lookups);
			await until((): boolean => lookups.holds.length === 2);
			lookups.holding = false;
			reportChild(r, i, child);
			expect(
				gateOf(p, i),
				'the report inside the check leaves the gate closed'
			).to.equal(false);
			const asked = asks(m);
			lookups.holds[0]();
			await turns(8);
			expect(
				{
					gate: gateOf(p, i),
					available: m.isAssetSpliceFundingAvailable(p.id, child.txid),
					asked: [...asked]
				},
				"the superseded re-proof's end leaves the gate closed while the check holds it, and asks nothing"
			).to.deep.equal({ gate: false, available: false, asked: [] });
			lookups.holds[1]();
			await supersedes;
			reportChild(r, i, child);
			await settleLong(p);
			expect(
				{ gate: gateOf(p, i), state: stateOf(p, i) },
				"the check's report opens the gate, and after the reestablish the listing is ready"
			).to.deep.equal({ gate: true, state: ChannelState.CHANNEL_READY });
			expect(p.errors, 'no error').to.deep.equal([[], []]);
		});
	});

	it("I6. a reconnect re-proof whose lookup outlasts the reestablish, the gate open throughout: restore-ready is emitted once at the re-proof's end, with no block, no report and the peer's splice_locked held", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, child } = await eraWorld(s, 'I6');
			const { p } = r;
			const i = p.opener,
				k = (1 - i) as 0 | 1;
			const ready = boot(r, i);
			const lookups = heldLookups(r, child);
			await checkThrough(r, i, child, lookups);
			reportChild(r, i, child);
			const before = tips(p);
			p.link.hold({ from: k, name: 'SPLICE_LOCKED' });
			lookups.holding = true;
			await reestablish(p);
			expect(
				{
					holds: lookups.holds.length,
					connected: connectedOf(p, i),
					gate: gateOf(p, i),
					ready: [...ready]
				},
				'the reestablish is done, the gate is open and the lookup is held'
			).to.deep.equal({ holds: 1, connected: true, gate: true, ready: [] });
			lookups.holds[0]();
			await settleLong(p);
			expect(
				{
					gate: gateOf(p, i),
					ready,
					held: p.link.held.map((x): string => x.from + ':' + x.name)
				},
				"restore-ready is emitted at the re-proof's end"
			).to.deep.equal({
				gate: true,
				ready: [p.id],
				held: [`${k}:SPLICE_LOCKED`]
			});
			expect(tips(p), 'no block').to.deep.equal(before);
			expect(p.errors, 'no error').to.deep.equal([[], []]);
		});
	});
});
