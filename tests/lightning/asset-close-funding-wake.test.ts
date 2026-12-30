/**
 * #2310: a stored cooperative close of an asset channel of the private
 * splice profile takes its next step when the channel's live funding is
 * verified after a restart, not at the next block. The pair's channel took
 * one fee round first, so after a restart its reestablish sends no
 * channel_ready and the opening's depth calls no resume, as on regtest,
 * where the channel had paid both ways. No case mines a block after the
 * restart, unless it says so.
 *
 * - W1 (5, 6): a restarted acceptor holds the opener's layout while its
 *   funding is not live; at the opening's depth it proposes, and the close
 *   is signed and broadcast. With and without the node's start pass, so the
 *   wake does not depend on the channels restored at this start.
 * - W2: a restarted opener begins its layout at the opening's depth.
 * - W3: the chain's report, the lock retry and the peer's splice_locked
 *   each move the close when they are what makes the funding live.
 * - W4 (#2314): a reconnect with no restart proves an adopted asset splice
 *   again. The depth gate stays open for the lookup, so no reopening
 *   follows it: the stored close moves at the check's end, with no chain
 *   report and the peer's splice_locked still held.
 * - G1 (green at base): a converted era, live at once after a restart,
 *   closes at the reconnect as before: the same messages, one proposal per
 *   host.
 * - G2 (green at base): every trigger on a channel with no close sends and
 *   records nothing.
 * - G3 (green at base): a restarted opener whose signature is on record
 *   sends it once at the reconnect and not again when its funding
 *   verifies; the next block sends it again and the close completes.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { encodeSpliceLockedMessage } from '../../src/lightning/message/splice';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import { channelTypeRecordsOf } from '../../src/lightning/storage/final-channel-type';
import { scratch } from './helpers/channel-type-pairs';
import { CloseHostStub } from './helpers/asset-close-host';
import { adoptBoth, assetEraSplice, lockRun } from './helpers/conversion-lock';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	SCRIPTS,
	blocks,
	closeOf,
	closed,
	run,
	start,
	tipOf,
	type IRun
} from './helpers/asset-close-run';

type Scratch = ReturnType<typeof scratch>;

/** The manager's close transport, as these tests read it. */
interface ICloseView {
	sessions: Map<string, unknown>;
	offers: Map<string, { bytes?: Buffer }>;
	open: Set<string>;
}
const closeTransportOf = (m: ChannelManager): ICloseView =>
	(m as unknown as { assetClose: ICloseView }).assetClose;
/** The channel's live funding is verified (the close's `live` port). */
const liveOf = (m: ChannelManager, id: string): boolean =>
	(
		m as unknown as { assetUpdateHeight(id: string): number | undefined }
	).assetUpdateHeight(id) !== undefined;
const proposals = (r: IRun, i: 0 | 1): number =>
	r.hosts[i].calls.filter((c): boolean => c === 'proposeClose').length;
const lockedFor = (r: IRun): Buffer =>
	encodeSpliceLockedMessage({
		channelId: r.p.channelId,
		fundingTxid: Buffer.alloc(32, 1)
	});

/** Both sides connect and reestablish; nobody reports the funding. */
async function reestablish(r: IRun): Promise<void> {
	const { p } = r;
	p.link.connected = true;
	p.managers.forEach((m, i): void => m.handlePeerReconnected(p.nodeIds[1 - i]));
	await settleLong(p);
}

/** Side i's funding reported as the pair's reconnect reports it. */
async function fund(r: IRun, i: 0 | 1): Promise<void> {
	const { p } = r;
	const m = p.managers[i];
	m.observeAssetOpeningAnchor(p.id, true, undefined, PAIR_HEIGHT - 10);
	m.observeFinalFunding(p.id, p.fundingTxid, PAIR_HEIGHT - 10, false);
	m.handleFundingConfirmed(p.channelId, p.fundingTxid);
	await settleLong(p);
}

interface ICrashed {
	r: IRun;
	/** The restarted side. */
	i: 0 | 1;
	/** Its channel:restore-ready emissions. */
	ready: string[];
}

/**
 * The acceptor's layout cuts the link: both shutdowns are on record at both
 * sides and nothing is agreed. Then side `who` crashes and is built again
 * over its store; with `restored`, the node's start pass runs.
 */
async function cutAndCrash(
	s: Scratch,
	generation: 5 | 6,
	who: 'O' | 'A',
	restored: boolean
): Promise<ICrashed> {
	const r = await run(s, generation, { rounds: 1 });
	const { p } = r;
	p.link.cutAt({ from: r.A, name: 'asset_close:layout' });
	expect(start(r, r.O).ok).to.equal(true);
	await settleLong(p);
	expect(p.link.connected, 'the layout cuts').to.equal(false);
	for (const k of [0, 1] as const) {
		const close = closeOf(r, k)!;
		expect(!!close.localShutdown && !!close.peerShutdown).to.equal(true);
		expect(close.asset?.agreed).to.equal(undefined);
	}
	const i = r[who];
	p.crash(i);
	const ready: string[] = [];
	p.managers[i].on('channel:restore-ready', (id: Buffer): void => {
		ready.push(id.toString('hex'));
	});
	if (restored) p.managers[i].deliverAssetSpliceUpdates();
	return { r, i, ready };
}

