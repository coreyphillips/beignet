/**
 * Under mainnet's rules, what a final channel ends or moves with goes to the
 * server again at each block, from the wallet's own record, until a block
 * settles it: a server that refused it, or took it and forgot it, or was
 * changed for another, gets it again.
 */
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	exitWorld,
	sent,
	sentAt,
	told,
	type ExitWorld,
	type IExitWorldOptions
} from './helpers/final-exit-world';

const OURS = 'our commitment';
/** Its deadline has passed when the world begins. */
const OVERDUE = { sat: 15_000, expiry: 180 };
const FLOOR = 'min relay fee not met, 393 < 3930';
const range = (from: number, to: number): number[] =>
	Array.from({ length: to - from + 1 }, (_, i): number => from + i);

describe("Mainnet's rules: what ends or moves a final channel goes again at each block", function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-exit-resend-');
	});
	afterEach((): void => s.release());

	const world = (options: Partial<IExitWorldOptions> = {}): ExitWorld =>
		exitWorld(s, { rules: true, ...options });
	/** The server refuses `name`, with `why` for each block's height. */
	const refusing =
		(w: ExitWorld, why: (height: number) => string, ...names: string[]) =>
		(): void => {
			const refused = w.known
				.filter(([name]) => names.includes(name))
				.map(([, tx]) => tx.getId());
			w.refuse = (tx): string | undefined =>
				refused.includes(tx.getId()) ? why(w.chain.height) : undefined;
		};

	it('goes at every block that refuses it, and stops in a block', async () => {
		const w = world({ payments: [OVERDUE] });
		await w.start();
		w.take();
		refusing(w, () => FLOOR, OURS)();
		await w.block(20);
		const refused = w.take();
		expect(sentAt(refused, OURS)).to.deep.equal(range(201, 220));
		expect(told(refused), 'told once').to.deep.equal([
			`201 BROADCAST_FAILED: ${FLOOR}`
		]);
		w.refuse = undefined;
		await w.block();
		expect(w.sends()).to.deep.equal([OURS]);
		await w.block(2);
		expect(w.sends(), 'while the server has it').to.deep.equal([]);
		await w.mine();
		await w.block(3);
		expect(sent(w.take()), 'in a block').to.not.include(OURS);
	});

	it('goes again when the server forgot it, also from a new connection at the same height', async () => {
		const w = world({ payments: [OVERDUE] });
		await w.start();
		await w.block();
		expect(sentAt(w.take(), OURS)).to.deep.equal([201]);
		w.forget(w.ours.getId());
		await w.block();
		expect(sentAt(w.take(), OURS)).to.deep.equal([202]);
		w.forget(w.ours.getId());
		await w.reconnect();
		w.forget(w.ours.getId());
		await w.minute();
		expect(sentAt(w.take(), OURS), 'once for a header').to.deep.equal([202]);
		await w.reconnect();
		await w.reconnect();
		expect(sentAt(w.take(), OURS), 'once while it has it').to.deep.equal([202]);
	});

	it('is told once for each reason, whatever numbers the reason holds', async () => {
		const w = world({ payments: [OVERDUE] });
		await w.start();
		w.take();
		refusing(w, (h) => `min relay fee not met, 393 < ${h * 10}`, OURS)();
		await w.block(3);
		refusing(w, () => 'the mempool is full', OURS)();
		await w.block(2);
		refusing(w, (h) => `min relay fee not met, 393 < ${h * 20}`, OURS)();
		await w.block(2);
		expect(told(w.take())).to.deep.equal([
			'201 BROADCAST_FAILED: min relay fee not met, 393 < 2010',
			'204 BROADCAST_FAILED: the mempool is full'
		]);
	});

	it('asks the server for nothing more than a wallet without the rules', async () => {
		for (const payments of [[], [OVERDUE]]) {
			const reads: Record<string, number>[][] = [];
			for (const rules of [false, true]) {
				const w = world({ rules, payments });
				await w.start();
				await w.minute();
				await w.block();
				expect(sent(w.take()).includes(OURS)).to.equal(payments.length > 0);
				const each: Record<string, number>[] = [];
				for (let i = 0; i < 2; i++) {
					w.asked();
					await w.block();
					each.push(w.asked());
				}
				reads.push(each);
				w.stop();
			}
			expect(reads[1], payments.length + ' open').to.deep.equal(reads[0]);
		}
	});

	it("stops at the peer's commitment in a block, and goes on when a reorganisation takes it back", async () => {
		const w = world({ payments: [OVERDUE] });
		await w.start();
		refusing(w, () => FLOOR, OURS)();
		await w.block(2);
		w.take();
		await w.mine(w.peers);
		await w.block(3);
		expect(sent(w.take())).to.not.include(OURS);
		w.forget(w.peers.getId());
		refusing(w, () => 'the mempool is full', OURS)();
		await w.block(2);
		const events = w.take();
		expect(sentAt(events, OURS)).to.deep.equal([207, 208]);
		expect(told(events), 'told again').to.deep.equal([
			'207 BROADCAST_FAILED: the mempool is full'
		]);
	});

	it('ends for good 100 blocks after the close, also when no read answers then', async () => {
		const w = world({ payments: [OVERDUE] });
		await w.start();
		await w.block();
		await w.mine();
		await w.block(98);
		w.leaveUnread(w.funding, w.fundingIndex);
		for (const n of w.ours.outs.keys()) w.leaveUnread(w.ours, n);
		refusing(w, () => 'bad-txns-inputs-missingorspent', OURS)();
		w.take();
		await w.block(3);
		const events = w.take();
		expect(sentAt(events, OURS)).to.deep.equal([301]);
		// The close is known, so its refusal says nothing new.
		expect(told(events).join()).to.not.include('BROADCAST_FAILED');
		expect(w.logs.map(({ action }) => action)).to.not.include(
			'final_exit_refused_as_spent'
		);
	});

	it('sends the same exit after a stop, and never another one', async () => {
		const w = world({ payments: [OVERDUE] });
		await w.start();
		refusing(w, () => FLOOR, OURS)();
		await w.block(2);
		w.stop();
		w.chain.height += 3;
		await w.start();
		expect(sentAt(w.take(), OURS)).to.deep.equal([201, 202, 205]);
		await w.minute();
		await w.block(2);
		const events = w.take();
		expect(sentAt(events, OURS)).to.deep.equal([206, 207]);
		expect(new Set(sent(events))).to.deep.equal(new Set([OURS]));
	});

	describe('a close that both sides signed', () => {
		const [LOW, HIGH] = [1000, 2500];

		for (const [title, feerates, name] of [
			['our close, which pays more', [HIGH, LOW], 'our close'],
			["the peer's close, which pays more", [LOW, HIGH], "the peer's close"]
		] as const)
			it(`sends ${title}, at each block until one of the two is in a block`, async () => {
				const w = world();
				const closes = w.closeTogether(feerates);
				const other = name === 'our close' ? "the peer's close" : 'our close';
				refusing(w, () => FLOOR, 'our close', "the peer's close")();
				await w.start();
				w.take();
				await w.block(20);
				const refused = w.take();
				expect(sentAt(refused, name)).to.deep.equal(range(201, 220));
				expect(sentAt(refused, other)).to.deep.equal([]);
				expect(told(refused)).to.deep.equal([]);
				w.refuse = undefined;
				await w.block(3);
				expect(w.sends(), 'taken').to.deep.equal([name]);
				w.forget(closes[name === 'our close' ? 0 : 1].getId());
				await w.block();
				expect(w.sends(), 'forgotten').to.deep.equal([name]);
				await w.mine();
				await w.block(3);
				expect(w.sends(), 'in a block').to.deep.equal([]);
			});

		it('leaves the one that the server has where the other pays no more', async () => {
			const w = world();
			w.closeTogether([LOW, LOW]);
			await w.start();
			w.take();
			await w.block(3);
			expect(w.sends()).to.deep.equal([]);
		});

		it('never sends one that a newer one replaced', async () => {
			const w = world();
			w.closeTogether([HIGH, LOW]);
			const load = w.store.loadFinalSimpleClose.bind(w.store);
			w.store.loadFinalSimpleClose = (id): ReturnType<typeof load> => {
				const close = load(id);
				if (!close) return close;
				const { localTransaction, ...rest } = close;
				return { ...rest, priorTransactions: [localTransaction!] };
			};
			await w.start();
			expect(w.sends(), 'at the start').to.deep.equal(["the peer's close"]);
			w.forget(w.chain.mempool.keys().next().value!);
			await w.block(2);
			expect(w.sends()).to.deep.equal(["the peer's close"]);
		});
	});

	describe("an opening's funding", () => {
		it('goes at each block until the server has it, and again when it forgot it', async () => {
			const w = world({ unfunded: true });
			refusing(w, () => FLOOR, 'the funding')();
			await w.start();
			w.take();
			await w.block(20);
			const refused = w.take();
			expect(sentAt(refused, 'the funding')).to.deep.equal(range(201, 220));
			expect(told(refused)).to.deep.equal([]);
			w.refuse = undefined;
			await w.block(3);
			expect(w.sends(), 'taken').to.deep.equal(['the funding']);
			w.forget(w.funding.getId());
			await w.block(2);
			expect(w.sends(), 'forgotten').to.deep.equal(['the funding']);
			await w.mine();
			await w.block(3);
			expect(w.sends(), 'in a block').to.deep.equal([]);
		});

		it('goes before the exit that spends it, at a start too', async () => {
			const w = world({ unfunded: true });
			await w.start();
			w.take();
			expect(w.forceClose()).to.deep.equal({ ok: true });
			await w.block();
			expect(w.sends()).to.deep.equal([OURS]);
			w.stop();
			w.forget(w.ours.getId());
			w.forget(w.funding.getId());
			await w.start();
			const taken = w.take().filter(({ said }): boolean => said === 'taken');
			expect(sent(taken)).to.deep.equal(['the funding', OURS]);
		});

		it('waits while the server answers no read of it', async () => {
			const w = world({ unfunded: true });
			refusing(w, () => FLOOR, 'the funding')();
			await w.start();
			w.leaveUnread(w.funding, w.fundingIndex);
			w.take();
			await w.block(3);
			expect(w.sends()).to.deep.equal([]);
		});
	});

	describe('a splice', () => {
		it('goes at each block while its parent is unspent', async () => {
			const w = world();
			const child = await w.splice();
			refusing(w, () => FLOOR, 'the splice')();
			await w.start();
			w.take();
			await w.block(20);
			const refused = w.take();
			expect(sentAt(refused, 'the splice')).to.deep.equal(range(201, 220));
			expect(told(refused)).to.deep.equal([]);
			w.refuse = undefined;
			await w.block(3);
			expect(w.sends(), 'taken').to.deep.equal(['the splice']);
			w.forget(child.getId());
			await w.block(2);
			expect(w.sends(), 'forgotten').to.deep.equal(['the splice']);
			await w.mine();
			await w.block(3);
			expect(w.sends(), 'in a block').to.deep.equal([]);
		});

		it('goes again when a reorganisation drops one that both sides moved to', async () => {
			const w = world();
			const child = await w.splice(true);
			w.inBlock(child, 150);
			await w.start();
			w.take();
			await w.block(2);
			expect(w.sends()).to.deep.equal([]);
			w.forget(child.getId());
			await w.block(2);
			expect(w.sends()).to.deep.equal(['the splice']);
		});

		it('ends when a block has another spend of its parent', async () => {
			const w = world();
			await w.splice();
			refusing(w, () => FLOOR, 'the splice')();
			await w.start();
			await w.mine(w.peers);
			w.take();
			await w.block(3);
			expect(sent(w.take())).to.not.include('the splice');
		});

		it("ends once the parent's exit was asked for", async () => {
			const w = world();
			const child = await w.splice();
			refusing(w, () => FLOOR, 'the splice', OURS)();
			await w.start();
			await w.block();
			w.take();
			expect(w.forceClose()).to.deep.equal({ ok: true });
			await w.block(3);
			const events = w.take();
			expect(sentAt(events, OURS)).to.deep.equal([201, 202, 203, 204]);
			expect(sentAt(events, 'the splice')).to.deep.equal([]);
			w.refuse = undefined;
			await w.block();
			expect(w.sends()).to.deep.equal([OURS]);
			expect(w.chain.mempool.has(child.getId())).to.equal(false);

			w.stop();
			w.forget(w.ours.getId());
			await w.start();
			expect(w.sends(), 'at a start').to.deep.equal([OURS]);
			expect(w.chain.mempool.has(w.ours.getId())).to.equal(true);
		});
	});
});
