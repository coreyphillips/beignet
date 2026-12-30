/**
 * #2324: on a converted asset era with an adopted in-era splice child, a
 * chain check that cannot prove the child closes its asset splice gate
 * until the next check. An update that reaches the update transport
 * then waits in the outbox. When the gate opens again, it goes, with no
 * block. The world: a plain opening converted to asset with the payments
 * pair (`lockRun(s, 'plain', { payments: true })` and `adoptBoth`, as
 * asset-payments-delivery-managers.test.ts), then an in-era asset splice
 * adopted on both sides (`assetEraSplice`). The gate is closed by a chain
 * check: the coordinator's observation of the child, whose lookup fails,
 * then the funding report the watcher makes after it.
 *
 * - R1 (O, A) (red at base): an add the dipping side admits while its gate
 *   is closed waits in its outbox, and is committed on both sides once the
 *   gate opens; the reopening asks the transport once.
 * - R2 (red at base): the regtest shape. The acceptor's gate closes after
 *   the opener's HTLC is committed; its fulfil waits, then settles the HTLC
 *   at the reopening, and neither side keeps an HTLC.
 * - R3 (red at base, and with the gate's wake alone): a check whose lookup
 *   the gate stays open through, with the update height gone for it
 *   (#2304). An add admitted then waits; a check superseded during its
 *   lookup ends with the child unavailable and asks nothing; the next check
 *   ends with the child available and the gate open, and the add is
 *   committed on both sides, asked once, with no block. The watcher's
 *   report after it changes no gate and asks nothing.
 * - R4 (#2304; red at #2331): a report inside the lookup finds the child
 *   available and leaves the gate open, so no reopening follows: the add
 *   admitted then goes at the lookup's end. By the chain check, by the
 *   peer's splice_locked, and by a reconnect whose lookup outlasts the
 *   reestablish, with no report after either re-proof. The reconnect's add
 *   goes too while another channel's splice, proved next, is in its lookup.
 * - R5 (#2304; pin): the host's verify is part of the check. An add
 *   admitted while it is asked waits, and is committed on neither side when
 *   the host refuses. The next check that it answers commits the add.
 * - C1 (red at base): the same with a cooperative close on record: the
 *   close waits for the HTLC, then completes once the fulfil's round ends.
 * - C2 (pin, green at base; control: C1): a close with no HTLC: the
 *   acceptor holds the opener's layout while its gate is closed, and the
 *   close completes at the reopening (the depth's own wake, #2310).
 * - U1 (pin, green at base; control: R1): a gate write that changes
 *   nothing, open or closed, asks the update transport nothing, wakes no
 *   close and sends nothing. A reopening while the peer is away asks
 *   nothing either; the reconnect's resume sends what waited.
 * - F1 (pin, green at base; control: R1): an asset opening on its own
 *   funding is as before: its gate's reopening asks the update transport
 *   nothing, and the add that waited goes at the next block.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { encodeSpliceLockedMessage } from '../../src/lightning/message/splice';
import { scratch } from './helpers/channel-type-pairs';
import {
	conversionPair,
	type IConversionPair,
	type IPairOptions
} from './helpers/conversion-managers';
import {
	adoptBoth,
	assetEraSplice,
	lockRun,
	type IAssetEraChild,
	type ILockRun
} from './helpers/conversion-lock';
import { settleLong } from './helpers/conversion-two-exits';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { nextIdOf, profileAdd } from './helpers/asset-payments-outbox';
import { channelViewOf } from './helpers/asset-payments-node';
import { CloseHostStub } from './helpers/asset-close-host';
import { SCRIPTS, closed, type IRun } from './helpers/asset-close-run';

type Scratch = ReturnType<typeof scratch>;
const ok = { ok: true, actions: [] };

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
/** A fulfil in the outbox: the view no longer counts its HTLC. */
const fulfilling = { htlcs: 0, outbox: 1, roundInProgress: false };