describe('Cooperative close of an asset channel: the next step at the live funding after a restart (#2310)', function () {
	this.timeout(120000);
	const s = scratch('asset-close-funding-wake-');
	afterEach((): void => s.release());

	for (const generation of [5, 6] as const)
		for (const restored of [true, false] as const)
			it(`W1 (${generation}, ${
				restored ? 'restored at start' : 'no start pass'
			}). a restarted acceptor holding the opener's layout while its funding is not live proposes at the opening's depth, and the close is signed and broadcast with no block`, async (): Promise<void> => {
				await withPaymentsSwitch(async (): Promise<void> => {
					const { r, ready } = await cutAndCrash(s, generation, 'A', restored);
					const { p, O, A } = r;
					const tips = p.managers.map(tipOf);
					const before = proposals(r, A);
					await reestablish(r);
					expect({
						live: liveOf(p.managers[A], p.id),
						offer: !!closeTransportOf(p.managers[A]).offers.get(p.id)?.bytes,
						session: closeTransportOf(p.managers[A]).sessions.has(p.id),
						opener: closeTransportOf(p.managers[O]).sessions.has(p.id),
						proposed: proposals(r, A) - before,
						ready: ready.length
					}).to.deep.equal({
						live: false,
						offer: true,
						session: false,
						opener: true,
						proposed: 0,
						ready: 0
					});
					await fund(r, A);
					expect(liveOf(p.managers[A], p.id)).to.equal(true);
					closed(r);
					expect(proposals(r, A) - before).to.equal(1);
					expect(ready.length).to.equal(restored ? 1 : 0);
					expect(p.managers.map(tipOf)).to.deep.equal(tips);
				});
			});

	it("W2. a restarted opener whose funding is not live at the reconnect begins its layout at the opening's depth, with no block", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, ready } = await cutAndCrash(s, 5, 'O', true);
			const { p, O, A } = r;
			const tips = p.managers.map(tipOf);
			const before = proposals(r, O);
			await reestablish(r);
			expect({
				live: liveOf(p.managers[O], p.id),
				opener: closeTransportOf(p.managers[O]).sessions.has(p.id),
				offer: closeTransportOf(p.managers[A]).offers.has(p.id),
				proposed: proposals(r, O) - before
			}).to.deep.equal({
				live: false,
				opener: false,
				offer: false,
				proposed: 0
			});
			await fund(r, O);
			closed(r);
			expect(proposals(r, O) - before).to.equal(1);
			expect(ready.length).to.equal(1);
			expect(p.managers.map(tipOf)).to.deep.equal(tips);
		});
	});

	for (const trigger of [
		'the chain report',
		'the lock retry',
		"the peer's splice_locked"
	] as const)
		it(`W3 (${trigger}). the acceptor's funding held unverified until ${trigger} verifies it: the held layout is taken then, with no block`, async (): Promise<void> => {
			await withPaymentsSwitch(async (): Promise<void> => {
				const { r, i } = await cutAndCrash(s, 5, 'A', false);
				const { p } = r;
				const m = p.managers[i];
				const own = m as unknown as Record<string, unknown>;
				const height = (
					own.assetUpdateHeight as (id: string) => number | undefined
				).bind(m);
				const hold = { held: true };
				own.assetUpdateHeight = (id: string): number | undefined =>
					hold.held ? undefined : height(id);
				const confirmation = (
					m as unknown as { assetSpliceConfirmation: Record<string, unknown> }
				).assetSpliceConfirmation;
				try {
					const tips = p.managers.map(tipOf);
					await reestablish(r);
					await fund(r, i);
					expect({
						offer: !!closeTransportOf(m).offers.get(p.id)?.bytes,
						session: closeTransportOf(m).sessions.has(p.id),
						agreed: closeOf(r, i)!.asset?.agreed
					}).to.deep.equal({ offer: true, session: false, agreed: undefined });
					if (trigger === 'the chain report') {
						// Freed once the report is stored, as the funding's height reads it.
						const seen = (
							m as unknown as { finalObservedFunding: Map<string, unknown> }
						).finalObservedFunding;
						const set = seen.set.bind(seen);
						seen.set = (k: string, v: unknown): Map<string, unknown> => {
							hold.held = false;
							return set(k, v);
						};
						try {
							m.observeFinalFunding(
								p.id,
								p.fundingTxid,
								PAIR_HEIGHT - 10,
								false
							);
						} finally {
							delete (seen as Partial<typeof seen>).set;
						}
					} else if (trigger === 'the lock retry') {
						confirmation.retry = async (): Promise<void> => {
							hold.held = false;
						};
						await m.retryAssetSpliceLocks(p.id);
					} else {
						confirmation.receive = async (): Promise<boolean> => {
							hold.held = false;
							return true;
						};
						expect(
							await m.receiveAssetSpliceLocked(p.nodeIds[1 - i], lockedFor(r))
						).to.equal(true);
					}
					await settleLong(p);
					closed(r);
					expect(p.managers.map(tipOf)).to.deep.equal(tips);
				} finally {
					delete own.assetUpdateHeight;
					delete confirmation.retry;
					delete confirmation.receive;
				}
			});
		});

	for (const side of ['O', 'A'] as const)
		it(`W4 (${side}). a reconnect with no restart proves the adopted splice again with a close stored: the close waits for the lookup and completes at the check's end, with no block, no report and the peer's splice_locked held`, async (): Promise<void> => {
			await withPaymentsSwitch(async (): Promise<void> => {
				const hosts: IRun['hosts'] = [
					new CloseHostStub(0),
					new CloseHostStub(1)
				];
				for (const h of hosts)
					Object.assign(h, { assetSplicePaymentsVersion: 1 });
				const lock = await lockRun(s, 'plain', {
					payments: true,
					closeHosts: hosts,
					built: (m, i): void => m.setMonitorDestinationScript(SCRIPTS[i])
				});
				await adoptBoth(lock);
				const child = await assetEraSplice(lock, 'W4 ' + side);
				const { p, chain } = lock;
				const O = p.opener;
				const r: IRun = { p, hosts, O, A: (1 - O) as 0 | 1 };
				const i = r[side];
				const m = p.managers[i];

				// The last chain check, whose lookup the reconnect asks again.
				let lookup: Promise<void> = Promise.resolve();
				let lookups = 0;
				await m.observeAssetSpliceFunding(
					p.id,
					child.txid,
					child.height!,
					async (h: number): Promise<IAssetSpliceAnchor> => {
						lookups++;
						await lookup;
						return chain.prove(child.txid, h);
					},
					(): boolean => true
				);

				p.link.cutAt({ from: r.A, name: 'asset_close:layout' });
				expect(start(r, O).ok).to.equal(true);
				await settleLong(p);
				expect(p.link.connected, 'the layout cuts').to.equal(false);
				expect(liveOf(m, p.id), 'live while away').to.equal(true);

				const tips = p.managers.map(tipOf);
				const before = proposals(r, i);
				let release!: () => void;
				lookup = new Promise<void>((resolve): void => {
					release = resolve;
				});
				lookups = 0;
				p.link.hold({ from: (1 - i) as 0 | 1, name: 'SPLICE_LOCKED' });
				await reestablish(r);
				const gate = (
					m as unknown as {
						finalTransport: { hasDepth(id: string): boolean };
					}
				).finalTransport;
				expect(
					{
						lookups,
						gate: gate.hasDepth(p.id),
						live: liveOf(m, p.id),
						session: closeTransportOf(m).sessions.has(p.id),
						proposed: proposals(r, i) - before
					},
					'the close waits for the lookup, with the depth gate open'
				).to.deep.equal({
					lookups: 1,
					gate: true,
					live: false,
					session: false,
					proposed: 0
				});

				release();
				await settleLong(p);
				closed(r);
				expect(proposals(r, i) - before).to.equal(1);
				expect(
					p.link.held.map((x): string => x.name),
					"the peer's lock is still held"
				).to.deep.equal(['SPLICE_LOCKED']);
				expect(p.managers.map(tipOf), 'no block').to.deep.equal(tips);
			});
		});

	it('G1. a converted era, live at once after the acceptor restarts, closes at the reconnect as before: the same messages and one proposal per host, with no block', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const r = await run(s, 'era');
			const { p, O, A } = r;
			p.link.cutAt({ from: A, name: 'asset_close:layout' });
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			expect(p.link.connected).to.equal(false);
			const tip = tipOf(p.managers[O]);
			const record = channelTypeRecordsOf(p.stores[A], p.id).at(-1)!;
			const txid = Transaction.fromHex(record.funding.fundingTxHex).getId();
			const observed = (
				p.managers[O] as unknown as {
					finalObservedFunding: Map<string, Map<string, { height: number }>>;
				}
			).finalObservedFunding
				.get(p.id)!
				.get(txid)!.height;
			p.crash(A);
			// The chain's reports at start, before any peer.
			const m = p.managers[A];
			m.handleNewBlock(tip);
			m.observeFinalFunding(p.id, txid, observed, false);
			m.handleFundingConfirmed(p.channelId, txid as never);
			expect(liveOf(m, p.id)).to.equal(true);
			const since = p.link.delivered.length;
			const before = [proposals(r, 0), proposals(r, 1)];
			await p.reconnect();
			await settleLong(p);
			closed(r);
			expect(p.link.trace().slice(since)).to.deep.equal([
				`${O}:CHANNEL_REESTABLISH`,
				`${A}:CHANNEL_REESTABLISH`,
				`${A}:SHUTDOWN`,
				`${O}:SHUTDOWN`,
				`${O}:asset_close:layout`,
				`${A}:asset_close:layout`,
				`${A}:asset_close:layout_ack`,
				`${O}:asset_close:layout_ack`,
				`${O}:asset_close_consent`,
				`${A}:asset_close_consent`,
				`${A}:asset_close:authorization`,
				`${A}:asset_close:authorization`,
				`${O}:asset_close:authorization`,
				`${O}:asset_close:authorization`,
				`${O}:asset_close:final_ack`,
				`${A}:asset_close:final_ack`,
				`${O}:asset_close:final`,
				`${A}:asset_close:final`
			]);
			expect([
				proposals(r, 0) - before[0],
				proposals(r, 1) - before[1]
			]).to.deep.equal([1, 1]);
			expect([tipOf(p.managers[O]), tipOf(m)]).to.deep.equal([tip, tip]);
		});
	});

	it('G2. on a channel with no close, the opening depth, the chain report, the lock retry and splice_locked (taken or not) send nothing and record nothing', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const r = await run(s, 5, { rounds: 1 });
			const { p, A } = r;
			p.crash(A);
			const m = p.managers[A];
			const ready: string[] = [];
			m.on('channel:restore-ready', (id: Buffer): void => {
				ready.push(id.toString('hex'));
			});
			m.deliverAssetSpliceUpdates();
			const since = p.link.sent.length;
			await reestablish(r);
			expect(liveOf(m, p.id)).to.equal(false);
			await fund(r, A);
			expect(liveOf(m, p.id)).to.equal(true);
			m.observeFinalFunding(p.id, p.fundingTxid, PAIR_HEIGHT - 10, false);
			await m.retryAssetSpliceLocks(p.id);
			const confirmation = (
				m as unknown as { assetSpliceConfirmation: Record<string, unknown> }
			).assetSpliceConfirmation;
			confirmation.receive = async (): Promise<boolean> => true;
			try {
				expect(
					await m.receiveAssetSpliceLocked(p.nodeIds[1 - A], lockedFor(r))
				).to.equal(true);
			} finally {
				delete confirmation.receive;
			}
			expect(
				await m.receiveAssetSpliceLocked(p.nodeIds[1 - A], Buffer.alloc(0))
			).to.equal(false);
			await settleLong(p);
			expect(
				p.link.sent
					.slice(since)
					.map((x): string => x.name)
					.filter(
						(n): boolean => n === 'SHUTDOWN' || n.startsWith('asset_close')
					)
			).to.deep.equal([]);
			expect([closeOf(r, 0), closeOf(r, 1)]).to.deep.equal([null, null]);
			expect(closeTransportOf(m).open.size).to.equal(0);
			expect(ready.length).to.equal(1);
			expect(p.errors[A]).to.deep.equal([]);
		});
	});

	it('G3. a restarted opener whose signature is on record sends it once at the reconnect and not again when its funding verifies; the next block sends it again and the close completes', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const r = await run(s, 5, { rounds: 1 });
			const { p, O, A } = r;
			p.link.cutAt({ from: A, name: 'asset_close:final' });
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			expect(p.link.connected, "the acceptor's answer cuts").to.equal(false);
			expect(p.stores[O].assetCloseSigning(p.id)).to.equal(true);
			expect(closeOf(r, O)!.localTransaction).to.equal(undefined);
			p.crash(O);
			const since = p.link.sent.length;
			const finals = (): number =>
				p.link.sent
					.slice(since)
					.filter(
						(x): boolean => x.from === O && x.name === 'asset_close:final'
					).length;
			// The acceptor's answers are lost, so the opener's close stays open.
			p.link.drop({ from: A, name: 'asset_close:final' });
			await reestablish(r);
			expect({
				live: liveOf(p.managers[O], p.id),
				finals: finals()
			}).to.deep.equal({ live: false, finals: 1 });
			await fund(r, O);
			expect({
				live: liveOf(p.managers[O], p.id),
				finals: finals(),
				signed: closeOf(r, O)!.localTransaction
			}).to.deep.equal({ live: true, finals: 1, signed: undefined });
			p.link.clearRules();
			blocks(r, 1);
			await settleLong(p);
			closed(r);
			expect(finals()).to.equal(2);
		});
	});
});
