/**
 * Under mainnet's rules, the watch over a channel's funding does without the
 * list of its unspent outputs: it goes by the history then. Where neither
 * answers, the exit goes on at each block and is followed by its own outputs,
 * and a payment's deadline is still acted on.
 */
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	exitWorld,
	idle,
	sent,
	sentAt,
	told,
	type ExitWorld,
	type IExitWorldOptions
} from './helpers/final-exit-world';

const OURS = 'our commitment';
const LIST = ['listUnspent'] as const;
const HISTORY = ['getScriptHashHistory'] as const;
const OFFERED = { sat: 15_000, expiry: 220 };
const RECEIVED = { received: true, sat: 20_000, expiry: 260 };
const FLOOR = 'min relay fee not met, 393 < 3930';
/** What the watch says at each block that has no answer for the funding. */
const UNREAD = 'CHAIN_WATCHER_ERROR: no answer for this script';

describe("Mainnet's rules: a channel whose funding the server does not answer for", function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-exit-unread-');
	});
	afterEach((): void => s.release());

	/** A started world whose funding read once, and then has no answer. */
	const unread = async (
		reads: readonly string[] | undefined,
		options: Partial<IExitWorldOptions> = {}
	): Promise<ExitWorld> => {
		const w = exitWorld(s, {
			rules: true,
			payments: [OFFERED, RECEIVED],
			...options
		});
		await w.start();
		await w.minute();
		w.leaveUnread(w.funding, w.fundingIndex, reads);
		w.take();
		return w;
	};
	const close = async (w: ExitWorld): Promise<void> => {
		expect(w.forceClose()).to.deep.equal({ ok: true });
		await idle();
	};
	/** What was sent since the last call, without the child that pays for the commitment. */
	const sends = (w: ExitWorld): string[] =>
		w.sends().filter((name): boolean => name !== `child of ${OURS}`);
	const claimsOn = (name: string, ...outputs: number[]): string[] =>
		outputs.map((n): string => `spend of output ${n} of ${name}`);

	it("claims from the peer's commitments when only the history answers", async () => {
		for (const [which, name, outputs] of [
			['peers', "the peer's commitment", [3, 5]],
			['peersOld', "the peer's old commitment", [2, 3]]
		] as const) {
			const w = await unread(LIST);
			await w.mine(w[which]);
			await w.block();
			expect(new Set(w.sends()), name).to.include.all.keys(
				...claimsOn(name, ...outputs)
			);
			if (which === 'peers') {
				await w.block(OFFERED.expiry - w.chain.height);
				expect(w.sends(), 'expired').to.include(claimsOn(name, 2)[0]);
			}
			w.stop();
		}
	});

	it('follows its exit through the history alone', async () => {
		const w = await unread(LIST);
		w.refuse = (tx): string | undefined =>
			tx.getId() === w.ours.getId() ? FLOOR : undefined;
		await close(w);
		await w.block(3);
		const events = w.take();
		expect(sentAt(events, OURS)).to.deep.equal([200, 201, 202, 203]);
		expect(told(events).filter((l) => !l.includes(UNREAD))).to.deep.equal([
			`200 BROADCAST_FAILED: ${FLOOR}`
		]);
		w.refuse = undefined;
		await w.block(2);
		expect(sends(w), 'the server has it').to.deep.equal([OURS]);
		await w.mine();
		await w.block(2);
		const settled = sent(w.take());
		expect(settled, 'in a block').to.not.include(OURS);
		expect(settled).to.include.members(claimsOn(OURS, 3));
	});

	it('goes on after the history lost the close that it had shown', async () => {
		const w = await unread(LIST);
		w.refuse = (tx): string | undefined =>
			tx.getId() === w.ours.getId() ? FLOOR : undefined;
		await close(w);
		await w.mine(w.peers);
		await w.block();
		w.take();
		w.forget(w.peers.getId());
		await w.block(101);
		expect(sentAt(w.take(), OURS)).to.deep.equal(
			Array.from({ length: 101 }, (_, i): number => 203 + i)
		);
	});

	for (const [title, reads] of [
		['neither answers', undefined],
		['only the list answers', HISTORY]
	] as const)
		it(`follows its exit by its own outputs when ${title}`, async () => {
			const w = await unread(reads);
			// The next output is asked for where one has no answer either.
			w.leaveUnread(w.ours, 0, HISTORY);
			w.refuse = (tx): string | undefined =>
				tx.getId() === w.ours.getId() ? FLOOR : undefined;
			await close(w);
			await w.block(15);
			expect(sentAt(w.take(), OURS)).to.deep.equal(
				Array.from({ length: 16 }, (_, i): number => 200 + i)
			);
			w.refuse = undefined;
			await w.block();
			expect(sends(w)).to.deep.equal([OURS]);
			w.forgetAll();
			await w.block();
			expect(sends(w), 'forgotten').to.deep.equal([OURS]);
			await w.mine();
			await w.block(2);
			const settled = sent(w.take());
			expect(settled, 'in a block').to.not.include(OURS);
			expect(settled).to.include.members(claimsOn(OURS, 2, 3));
		});

	it('follows a close that both sides signed by its own outputs', async () => {
		const w = exitWorld(s, { rules: true });
		const closes = w.closeTogether([2500, 1000]);
		w.leaveUnread(w.funding, w.fundingIndex);
		w.refuse = (tx): string | undefined =>
			closes.some((c) => c.getId() === tx.getId()) ? FLOOR : undefined;
		await w.start();
		w.take();
		await w.block(3);
		expect(w.sends()).to.deep.equal(['our close', 'our close', 'our close']);
		w.refuse = undefined;
		await w.block();
		await w.mine();
		w.take();
		await w.block(3);
		expect(w.sends(), 'in a block').to.deep.equal([]);
	});

	it('still acts on a deadline, also when no read answered since the start', async () => {
		for (const [title, before] of [
			['read once', true],
			['never read', false]
		] as const) {
			const w = exitWorld(s, { rules: true, payments: [OFFERED] });
			if (!before) w.leaveUnread(w.funding, w.fundingIndex);
			await w.start();
			if (before) w.leaveUnread(w.funding, w.fundingIndex);
			await w.block(26);
			expect(sentAt(w.take(), OURS), title).to.deep.equal([226]);
			w.stop();
		}
	});

	it('gives the peer its minute after a start too', async () => {
		const w = exitWorld(s, {
			rules: true,
			payments: [{ ...RECEIVED, expiry: 200 }]
		});
		w.leaveUnread(w.funding, w.fundingIndex);
		await w.start();
		expect(sentAt(w.take(), OURS)).to.deep.equal([]);
		await w.minute();
		expect(sentAt(w.take(), OURS)).to.deep.equal([200]);
		w.answerAll();
		await w.minute();
		expect(sentAt(w.take(), OURS), 'answered').to.deep.equal([]);
	});

	it('waits for a read where it cannot tell which funding is unspent', async () => {
		const w = exitWorld(s, { rules: true, payments: [OFFERED] });
		const child = await w.splice();
		w.leaveUnread(w.funding, w.fundingIndex);
		w.leaveUnread(child, 0);
		await w.start();
		await w.minute();
		await w.block(28);
		expect(w.sends()).to.deep.equal([]);
		w.answerAll();
		await w.block();
		expect(sentAt(w.take(), OURS)).to.deep.equal([229]);
	});

	it('goes on by itself when the server answers again', async () => {
		const w = await unread(undefined);
		await w.block(2);
		const quiet = w.take();
		expect(sent(quiet), 'nothing asked for').to.deep.equal([]);
		expect(told(quiet), 'once a block').to.deep.equal([
			`201 ${UNREAD}`,
			`202 ${UNREAD}`
		]);
		await close(w);
		w.forgetAll();
		w.refuse = (tx): string | undefined =>
			tx.getId() === w.ours.getId()
				? 'bad-txns-inputs-missingorspent'
				: undefined;
		await w.mine(w.peers);
		await w.block();
		expect(new Set(sends(w)), 'unseen').to.deep.equal(new Set([OURS]));
		w.answerAll();
		await w.block();
		const seen = w.sends();
		expect(seen).to.not.include(OURS);
		expect(seen).to.include.members(claimsOn("the peer's commitment", 3, 5));
	});

	it('tells an outage once a block, as a wallet without the rules does', async () => {
		for (const rules of [false, true]) {
			const w = exitWorld(s, { rules, payments: [OFFERED] });
			await w.start();
			await w.minute();
			w.take();
			w.outage = true;
			await w.block(2);
			expect(told(w.take()), `rules: ${rules}`).to.deep.equal([
				'201 CHAIN_WATCHER_ERROR: no connection',
				'202 CHAIN_WATCHER_ERROR: no connection'
			]);
			w.stop();
		}
	});

	it('takes note once when the server says that the funding is spent', async () => {
		for (const why of [
			'bad-txns-inputs-missingorspent',
			'txn-mempool-conflict',
			'insufficient fee, rejecting replacement a1b2; new feerate 0.00001 <= old'
		]) {
			const w = await unread(undefined);
			w.refuse = (tx): string | undefined =>
				tx.getId() === w.ours.getId() ? why : undefined;
			await close(w);
			await w.block(4);
			const events = w.take();
			expect(sentAt(events, OURS)).to.deep.equal([200, 201, 202, 203, 204]);
			expect(new Set(sent(events)), 'no claim').to.deep.equal(new Set([OURS]));
			expect(
				w.logs.filter(({ action }) => action === 'final_exit_refused_as_spent')
			).to.deep.equal([
				{
					action: 'final_exit_refused_as_spent',
					data: { channelId: w.id, txid: w.ours.getId(), reason: why }
				}
			]);
			w.stop();
		}
	});
});