/** Each `fundingVerified` of side i's update transport, by channel. */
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
/** Each `wake` of side i's close transport, by channel. */
function wakes(m: ChannelManager): string[] {
	const t = (m as unknown as { assetClose: { wake(id: string): void } })
		.assetClose;
	const calls: string[] = [];
	const call = t.wake.bind(t);
	t.wake = (id: string): void => {
		calls.push(id);
		call(id);
	};
	return calls;
}
/** What either side sent since `from`, as "<side>:<name>". */
const sentSince = (p: IConversionPair, from: number): string[] =>
	p.link.sent.slice(from).map((x): string => x.from + ':' + x.name);

/**
 * The world: a converted era with the payments pair and an adopted in-era
 * asset splice child; with `close`, both sides' hosts close asset
 * channels (helpers/asset-close-run.ts's era world).
 */
async function eraWorld(
	s: Scratch,
	label: string,
	close = false
): Promise<{ r: ILockRun; child: IAssetEraChild; run: IRun }> {
	const hosts: [CloseHostStub, CloseHostStub] = [
		new CloseHostStub(0),
		new CloseHostStub(1)
	];
	const options: IPairOptions = close
		? {
				payments: true,
				closeHosts: hosts,
				built: (m, i): void => m.setMonitorDestinationScript(SCRIPTS[i])
		  }
		: { payments: true };
	const r = await lockRun(s, 'plain', options);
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
	const O = r.p.opener;
	return { r, child, run: { p: r.p, hosts, O, A: (1 - O) as 0 | 1 } };
}

/**
 * A chain check of side i that cannot prove the child: the coordinator's
 * lookup fails, and the funding report closes the gate. The returned call
 * is the next check, which proves it, and its report opens the gate again.
 */
async function dip(
	r: ILockRun,
	i: 0 | 1,
	child: IAssetEraChild
): Promise<() => Promise<void>> {
	const m = r.p.managers[i];
	const check = async (
		prove: (h: number) => Promise<IAssetSpliceAnchor>
	): Promise<string> => {
		const outcome = await m
			.observeAssetSpliceFunding(
				r.p.id,
				child.txid,
				child.height!,
				prove,
				(): boolean => true
			)
			.then(
				(): string => 'proved',
				(e: Error): string => e.message
			);
		m.observeFinalFunding(r.p.id, child.txid, child.height!, false);
		return outcome;
	};
	expect(
		await check(async (): Promise<IAssetSpliceAnchor> => {
			throw new Error('Asset splice header unavailable');
		})
	).to.equal('Asset splice header unavailable');
	expect(
		gateOf(r.p, i),
		'side ' + i + "'s gate closes at the failed check"
	).to.equal(false);
	return async (): Promise<void> => {
		expect(
			await check(
				async (h: number): Promise<IAssetSpliceAnchor> =>
					r.chain.prove(child.txid, h)
			)
		).to.equal('proved');
	};
}

/**
 * A splice of another channel with the same peer, in side i's coordinator
 * after the child's. Its lookup never answers. Returns whether it was asked.
 */
function stalledNeighbour(
	p: IConversionPair,
	i: 0 | 1,
	child: IAssetEraChild
): () => boolean {
	const { entries } = (
		p.managers[i] as unknown as {
			assetSpliceConfirmation: {
				entries: Map<string, { terms: { channelId: string } }>;
			};
		}
	).assetSpliceConfirmation;
	const entry = entries.get(p.id + '/' + child.txid)!;
	const channelId = '0e'.repeat(32);
	let asked = false;
	entries.set(channelId + '/' + child.txid, {
		...entry,
		terms: { ...entry.terms, channelId },
		lock: { suspend: (): void => undefined },
		sample: {
			height: child.height!,
			prove: (): Promise<never> => {
				asked = true;
				return new Promise<never>((): void => undefined);
			},
			current: (): boolean => true
		}
	} as never);
	return (): boolean => asked;
}

/** Side i admits an add of payment `n` at its next id. */
function addAt(p: IConversionPair, i: 0 | 1, n: number): bigint {
	const id = nextIdOf(p.stores[i], p.id);
	expect(
		profileAdd(p.managers[i], p.channelId, id, n, {
			cltvExpiry: tipOf(p, i) + 400
		}),
		'side ' + i + ' admits payment ' + n
	).to.deep.equal(ok);
	return id;
}

