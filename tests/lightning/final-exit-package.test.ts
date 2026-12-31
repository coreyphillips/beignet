/**
 * Under mainnet's rules, a way out that the server refuses alone goes with its
 * child, both at once, and the channel's row says what the exit waits for: a
 * block, a coin, a server that takes two at once, a lower fee, or the server.
 * Beside it the row says since when no read of the funding has an answer.
 */
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	exitWorld,
	idle,
	sent,
	sentAt,
	START,
	told,
	type ExitWorld,
	type IExitEvent,
	type IExitWorldOptions
} from './helpers/final-exit-world';

const OURS = 'our commitment';
const CHILD = `child of ${OURS}`;
const BOTH = `${OURS} with ${CHILD}`;
const RECEIVED = { received: true, sat: 40_000, expiry: START + 18 };

describe("Mainnet's rules: an exit that the server refuses alone, and what its row says", function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-exit-package-');
	});
	afterEach((): void => s.release());

	const started = async (
		options: Partial<IExitWorldOptions> = {}
	): Promise<ExitWorld> => {
		const w = exitWorld(s, { rules: true, packages: 'taken', ...options });
		await w.start();
		w.take();
		return w;
	};
	const close = async (w: ExitWorld): Promise<void> => {
		expect(w.forceClose()).to.deep.equal({ ok: true });
		await idle();
	};
	const word = (w: ExitWorld): string | undefined => w.row.exit?.waitsFor;
	/** The words that the log has had since the last call. */
	const logged = (w: ExitWorld): unknown[] => {
		const lines = w.logs.splice(0);
		return lines
			.filter(({ action }) => action === 'final_exit_waits')
			.map(({ data }) => data.waitsFor);
	};
	const answers = (events: readonly IExitEvent[], name: string): string[] =>
		events
			.filter(({ what, txid }) => txid && what === name)
			.map(({ said }) => said.replace(/:.*/, ''));

	describe('goes with its child', () => {
		it('when it is below what the server takes, just above the live rate', async () => {
			const w = await started({ estimate: 15 });
			w.floor = 8;
			await close(w);
			const events = w.take();
			expect(sent(events).slice(0, 2)).to.deep.equal([OURS, BOTH]);
			expect(answers(events, OURS)).to.deep.equal(['refused']);
			expect(answers(events, BOTH)).to.deep.equal(['taken']);
			expect(w.children(events, w.ours)[0].rate).to.equal(16);
			expect(told(events), 'nobody has to act').to.deep.equal([]);
			expect(w.chain.mempool.has(w.ours.getId())).to.equal(true);
			await w.block(2);
			expect(new Set(w.sends())).to.deep.equal(new Set([CHILD]));
		});

		it('over a floor with decimals, which the estimate has lost', async () => {
			// A full mempool: the server gives its own floor as the estimate.
			const w = await started({ estimate: 21 });
			w.floor = 21.015;
			await close(w);
			const events = w.take();
			expect(answers(events, BOTH)).to.deep.equal(['taken']);
			expect(w.children(events, w.ours)[0].rate).to.equal(22);
			expect(word(w)).to.equal('block');
		});

		it('that rises by half while the server refuses both and the estimate stays', async () => {
			const w = await started({ estimate: 8 });
			w.floor = 12;
			await close(w);
			const events = w.take();
			await w.block(6);
			events.push(...w.take());
			expect(
				w.children(events, w.ours).map(({ height, rate }) => [height, rate])
			).to.deep.equal([
				[START, 9],
				[START + 6, 14]
			]);
			expect(answers(events, BOTH)).to.deep.equal([
				...Array(6).fill('refused'),
				'taken'
			]);
			await w.block(6);
			const [{ tx }] = w.children(w.take(), w.ours);
			w.forgetAll();
			await w.block();
			const again = w.take();
			expect(answers(again, BOTH)).to.deep.equal(['taken']);
			expect(
				w.children(again, w.ours).map((child) => child.tx.getId()),
				'no higher once the server had it'
			).to.deep.equal([tx.getId()]);
		});

		it('that rises also for a wallet that starts at each block and stops again', async () => {
			const w = await started({ estimate: 10 });
			w.floor = 12;
			await close(w);
			const events = w.take();
			for (let i = 0; i < 6; i++) {
				w.stop();
				w.chain.height += 1;
				await w.start();
			}
			events.push(...w.take());
			expect(
				w.children(events, w.ours).map(({ height, rate }) => [height, rate])
			).to.deep.equal([
				[START, 11],
				[START + 6, 17]
			]);
			// The one on record is refused first, once at each start.
			expect(answers(events, BOTH)).to.deep.equal([
				...Array(7).fill('refused'),
				'taken'
			]);
		});

		it('once at each height, while two at once have no answer', async () => {
			const w = await started({ estimate: 3 });
			w.floor = 4;
			w.silent = true;
			await close(w);
			for (let i = 0; i < 3; i++) await w.reconnect();
			expect(answers(w.take(), BOTH)).to.deep.equal(['no answer']);
			expect(word(w)).to.equal('server');
			w.silent = false;
			await w.reconnect();
			expect(answers(w.take(), BOTH)).to.deep.equal([]);
			await w.block();
			expect(answers(w.take(), BOTH)).to.deep.equal(['taken']);
		});

		it('with the same one at each block, until it rises', async () => {
			const w = await started({ payments: [RECEIVED] });
			w.floor = 20;
			await close(w);
			const events = w.take();
			await w.block(5);
			events.push(...w.take());
			expect(sentAt(events, OURS)).to.deep.equal([200, 201, 202, 203, 204]);
			expect(answers(events, BOTH)).to.deep.equal([
				'refused',
				'refused',
				'refused',
				'refused',
				'taken'
			]);
			expect(
				w.children(events, w.ours).map(({ height, rate }) => [height, rate])
			).to.deep.equal([
				[START, 10],
				[START + 2, 15],
				[START + 4, 23]
			]);
		});

		it('of a payment that is due, also where the commitment pays the deadline rate', async () => {
			const w = await started({
				payments: [{ ...RECEIVED, expiry: START + 60 }],
				feeratePerKw: 2500
			});
			await close(w);
			expect(sent(w.take()), 'taken alone').to.deep.equal([OURS]);
			w.forget(w.ours.getId());
			w.floor = 12;
			await w.block();
			const events = w.take();
			expect(answers(events, BOTH)).to.deep.equal(['taken']);
			expect(w.children(events, w.ours)[0].rate).to.equal(15);
		});

		it('not when the server knows it, or something else spends the funding', async () => {
			for (const refusal of [
				'txn-already-in-mempool',
				'bad-txns-inputs-missingorspent'
			]) {
				const w = await started({ estimate: 15 });
				w.refuse = (): string => refusal;
				await close(w);
				await w.block(2);
				const events = w.take();
				expect(sentAt(events, OURS), refusal).to.deep.equal([200, 201, 202]);
				expect(w.children(events, w.ours), refusal).to.deep.equal([]);
				w.stop();
			}
		});

		it('of a splice, a cooperative close and an opening never', async () => {
			const w = exitWorld(s, { rules: true, packages: 'taken', estimate: 15 });
			w.closeTogether([1000, 2000]);
			w.floor = 100;
			await w.start();
			await w.block(2);
			w.stop();
			const spliced = exitWorld(s, {
				rules: true,
				packages: 'taken',
				estimate: 15
			});
			await spliced.splice();
			spliced.floor = 100;
			await spliced.start();
			await spliced.block(2);
			for (const events of [w.take(), spliced.take()]) {
				expect(events.filter((e) => e.txid)).to.not.have.length(0);
				expect(sent(events).filter((n) => n.includes(' with '))).to.deep.equal(
					[]
				);
			}
		});

		it('is not believed: it goes again at each block while the server does not list it', async () => {
			const w = await started({ estimate: 15 });
			w.floor = 8;
			w.keepsPackages = false;
			await close(w);
			await w.block(2);
			const events = w.take();
			expect(sentAt(events, OURS)).to.deep.equal([200, 201, 202]);
			expect(sentAt(events, BOTH)).to.deep.equal([200, 201, 202]);
			expect(w.children(events, w.ours)).to.have.length(1);
			expect(word(w)).to.equal('server');
			w.keepsPackages = true;
			await w.block();
			expect(word(w)).to.equal('block');
		});

		it('after a stop before it was sent, or while the server refused it', async () => {
			const w = await started({ estimate: 15 });
			w.floor = 20;
			await close(w);
			const [{ tx }] = w.children(w.take(), w.ours);
			w.stop();
			w.floor = 8;
			await w.start();
			await w.block();
			const events = w.take();
			expect(answers(events, BOTH)).to.include('taken');
			expect(
				w.children(events, w.ours).map((each) => each.tx.getId())
			).to.deep.equal([tx.getId()]);
		});
	});

	describe("the row's word", () => {
		it('is absent while nothing is asked for, and goes with the block that has the close', async () => {
			const w = await started();
			expect(w.row).to.not.have.property('exit');
			const asked = Date.now();
			await close(w);
			expect(word(w)).to.equal('block');
			expect(w.row.exit!.since).to.be.within(asked, Date.now());
			expect(logged(w)).to.deep.equal(['server', 'block']);
			const { since } = w.row.exit!;
			await w.block(3);
			expect(w.row.exit).to.deep.equal({ waitsFor: 'block', since });
			await w.mine();
			expect(w.row).to.not.have.property('exit');
			await w.block(2);
			expect(logged(w)).to.deep.equal([null]);
			// A reorganisation takes the block back.
			w.forget(w.ours.getId());
			await w.block();
			expect(word(w)).to.equal('block');
			expect(logged(w)).to.deep.equal(['server', 'block']);
		});

		it('is the server in between when that had it and has it no more', async () => {
			const w = await started();
			await close(w);
			await w.block();
			logged(w);
			w.forget(w.ours.getId());
			await w.block();
			expect(logged(w)).to.deep.equal(['server', 'block']);
		});

		it('is absent while only a close that both signed waits', async () => {
			const w = exitWorld(s, { rules: true, packages: 'taken' });
			w.closeTogether([1000, 2000]);
			await w.start();
			await w.block(2);
			expect(w.chain.mempool.size).to.equal(1);
			expect(w.row).to.not.have.property('exit');
			expect(logged(w)).to.deep.equal([]);
		});

		it('is a coin while the wallet has none that is confirmed', async () => {
			const w = await started({ estimate: 15, coins: [] });
			w.floor = 8;
			await close(w);
			expect(word(w)).to.equal('coin');
			const { since } = w.row.exit!;
			await w.block(3);
			expect(w.row.exit).to.deep.equal({ waitsFor: 'coin', since });
			w.fees.fund(200_000);
			await w.block();
			expect(word(w)).to.equal('block');
			expect(logged(w)).to.deep.equal(['server', 'coin', 'block']);
			expect(told(w.take()), 'told once').to.have.length(1);
		});

		it('is a coin also while the commitment waits in the mempool below the rate', async () => {
			const w = await started({ estimate: 15, coins: [] });
			await close(w);
			await w.block(2);
			expect(word(w)).to.equal('coin');
			expect(told(w.take())).to.deep.equal([]);
			expect(logged(w)).to.deep.equal(['server', 'coin']);
		});

		it('is a package where the server takes one transaction at a time', async () => {
			for (const packages of ['unknown', undefined] as const) {
				const w = await started({ estimate: 15, packages });
				w.floor = 8;
				await close(w);
				await w.block(2);
				expect(word(w)).to.equal('package');
				const events = w.take();
				expect(sentAt(events, OURS)).to.deep.equal([200, 201, 202]);
				expect(told(events)).to.have.length(1);
				w.floor = 0;
				await w.block();
				expect(word(w)).to.equal('block');
				expect(sent(w.take())).to.deep.equal([OURS, CHILD]);
				expect(logged(w)).to.deep.equal(['server', 'package', 'block']);
				w.stop();
			}
		});

		it('is the fee while a limit holds the exit below the rate it should have', async () => {
			for (const [estimate, payments] of [
				[40, []],
				[40, [RECEIVED]]
			] as const) {
				const w = await started({ estimate, payments });
				await close(w);
				await w.block(3);
				expect(word(w), 'in the mempool').to.equal('fee');
				w.stop();
				const refused = await started({ estimate, payments });
				refused.floor = 40;
				await close(refused);
				await refused.block(3);
				expect(word(refused), 'refused').to.equal('fee');
				refused.floor = 0;
				refused.estimate.satPerVbyte = 8;
				await refused.block(2);
				expect(word(refused)).to.equal('block');
			}
		});

		it('is the server where that refuses both, or the child', async () => {
			const w = await started({ estimate: 15 });
			w.floor = 18;
			await close(w);
			await w.block(2);
			expect(word(w)).to.equal('server');
			expect(told(w.take()), 'told once').to.have.length(1);
			w.floor = 0;
			w.refuse = (tx): string | undefined =>
				tx.outs.length === 1
					? 'too many unconfirmed descendants [limit: 64]'
					: undefined;
			await w.block();
			expect(word(w)).to.equal('server');
			await w.block(2);
			const events = w.take();
			expect(sentAt(events, CHILD), 'at each block').to.deep.equal([
				203, 204, 205
			]);
			expect(told(events), 'told once').to.deep.equal([
				'203 CHAIN_WATCHER_ERROR: too many unconfirmed descendants [limit: 64]'
			]);
			w.refuse = undefined;
			await w.block();
			expect(word(w)).to.equal('block');
			expect(logged(w)).to.deep.equal(['server', 'block']);
		});

		it('is the server while no read shows what became of it', async () => {
			const w = await started();
			w.leaveUnread(w.funding, w.fundingIndex);
			w.ours.outs.forEach((_out, n) => w.leaveUnread(w.ours, n));
			await close(w);
			await w.block(2);
			expect(word(w)).to.equal('server');
			w.answerAll();
			await w.block();
			expect(word(w)).to.equal('block');
		});

		it("is there for the peer's commitment too, and after a start", async () => {
			const w = await started({ estimate: 15, coins: [] });
			w.chain.admit(w.peers);
			await idle();
			expect(word(w)).to.equal('coin');
			w.fees.fund(200_000);
			await w.block();
			expect(word(w)).to.equal('block');
			expect(w.children(w.take(), w.peers)).to.have.length(1);
			w.stop();
			const again = Date.now();
			await w.start();
			await w.block();
			expect(word(w)).to.equal('block');
			expect(w.row.exit!.since).to.be.at.least(again);
			await w.mine();
			expect(w.row).to.not.have.property('exit');
		});

		it('is there at a start for an exit that was asked for before', async () => {
			const w = await started();
			w.refuse = (): string => 'the mempool is full';
			await close(w);
			w.stop();
			await w.start();
			await w.block();
			expect(word(w)).to.equal('server');
		});

		it('is never there without the rules', async () => {
			const w = await started({ rules: false, estimate: 15, coins: [] });
			w.floor = 8;
			await close(w);
			await w.block(2);
			expect(w.row).to.not.have.property('exit');
			expect(logged(w)).to.deep.equal([]);
			expect(sent(w.take()).filter((n) => n.includes(' with '))).to.deep.equal(
				[]
			);
		});
	});

	describe('the funding that no read answers for', () => {
		it('is named with the time since when, also with no exit asked for', async () => {
			const w = await started();
			expect(w.row).to.not.have.property('fundingUnreadSince');
			w.leaveUnread(w.funding, w.fundingIndex);
			const from = Date.now();
			await w.block();
			const since = w.row.fundingUnreadSince!;
			expect(since).to.be.within(from, Date.now());
			await w.block(2);
			expect(w.row.fundingUnreadSince).to.equal(since);
			expect(w.row).to.not.have.property('exit');
			w.answerAll();
			await w.block();
			expect(w.row).to.not.have.property('fundingUnreadSince');
			expect(
				w.logs
					.map(({ action }) => action)
					.filter((action) => action.startsWith('final_funding_'))
			).to.deep.equal(['final_funding_unread', 'final_funding_read']);
		});

		it('is not one whose history answers, nor one of a wallet without the rules', async () => {
			for (const [rules, reads] of [
				[true, ['listUnspent']],
				[false, ['listUnspent', 'getScriptHashHistory']]
			] as const) {
				const w = await started({ rules });
				w.leaveUnread(w.funding, w.fundingIndex, reads);
				await w.block(2);
				expect(w.row).to.not.have.property('fundingUnreadSince');
				w.stop();
			}
		});

		it('is over once a block has the close', async () => {
			const w = await started();
			w.leaveUnread(w.funding, w.fundingIndex);
			await close(w);
			await w.block();
			expect(w.row).to.have.property('fundingUnreadSince');
			await w.mine();
			await w.block();
			expect(w.row).to.not.have.property('fundingUnreadSince');
		});
	});
});
