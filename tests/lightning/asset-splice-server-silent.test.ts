/**
 * An asset splice while a chain server has no answer about its inputs. Both
 * wallets have signed the asset's part by then, so neither side can give the
 * splice up: the server is asked again at each block and at each connection.
 *
 * The side that did not start the splice signs for release first.
 */
import { expect } from 'chai';
import { ChannelState } from '../../src/lightning/channel/types';
import { MessageType } from '../../src/lightning/message/types';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { sentOf } from './helpers/close-messages';
import {
	addAssetHtlc,
	adoptBoth,
	assembledChildOf,
	assetEraSplice,
	confirmFunding,
	expectPayment,
	lockRun,
	payAndSettle,
	type ILockRun
} from './helpers/conversion-lock';
import {
	conversionInit,
	type IConversionPair
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { records } from './helpers/final-network';
import {
	installRecordSplice,
	RECORD_SPLICE,
	spliceCoin,
	spliceCoinOutpoint,
	updateMembers
} from './helpers/record-splice-host';
import {
	LOOK_SECONDS,
	LookClock,
	mine,
	PASSES,
	serverOf,
	silent,
	waitOf,
	WholeServer,
	type IServer,
	type Verdict
} from './helpers/silent-server';

/** What starts the splice is side 0, which signs for release second. */
const SECOND = 0;
const FIRST = 1;
const SIDES = [
	['second', SECOND],
	['first', FIRST]
] as const;
const HOUR = 3600;

describe('An asset splice while a chain server has no answer', function () {
	this.timeout(180_000);
	let s: Scratch;
	let clock: LookClock;
	let whole: WholeServer | undefined;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('asset-splice-server-silent-');
		clock = new LookClock();
	});
	afterEach((): void => {
		whole?.stop();
		whole = undefined;
		s.release();
		clock.stop();
	});

	interface IWorld {
		r: ILockRun;
		p: IConversionPair;
		servers: [IServer, IServer];
	}
	async function world(payment = false): Promise<IWorld> {
		const r = await lockRun(s, 'plain');
		await adoptBoth(r);
		const { p } = r;
		if (payment) await addAssetHtlc(r, 0, 'under way');
		installRecordSplice(p, 'silent');
		// Of the switch before it.
		for (const list of [...p.broadcasts, ...p.errors, ...p.recycled])
			list.length = 0;
		return { r, p, servers: [serverOf(p, 0), serverOf(p, 1)] };
	}
	const COIN = spliceCoinOutpoint('silent');
	const start = async ({ p }: IWorld): Promise<void> => {
		void p.managers[SECOND].startAssetSplice(p.channelId, {
			fundingFeeratePerkw: RECORD_SPLICE.feerate,
			minimumDepth: 3
		});
		await settleLong(p);
	};
	const reconnect = async ({ p }: IWorld): Promise<void> => {
		if (p.link.connected) p.disconnect();
		await p.reconnect();
		await settleLong(p);
	};
	const rowOf = (
		p: IConversionPair,
		i: 0 | 1
	): ReturnType<(typeof p.managers)[0]['finalOpeningInfo']>[0] =>
		p.managers[i].finalOpeningInfo(p.channelId)[0];
	const signed = (p: IConversionPair, i: 0 | 1): boolean =>
		p.stores[i]
			.readAssetSpliceJournal<{ kind: string }>(p.id)
			.records.some((x) => x.kind === 'funding-released');

	function expectWaits({ r, p }: IWorld, late: 0 | 1, label = ''): void {
		expect(sentOf(p, 0, 'TX_ABORT'), label).to.deep.equal([]);
		expect(signed(p, late), label + ' the late side').to.equal(false);
		for (const i of [0, 1] as const) {
			expect(assembledChildOf(r, i), label).to.equal(undefined);
			expect(p.broadcasts[i], label + ' on the chain').to.have.length(0);
			expect(rowOf(p, i).htlcUsable, label + ' takes payments').to.equal(false);
		}
	}
	/** Both have signed one splice, nobody closed, and nobody waits. */
	function expectDone({ r, p }: IWorld, label = 'done'): string {
		const [a, b] = ([0, 1] as const).map(
			(i) => assembledChildOf(r, i)?.getId()
		);
		expect(a, label).to.be.a('string');
		expect(b, label).to.equal(a);
		for (const i of [0, 1] as const) {
			expect(rowOf(p, i).state, label).to.equal(ChannelState.SPLICING);
			expect(rowOf(p, i).pendingSpliceTxid, label).to.equal(a);
			expect(waitOf(p, i), label + ': nobody waits').to.equal(undefined);
		}
		return a!;
	}

	for (const [name, late] of SIDES)
		it(`for the side that signs ${name}: is asked at each block, and goes on at the first with an answer`, async () => {
			const w = await world();
			const { p } = w;
			const server = w.servers[late];
			server.says = silent;
			await start(w);
			await clock.pass(p, LOOK_SECONDS);
			expectWaits(w, late);
			expect(server.asked).to.have.length(PASSES);
			const told = p.errors[late].length;
			for (let block = 1; block <= 6; block++) {
				mine(p, 2);
				await clock.pass(p, 600);
				expect(server.asked).to.have.length(PASSES * (block + 1));
			}
			expectWaits(w, late, 'an hour later');
			expect(p.errors[late], 'told once').to.have.length(told);
			server.says = (): Verdict => 'unspent';
			mine(p);
			await settleLong(p);
			expectDone(w);
		});

	for (const [name, late] of SIDES)
		it(`for the side that signs ${name}, over a start of either side: goes on`, async () => {
			const w = await world();
			const { r, p } = w;
			const { asked } = w.servers[late];
			w.servers[late].says = silent;
			await start(w);
			await clock.pass(p, HOUR);
			for (const i of [0, 1] as const) {
				p.crash(i, { reopen: true });
				installRecordSplice(p, 'silent');
				// Its chain watch finds the tip, and the funding of the switch.
				p.managers[i].handleNewBlock(r.chain.tipHeight);
				await reconnect(w);
				confirmFunding(p, r.cand, r.height);
				await clock.pass(p, LOOK_SECONDS);
				expectWaits(w, late, 'after a start of side ' + i);
				expect(asked, 'one look each').to.have.length(PASSES * (i + 2));
			}
			w.servers[late].says = (): Verdict => 'unspent';
			mine(p);
			await settleLong(p);
			expectDone(w);
		});

	describe('and a payment is under way', () => {
		for (const [name, late] of SIDES)
			it(`for more than a minute, for the side that signs ${name}: the splice goes on once there is an answer`, async () => {
				const w = await world(true);
				const { p } = w;
				w.servers[late].says = silent;
				await start(w);
				await clock.pass(p, 70);
				expectWaits(w, late, 'after 70 s');
				for (let n = 0; n < 2; n++) {
					await reconnect(w);
					await clock.pass(p, LOOK_SECONDS);
				}
				expectWaits(w, late, 'two connections later');
				expect(
					p.recycled.flat(),
					'one from each side, as before'
				).to.have.length(2);
				w.servers[late].says = (): Verdict => 'unspent';
				mine(p);
				await settleLong(p);
				expectDone(w);
				for (const i of [0, 1] as const)
					expect(rowOf(p, i).htlcCount, `side ${i}`).to.equal(1);
				expect(p.recycled.flat()).to.have.length(2);
			});

		it('and its deadline comes: nothing is signed any more, and the channel closes by force, as before', async () => {
			const w = await world(true);
			const { p } = w;
			w.servers[SECOND].says = silent;
			await start(w);
			await clock.pass(p, 70);
			// Each side ends the connection once.
			for (let n = 0; n < 2; n++) {
				await reconnect(w);
				await clock.pass(p, LOOK_SECONDS);
			}
			expectWaits(w, SECOND);
			const before = p.managers.map((_, i) => rowOf(p, i as 0 | 1).state);
			expect(before).to.not.include(ChannelState.FORCE_CLOSED);
			w.servers[SECOND].says = (): Verdict => 'unspent';
			const { expiry } = p.stores[0]
				.readAssetSpliceJournal<{
					kind: string;
					htlcDeadline?: { expiry: number };
				}>(p.id)
				.records.filter((x) => x.kind === 'peer-splice')
				.at(-1)!.htlcDeadline!;
			const splices = p.managers.map(
				(m) =>
					(
						m as unknown as {
							assetSplice: {
								watchdog: { close(id: string): void };
								checkHtlcDeadlines(height: number, margin: number): void;
							};
						}
					).assetSplice
			);
			// The close cannot be taken at once, as while the chain's view is not
			// certain, and the server has an answer again.
			const { watchdog } = splices[SECOND];
			const { close } = watchdog;
			const asked: string[] = [];
			watchdog.close = (id): void => void asked.push(id);
			p.managers[SECOND].handleNewBlock(expiry - 18);
			await settleLong(p);
			expect(asked).to.include(p.id);
			expect(signed(p, SECOND)).to.equal(false);
			watchdog.close = close;
			p.managers[FIRST].handleNewBlock(expiry - 18);
			for (const splice of splices) splice.checkHtlcDeadlines(expiry - 18, 0);
			await settleLong(p);
			for (const i of [0, 1] as const) {
				expect(rowOf(p, i).state).to.equal(ChannelState.FORCE_CLOSED);
				expect(waitOf(p, i)).to.equal(undefined);
			}
		});
	});

	const coinSpent = (asked: string): Verdict =>
		asked === COIN ? 'spent-or-missing' : 'unspent';

	it('and an answer comes that a coin is spent: both sign all the same with a wallet host that does, and the channel goes on', async () => {
		const w = await world();
		const { r, p } = w;
		for (const server of w.servers) server.says = coinSpent;
		// This host takes no list of the inputs that are spent.
		await start(w);
		const splice = expectDone(w);
		expect(sentOf(p, 0, 'TX_ABORT')).to.deep.equal([]);
		updateMembers(p, 2);
		expect(
			await payAndSettle(r, r.G, 'with a splice that cannot confirm')
		).to.deep.equal({ fulfil: undefined });
		mine(p, 20);
		await clock.pass(p, HOUR);
		expect(expectDone(w, '20 blocks later')).to.equal(splice);
	});

	it('and the wallet host signs for no coin that is spent: the splice waits for the wallet, until a close by force', async () => {
		const w = await world();
		const { p } = w;
		for (const server of w.servers) server.says = coinSpent;
		for (const host of p.dualFunding)
			Object.assign(host, {
				signSpliceFunding: async (): Promise<Buffer[][]> => {
					throw new Error('A coin of the splice is spent');
				}
			});
		await start(w);
		mine(p, 3);
		await clock.pass(p, HOUR);
		await reconnect(w);
		await clock.pass(p, LOOK_SECONDS);
		expectWaits(w, FIRST);
		expect(signed(p, SECOND)).to.equal(false);
		expect(waitOf(p, FIRST)?.waitsFor).to.equal('wallet');
		expect(
			p.managers[FIRST].forceClose(
				p.channelId,
				Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 7)])
			)
		).to.include({ ok: true });
		await settleLong(p);
		expect(rowOf(p, FIRST).state).to.equal(ChannelState.FORCE_CLOSED);
		expect(waitOf(p, FIRST)).to.equal(undefined);
	});

	it("and the wallet host signs for it only later: until then the splice's coins stay set aside, however deep the other spend is", async () => {
		const w = await world();
		const { p } = w;
		for (const server of w.servers) server.says = coinSpent;
		const host = p.dualFunding[SECOND];
		const { signSpliceFunding } = host;
		Object.assign(host, {
			signSpliceFunding: async (): Promise<Buffer[][]> => {
				throw new Error('A coin of the splice is spent');
			}
		});
		await start(w);
		expectWaits(w, SECOND);
		expect(waitOf(p, SECOND)?.waitsFor).to.equal('wallet');

		const [manager, store] = [p.managers[SECOND], p.stores[SECOND]];
		const { evidence } = store
			.readAssetSpliceJournal<{
				kind: string;
				evidence?: { candidate: { fundingTxid: string } };
			}>(p.id)
			.records.filter((x) => x.kind === 'exit-proofs')
			.at(-1)!;
		const { fundingTxid } = evidence!.candidate;
		const held = (): string[] => [...store.loadFinalSpliceWalletOutpoints()];
		records().turnOnMainnetRules(store);
		/** The chain watch finds the other spend 6 blocks deep, where it is asked to look. */
		const looks = (): boolean => {
			const asked = manager.finalFundingInputs(p.id, fundingTxid);
			if (asked) manager.noteFundingLost(p.id, fundingTxid, true);
			return !!asked;
		};
		expect(looks()).to.equal(false);
		expect(held()).to.include(COIN);

		Object.assign(host, { signSpliceFunding });
		mine(p);
		await settleLong(p);
		expect(expectDone(w)).to.equal(fundingTxid);
		expect(looks()).to.equal(true);
		expect(held()).to.not.include(COIN);
	});

	it('and an answer comes that the funding of the channel is spent: nothing is signed or given up, and the next answer decides', async () => {
		const w = await world();
		const { p } = w;
		w.servers[SECOND].says = (asked): Verdict =>
			asked === COIN ? 'unspent' : 'spent-or-missing';
		await start(w);
		await clock.pass(p, LOOK_SECONDS);
		expectWaits(w, SECOND);
		w.servers[SECOND].says = (): Verdict => 'unspent';
		mine(p);
		await settleLong(p);
		expectDone(w);
	});

	it('and none for the chain watcher either, for an hour: goes on once it has one, and the wallet host has checked the funding again', async () => {
		const w = await world();
		const { r, p } = w;
		// What the channel is funded with is a splice of its own.
		const parent = await assetEraSplice(r, 'earlier');
		installRecordSplice(p, 'silent');
		whole = new WholeServer(p, SECOND, r.chain);
		whole.has(parent.tx, parent.index, parent.height!);
		whole.has(spliceCoin('silent'), 0, parent.height!);
		await whole.watch(parent.tx, parent.index, r.chain.tipHeight, true);
		whole.silent = true;
		await start(w);
		await clock.pass(p, LOOK_SECONDS);
		const said = waitOf(p, SECOND);
		expect(said?.waitsFor).to.equal('server');
		await clock.pass(p, HOUR);
		// As on every channel whose server has no answer.
		expect(rowOf(p, SECOND).state).to.equal(
			ChannelState.AWAITING_FUNDING_CONFIRMED
		);
		expect(waitOf(p, SECOND)).to.deep.equal(said);
		expect(assembledChildOf(r, SECOND)?.getId()).to.equal(parent.txid);
		const host = p.dualFunding[SECOND] as unknown as {
			verifySpliceFunding(ctx: unknown): Promise<void>;
		};
		const verify = host.verifySpliceFunding.bind(host);
		host.verifySpliceFunding = async (ctx): Promise<void> => {
			await new Promise((resolve) => {
				setTimeout(resolve, 190_000);
			});
			return verify(ctx);
		};
		whole.silent = false;
		whole.newBlock(r.chain.tipHeight, true);
		await clock.pass(p, 60);
		expect(waitOf(p, SECOND), 'the host still checks').to.deep.equal(said);
		await clock.pass(p, 300);
		expect(expectDone(w)).to.not.equal(parent.txid);
	});

	it('says in the row who waits for what and since when, until the splice goes on', async () => {
		const w = await world();
		const { p } = w;
		w.servers[SECOND].says = silent;
		await start(w);
		const begun = Date.now();
		expect(waitOf(p, SECOND), 'the first look runs').to.equal(undefined);
		await clock.pass(p, LOOK_SECONDS);
		const said = [FIRST, SECOND].map((i) => waitOf(p, i as 0 | 1));
		expect(said).to.deep.equal([
			{ waitsFor: 'peer', since: begun },
			{ waitsFor: 'server', since: begun + LOOK_SECONDS * 1000 }
		]);
		mine(p);
		await clock.pass(p, HOUR);
		await reconnect(w);
		await clock.pass(p, LOOK_SECONDS);
		expect([FIRST, SECOND].map((i) => waitOf(p, i as 0 | 1))).to.deep.equal(
			said
		);
		w.servers[SECOND].says = (): Verdict => 'unspent';
		mine(p);
		await settleLong(p);
		expectDone(w);
	});

	it('and the peer repeats itself: that starts no look', async () => {
		const w = await world();
		const { p } = w;
		w.servers[SECOND].says = silent;
		await start(w);
		await clock.pass(p, LOOK_SECONDS);
		const { asked } = w.servers[SECOND];
		const before = asked.length;
		const last = p.link.sent
			.filter((m) => m.from === FIRST && m.type === MessageType.TX_SIGNATURES)
			.at(-1)!;
		for (let n = 0; n < 5; n++) p.link.inject(FIRST, last.type, last.payload);
		await clock.pass(p, 10 * LOOK_SECONDS);
		expect(asked).to.have.length(before);
		expectWaits(w, SECOND);
	});

	it('does not keep a splice from going on whose peer pays right after it', async () => {
		const w = await world();
		const { r, p } = w;
		await start(w);
		expectDone(w);
		updateMembers(p, 2);
		await expectPayment(r, r.G, 'after the splice');
	});
});