describe('An asset era child: what waited while its gate was closed goes when it opens (#2324)', function () {
	this.timeout(180000);
	const s = scratch('asset-era-gate-reopen-');
	afterEach((): void => s.release());

	for (const side of ['O', 'A'] as const)
		it(`R1 (${side}) (red at base). an add admitted while the gate is closed waits in the outbox, and is committed on both sides once the gate opens, with no block`, async (): Promise<void> => {
			await withPaymentsSwitch(async (): Promise<void> => {
				const { r, child, run } = await eraWorld(s, 'R1 ' + side);
				const { p } = r;
				const i = run[side],
					k = (1 - i) as 0 | 1;
				const before = tips(p);
				const asked = asks(p.managers[i]);
				const reopen = await dip(r, i, child);
				addAt(p, i, 1);
				await settleLong(p);
				expect(
					[viewOf(p, i), viewOf(p, k)],
					'the add waits in the outbox while the gate is closed'
				).to.deep.equal([waiting, quiet]);
				await reopen();
				expect(gateOf(p, i), 'the gate opens').to.equal(true);
				await settleLong(p);
				expect(
					[viewOf(p, i), viewOf(p, k)],
					'the add is committed on both sides'
				).to.deep.equal([committed, committed]);
				expect(asked, 'the reopening asks the transport once').to.deep.equal([
					p.id
				]);
				expect(tips(p), 'no block').to.deep.equal(before);
				expect(p.errors, 'no error').to.deep.equal([[], []]);
			});
		});

	it("R2 (red at base). the acceptor's gate closes after the opener's HTLC is committed: its fulfil waits in the outbox, and settles the HTLC once the gate opens, with no block", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, child, run } = await eraWorld(s, 'R2');
			const { p } = r;
			const { O, A } = run;
			const htlc = addAt(p, O, 2);
			await settleLong(p);
			expect(
				[viewOf(p, O), viewOf(p, A)],
				"the opener's HTLC is committed"
			).to.deep.equal([committed, committed]);
			const before = tips(p);
			const reopen = await dip(r, A, child);
			expect(
				p.managers[A].fulfillHtlc(p.channelId, htlc, preimageOf(2)),
				'the acceptor fulfils'
			).to.deep.equal(ok);
			await settleLong(p);
			expect(
				[viewOf(p, O), viewOf(p, A)],
				'the fulfil waits in the outbox while the gate is closed'
			).to.deep.equal([committed, fulfilling]);
			await reopen();
			await settleLong(p);
			expect(
				[viewOf(p, O), viewOf(p, A)],
				'the HTLC is settled on both sides'
			).to.deep.equal([quiet, quiet]);
			expect(tips(p), 'no block').to.deep.equal(before);
			expect(p.errors, 'no error').to.deep.equal([[], []]);
		});
	});

	it('R3 (red at base, and with the gate wake alone). a check the gate does not see: the add admitted during its lookup waits, a superseded check asks nothing, and the next check commits it once the child is available again, with no block', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, child, run } = await eraWorld(s, 'R3');
			const { p } = r;
			const i = run.O,
				k = (1 - i) as 0 | 1;
			const m = p.managers[i];
			const height = (): number | undefined =>
				(
					m as unknown as {
						assetUpdateHeight(id: string): number | undefined;
					}
				).assetUpdateHeight(p.id);
			const before = tips(p);
			const asked = asks(m);
			/** A check of the child, its lookup held until the call returned. */
			const check = (
				current: () => boolean
			): { release: () => void; done: Promise<void> } => {
				let release!: () => void;
				const held = new Promise<void>((resolve): void => {
					release = resolve;
				});
				const done = m.observeAssetSpliceFunding(
					p.id,
					child.txid,
					child.height!,
					async (h: number): Promise<IAssetSpliceAnchor> => {
						await held;
						return r.chain.prove(child.txid, h);
					},
					current
				);
				return { release, done };
			};
			// A check superseded during its lookup.
			let live = true;
			const first = check((): boolean => live);
			expect(
				{ gate: gateOf(p, i), height: height() },
				'in the lookup the gate stays open and the update height is gone'
			).to.deep.equal({ gate: true, height: undefined });
			addAt(p, i, 6);
			await settleLong(p);
			expect(
				[viewOf(p, i), viewOf(p, k)],
				'the add waits in the outbox during the lookup'
			).to.deep.equal([waiting, quiet]);
			live = false;
			first.release();
			await first.done;
			await settleLong(p);
			expect(
				{
					available: m.isAssetSpliceFundingAvailable(p.id, child.txid),
					asked: [...asked],
					views: [viewOf(p, i), viewOf(p, k)]
				},
				'a superseded check ends with the child unavailable and asks nothing'
			).to.deep.equal({
				available: false,
				asked: [],
				views: [waiting, quiet]
			});
			// The next check, and the watcher's report after it.
			const second = check((): boolean => true);
			second.release();
			await second.done;
			await settleLong(p);
			expect(gateOf(p, i), 'the gate stayed open').to.equal(true);
			expect(
				[viewOf(p, i), viewOf(p, k)],
				'the add is committed on both sides once the check ends'
			).to.deep.equal([committed, committed]);
			m.observeFinalFunding(p.id, child.txid, child.height!, false);
			await settleLong(p);
			expect(asked, 'the check end asks the transport once').to.deep.equal([
				p.id
			]);
			expect(tips(p), 'no block').to.deep.equal(before);
			expect(p.errors, 'no error').to.deep.equal([[], []]);
		});
	});

	for (const by of [
		'a chain check',
		"the peer's lock",
		'a reconnect',
		"a reconnect, another channel's lookup held"
	] as const)
		it(`R4 (${by}). a report inside the lookup leaves the gate open, and the add admitted then is committed on both sides at the lookup's end, with no block`, async (): Promise<void> => {
			await withPaymentsSwitch(async (): Promise<void> => {
				const { r, child, run } = await eraWorld(s, 'R4 ' + by);
				const { p } = r;
				const i = run.O,
					k = (1 - i) as 0 | 1;
				const m = p.managers[i];
				const before = tips(p);
				let held: Promise<void> = Promise.resolve();
				let lookups = 0;
				const check = (): Promise<void> =>
					m.observeAssetSpliceFunding(
						p.id,
						child.txid,
						child.height!,
						async (h: number): Promise<IAssetSpliceAnchor> => {
							lookups++;
							await held;
							return r.chain.prove(child.txid, h);
						},
						(): boolean => true
					);
				// The last chain check, whose lookup a re-proof asks again.
				await check();
				let release!: () => void;
				held = new Promise<void>((resolve): void => {
					release = resolve;
				});
				lookups = 0;
				const neighbour =
					by === "a reconnect, another channel's lookup held"
						? stalledNeighbour(p, i, child)
						: undefined;
				let done: Promise<unknown> = Promise.resolve();
				if (by === 'a chain check') done = check();
				else if (by === "the peer's lock")
					done = m.receiveAssetSpliceLocked(
						p.nodeIds[k],
						encodeSpliceLockedMessage({
							channelId: p.channelId,
							fundingTxid: Buffer.from(child.txid, 'hex').reverse()
						})
					);
				else {
					p.disconnect();
					p.link.hold({ from: k, name: 'SPLICE_LOCKED' });
					await p.reconnect();
				}
				await settleLong(p);
				expect(lookups, 'the lookup is held').to.equal(1);
				m.observeFinalFunding(p.id, child.txid, child.height!, false);
				addAt(p, i, 7);
				await settleLong(p);
				expect(
					{
						gate: gateOf(p, i),
						available: m.isAssetSpliceFundingAvailable(p.id, child.txid),
						views: [viewOf(p, i), viewOf(p, k)]
					},
					'the report leaves the gate open, and the add waits for the lookup'
				).to.deep.equal({
					gate: true,
					available: true,
					views: [waiting, quiet]
				});
				release();
				await done;
				await settleLong(p);
				if (neighbour)
					expect(neighbour(), "the other channel's lookup is held").to.equal(
						true
					);
				expect(
					[viewOf(p, i), viewOf(p, k)],
					"the add is committed on both sides at the lookup's end"
				).to.deep.equal([committed, committed]);
				expect(tips(p), 'no block').to.deep.equal(before);
				expect(p.errors, 'no error').to.deep.equal([[], []]);
			});
		});

	it("R5 (pin). an add admitted while the host verifies the block again waits, a refusal commits it on neither side, and the next check's verify commits it", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, child, run } = await eraWorld(s, 'R5');
			const { p } = r;
			const i = run.O,
				k = (1 - i) as 0 | 1;
			const m = p.managers[i];
			const host = p.dualFunding[i] as unknown as {
				verifySpliceFunding(): Promise<void>;
			};
			const verify = host.verifySpliceFunding;
			let refuse!: (error: Error) => void;
			let asked = 0;
			host.verifySpliceFunding = (): Promise<void> => {
				asked++;
				return new Promise<void>((_, reject): void => {
					refuse = reject;
				});
			};
			const check = (): Promise<string> =>
				m
					.observeAssetSpliceFunding(
						p.id,
						child.txid,
						child.height!,
						async (h: number): Promise<IAssetSpliceAnchor> =>
							r.chain.prove(child.txid, h),
						(): boolean => true
					)
					.then(
						(): string => 'proved',
						(e: Error): string => e.message
					);
			const refused = check();
			await settleLong(p);
			expect(asked, 'the verify is held').to.equal(1);
			addAt(p, i, 8);
			await settleLong(p);
			expect(
				{ gate: gateOf(p, i), views: [viewOf(p, i), viewOf(p, k)] },
				'the gate stays open, and the add waits for the verify'
			).to.deep.equal({ gate: true, views: [waiting, quiet] });
			refuse(new Error('Candidate funding has already been spent'));
			expect(await refused).to.equal(
				'Candidate funding has already been spent'
			);
			await settleLong(p);
			expect(
				[viewOf(p, i), viewOf(p, k)],
				'the refusal commits it on neither side'
			).to.deep.equal([waiting, quiet]);
			host.verifySpliceFunding = verify;
			expect(await check()).to.equal('proved');
			await settleLong(p);
			expect(
				[viewOf(p, i), viewOf(p, k)],
				'the next check commits it on both sides'
			).to.deep.equal([committed, committed]);
		});
	});

	it('C1 (red at base). with a close on record, the close waits for the HTLC whose fulfil waits behind the closed gate, and completes once the gate opens, with no block', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, child, run } = await eraWorld(s, 'C1', true);
			const { p } = r;
			const { O, A } = run;
			const htlc = addAt(p, O, 3);
			await settleLong(p);
			expect(
				p.managers[O].initiateShutdown(p.channelId, SCRIPTS[O]).ok,
				'the opener starts the close'
			).to.equal(true);
			await settleLong(p);
			for (const i of [O, A])
				expect(
					p.stores[i].loadFinalSimpleClose(p.id)?.peerShutdown,
					'side ' + i + ' holds both shutdowns'
				).to.be.a('string');
			const before = tips(p);
			const reopen = await dip(r, A, child);
			expect(
				p.managers[A].fulfillHtlc(p.channelId, htlc, preimageOf(3)),
				'the acceptor fulfils'
			).to.deep.equal(ok);
			await settleLong(p);
			expect(
				[viewOf(p, O), viewOf(p, A)],
				'the fulfil waits in the outbox while the gate is closed'
			).to.deep.equal([committed, fulfilling]);
			await reopen();
			for (let n = 0; n < 4; n++) await settleLong(p);
			expect(
				[viewOf(p, O), viewOf(p, A)],
				'the HTLC is settled on both sides'
			).to.deep.equal([quiet, quiet]);
			closed(run);
			expect(tips(p), 'no block').to.deep.equal(before);
		});
	});

	it("C2 (pin, green at base; control: C1). a close with no HTLC: the acceptor holds the opener's layout while its gate is closed, and the close completes once the gate opens, with no block", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, child, run } = await eraWorld(s, 'C2', true);
			const { p } = r;
			const { O, A } = run;
			const before = tips(p);
			const reopen = await dip(r, A, child);
			const since = p.link.sent.length;
			expect(
				p.managers[O].initiateShutdown(p.channelId, SCRIPTS[O]).ok,
				'the opener starts the close'
			).to.equal(true);
			await settleLong(p);
			expect(
				sentSince(p, since),
				"the acceptor holds the opener's layout while its gate is closed"
			).to.deep.equal([
				`${O}:SHUTDOWN`,
				`${A}:SHUTDOWN`,
				`${O}:asset_close:layout`
			]);
			await reopen();
			for (let n = 0; n < 4; n++) await settleLong(p);
			closed(run);
			expect(tips(p), 'no block').to.deep.equal(before);
		});
	});

	it('U1 (pin, green at base; control: R1). a gate write that changes nothing asks the transport nothing, wakes no close and sends nothing; a reopening while the peer is away asks nothing, and the resume sends what waited', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const { r, child, run } = await eraWorld(s, 'U1', true);
			const { p } = r;
			const i = run.O,
				k = (1 - i) as 0 | 1;
			const m = p.managers[i];
			const asked = asks(m),
				woken = wakes(m);
			const before = tips(p);
			let since = p.link.sent.length;
			// The gate kept open.
			m.handleFundingConfirmed(p.channelId, child.txid as never);
			await settleLong(p);
			expect(gateOf(p, i), 'the gate stays open').to.equal(true);
			expect(
				{ asked, woken, sent: sentSince(p, since) },
				'a write that keeps the gate open'
			).to.deep.equal({ asked: [], woken: [], sent: [] });
			const reopen = await dip(r, i, child);
			addAt(p, i, 4);
			await settleLong(p);
			asked.splice(0);
			woken.splice(0);
			since = p.link.sent.length;
			// The gate kept closed.
			m.handleFundingConfirmed(p.channelId, child.txid as never);
			await settleLong(p);
			expect(gateOf(p, i), 'the gate stays closed').to.equal(false);
			expect(
				{ asked, woken, sent: sentSince(p, since) },
				'a write that keeps the gate closed'
			).to.deep.equal({ asked: [], woken: [], sent: [] });
			// The peer goes away, and the gate opens.
			p.disconnect();
			await reopen();
			await settleLong(p);
			expect(gateOf(p, i), 'the gate opens').to.equal(true);
			expect(
				asked,
				'a reopening with the peer away asks nothing'
			).to.deep.equal([]);
			expect([viewOf(p, i), viewOf(p, k)], 'the add still waits').to.deep.equal(
				[waiting, quiet]
			);
			await p.reconnect();
			await settleLong(p);
			expect(
				[viewOf(p, i), viewOf(p, k)],
				"the reconnect's resume commits it"
			).to.deep.equal([committed, committed]);
			expect(tips(p), 'no block').to.deep.equal(before);
			expect(p.errors, 'no error').to.deep.equal([[], []]);
		});
	});

	it("F1 (pin, green at base; control: R1). an asset opening on its own funding is as before: its gate's reopening sends channel_ready again and resumes the transport, which commits the add that waited, and the new wake asks nothing", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const p = await conversionPair(s, 'asset', {
				generations: [6, 6],
				payments: true,
				rounds: 1
			});
			declare(p);
			const i = p.opener,
				k = (1 - i) as 0 | 1;
			const m = p.managers[i];
			expect(gateOf(p, i), "the opening's gate is open").to.equal(true);
			const before = tips(p);
			const asked = asks(m);
			m.forgetFinalFundingConfirmation(p.channelId, p.fundingTxid);
			expect(gateOf(p, i), "the opening's gate closes").to.equal(false);
			addAt(p, i, 5);
			await settleLong(p);
			expect(
				[viewOf(p, i), viewOf(p, k)],
				'the add waits while the gate is closed'
			).to.deep.equal([waiting, quiet]);
			const since = p.link.sent.length;
			m.handleFundingConfirmed(p.channelId, p.fundingTxid);
			await settleLong(p);
			expect(gateOf(p, i), "the opening's gate opens").to.equal(true);
			expect(
				sentSince(p, since)[0],
				'the reopening sends channel_ready again, as before'
			).to.equal(`${i}:CHANNEL_READY`);
			expect(
				[viewOf(p, i), viewOf(p, k)],
				"the transport's resume commits the add"
			).to.deep.equal([committed, committed]);
			expect(asked, 'the new wake asks the transport nothing').to.deep.equal(
				[]
			);
			expect(tips(p), 'no block').to.deep.equal(before);
		});
	});
});
