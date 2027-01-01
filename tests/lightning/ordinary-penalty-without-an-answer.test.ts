/**
 * One penalty for several outputs of an old state of an ordinary channel that
 * the server refuses: since one of them is spent, while it has no answer for
 * the script of that one, or since another spend of one is in its mempool.
 * Each output is then claimed by a transaction of its own, so that one of them
 * holds up no other.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { computeScriptHash } from '../../src/lightning/chain/chain-watcher';
import { refusedHistory } from '../../src/lightning/chain/unanswered-read';
import {
	MISSING,
	ordinaryWorld,
	settle,
	type OrdinaryKind,
	type OrdinaryWorld
} from './helpers/unread-ordinary';

const KINDS: OrdinaryKind[] = ['static_remotekey', 'anchors', 'taproot'];
/** What the peer had before a payment. */
const BALANCE = 1_000_000;
const TAKEN = 40_000;
const PAID = [TAKEN, 41_000];
const ALL = [...PAID, BALANCE];

describe('a penalty for several outputs of an old state that the server refuses', function () {
	this.timeout(60_000);
	let world: OrdinaryWorld | undefined;
	afterEach(() => {
		world?.stop();
		world = undefined;
	});

	/** With these payments in the old state. */
	const open = async (
		kind: OrdinaryKind = 'anchors',
		sats: readonly number[] = PAID
	): Promise<{ w: OrdinaryWorld; old: Transaction }> => {
		world?.stop();
		const w = (world = await ordinaryWorld(kind, 0));
		for (const [n, each] of sats.entries()) w.pay(n, false, each);
		const old = w.states.at(-1)!;
		for (const n of sats.keys()) w.claim(n);
		return { w, old };
	};
	const scriptOf = (old: Transaction, sats: number): Buffer =>
		old.outs.find(({ value }) => value === sats)!.script;
	/** The next block has the old state, and the peer's spend of a payment of it that the server has no answer for. */
	const close = async (
		w: OrdinaryWorld,
		old: Transaction,
		sats = TAKEN
	): Promise<number> => {
		w.silence(scriptOf(old, sats));
		await w.blockOf(old, w.taken(old, sats));
		return w.chain.height;
	};

	const paidBy = (old: Transaction, tx: Transaction): number[] =>
		tx.ins.map(({ index }) => old.outs[index].value).sort((a, b) => a - b);
	/** What a transaction that spends `old` alone pays for each vbyte. */
	const rateOf = (old: Transaction, tx: Transaction): number =>
		(paidBy(old, tx).reduce((sum, value) => sum + value, 0) -
			tx.outs.reduce((sum, { value }) => sum + value, 0)) /
		tx.virtualSize();
	const ofOld = (old: Transaction, tx: Transaction): boolean =>
		tx.ins.every(({ hash }) => hash.equals(old.getHash()));
	/** Whether the record says that each output is claimed on its own. */
	const apart = (w: OrdinaryWorld): boolean =>
		!!w.manager.getMonitor(w.id)!.getFullState().commitmentBroadcast!
			.penaltiesApart;
	/** The block that has the spend of each output of the peer in `old`, and of this side's how many it spends. */
	const spent = (
		w: OrdinaryWorld,
		old: Transaction
	): Record<number, (number | undefined)[]> =>
		Object.fromEntries(
			old.outs.flatMap(({ value }, index) => {
				const by = w.chain.spender(old.getId(), index);
				if (!by || value > BALANCE) return [];
				const own = w.sent.some(([, txid]) => txid === by);
				const inputs = own ? [w.chain.transaction(by)!.ins.length] : [];
				return [[value, [w.chain.confirmed.get(by)?.height, ...inputs]]];
			})
		);
	/** The outputs of `old` that each transaction was for that the server refused. */
	const refused = (w: OrdinaryWorld, old: Transaction): [number, number[]][] =>
		w.refused
			.filter(([, tx]) => ofOld(old, tx))
			.map(([height, tx]) => [height, paidBy(old, tx)]);
	/** Those for more than one. */
	const shared = (w: OrdinaryWorld, old: Transaction): [number, number[]][] =>
		refused(w, old).filter(([, outputs]) => outputs.length > 1);
	/** Of the refused ones for a single output, how many times the rate of the one before each new one pays. */
	const raises = (w: OrdinaryWorld, old: Transaction): number[] => {
		const rates = new Map(
			w.refused.flatMap(([, tx]) =>
				ofOld(old, tx) && !tx.ins[1] ? [[tx.getId(), rateOf(old, tx)]] : []
			)
		);
		return [...rates.values()].flatMap((rate, n, all) =>
			n ? [Math.round((10 * rate) / all[n - 1]) / 10] : []
		);
	};

	for (const kind of KINDS)
		for (const taken of PAID)
			it(`${kind}: all but the payment of ${taken} comes home in the same block as with an answer for its script`, async () => {
				const other = PAID.find((sats) => sats !== taken)!;
				const answered = await open(kind);
				await answered.w.blockOf(
					answered.old,
					answered.w.taken(answered.old, taken)
				);
				await answered.w.blocks(2);
				const expected = spent(answered.w, answered.old);
				const at = answered.w.chain.height - 2;
				expect(expected).to.deep.equal({
					[taken]: [at],
					[other]: [at + 1, 2],
					[BALANCE]: [at + 1, 2]
				});

				const { w, old } = await open(kind);
				expect(await close(w, old, taken)).to.equal(at);
				await w.blocks(2);
				expect(spent(w, old)).to.deep.equal({
					[taken]: [at],
					[other]: [at + 1, 1],
					[BALANCE]: [at + 1, 1]
				});
				expect(shared(w, old)).to.deep.equal([[at, ALL]]);
			});

	for (const kind of KINDS)
		it(`${kind}: an output with another spend in the mempool holds up no other`, async () => {
			const { w, old } = await open(kind);
			const PAYS = 39_000;
			const theirs = w.taken(old, TAKEN, PAYS);
			// As bitcoind says it.
			w.refuse = (tx): string | undefined =>
				ofOld(old, tx) &&
				paidBy(old, tx).includes(TAKEN) &&
				rateOf(old, tx) * tx.virtualSize() < PAYS + tx.virtualSize()
					? 'insufficient fee, rejecting replacement'
					: undefined;
			await w.blockOf(old);
			const at = w.chain.height;
			await w.block();
			expect(spent(w, old)).to.deep.equal({
				[PAID[1]]: [at + 1, 1],
				[BALANCE]: [at + 1, 1]
			});
			expect(shared(w, old)).to.deep.equal([[at, ALL]]);
			// The one for that payment alone is raised, by half after 6 blocks.
			await w.blocks(17);
			expect(shared(w, old)).to.have.length(1);
			expect(raises(w, old)).to.deep.equal([1.5, 1.5, 1.5]);

			// Until a block has the other spend.
			const tried = new Set(w.refused.map(([, tx]) => tx.getId()));
			w.refuse = undefined;
			w.chain.admit(theirs, () => undefined);
			await w.blocks(14);
			expect(spent(w, old)[TAKEN]).to.deep.equal([at + 19]);
			for (const [, tx] of w.refused) expect(tried).to.include(tx.getId());
		});

	it('is split at its raise where its mempool has another spend since', async () => {
		const { w, old } = await open();
		await w.block(old);
		const at = w.chain.height;
		expect(refused(w, old)).to.be.empty;
		const theirs = w.taken(old, TAKEN, 20_000);
		const { mempool } = w.chain;
		w.chain.admit(theirs, () => undefined);
		const waits = mempool.get(theirs.getId())!;
		w.refuse = (tx): string | undefined =>
			ofOld(old, tx) && paidBy(old, tx).includes(TAKEN)
				? 'txn-mempool-conflict'
				: undefined;
		// It is in no block for some time.
		mempool.delete(theirs.getId());
		await w.blocks(6);
		expect(shared(w, old)).to.deep.equal([[at + 6, ALL]]);
		mempool.set(theirs.getId(), waits);
		await w.block();
		expect(spent(w, old)).to.deep.equal({
			[TAKEN]: [at + 7],
			[PAID[1]]: [at + 7, 1],
			[BALANCE]: [at + 7, 1]
		});
	});

	it('is split once it was refused at four more blocks in a row, whatever for', async () => {
		// An empty list is an answer.
		const { w, old } = await open();
		w.server.empty.add(computeScriptHash(scriptOf(old, TAKEN)));
		await w.blockOf(old, w.taken(old, TAKEN));
		const at = w.chain.height;
		await w.blocks(5);
		expect(shared(w, old)).to.deep.equal(
			[0, 1, 2, 3, 4].map((after) => [at + after, ALL])
		);
		expect(spent(w, old)).to.deep.equal({
			[TAKEN]: [at],
			[PAID[1]]: [at + 5, 1],
			[BALANCE]: [at + 5, 1]
		});

		for (const why of ['server busy', 'min relay fee not met', MISSING])
			for (const [blocks, inputs] of [
				[3, 3],
				[4, 1]
			]) {
				const other = await open();
				other.w.refuse = (): string => why;
				await other.w.blockOf(other.old);
				await other.w.blocks(blocks);
				other.w.refuse = undefined;
				await other.w.blocks(2);
				const { height } = other.w.chain;
				expect(spent(other.w, other.old), why).to.deep.equal(
					Object.fromEntries(ALL.map((sats) => [sats, [height, inputs]]))
				);
				expect(apart(other.w)).to.equal(inputs === 1);
			}
	});

	it('comes home once the server has the old state, where that came to it later', async () => {
		for (const [late, home, inputs] of [
			[2, 4, 3],
			[7, 9, 1]
		]) {
			const { w, old } = await open();
			for (const { script } of old.outs)
				w.server.empty.add(computeScriptHash(script));
			w.refuse = (tx): string | undefined =>
				ofOld(old, tx) ? MISSING : undefined;
			await w.blockOf(old);
			const at = w.chain.height;
			await w.blocks(late);
			w.server.empty.clear();
			w.refuse = undefined;
			await w.blocks(home - late);
			expect(spent(w, old)).to.deep.equal(
				Object.fromEntries(ALL.map((sats) => [sats, [at + home, inputs]]))
			);
			expect(apart(w)).to.equal(inputs === 1);
		}
	});

	it('is split at its raise where the server had taken it before a block has another spend', async () => {
		const { w, old } = await open();
		w.silence(scriptOf(old, TAKEN));
		await w.blockOf(old);
		const at = w.chain.height;
		expect(refused(w, old)).to.be.empty;
		// It pays more, and takes the place of the penalty.
		w.chain.admit(w.taken(old, TAKEN, 20_000), () => undefined);
		await w.blocks(7);
		expect(shared(w, old)).to.deep.equal([[at + 6, ALL]]);
		expect(spent(w, old)).to.deep.equal({
			[TAKEN]: [at + 1],
			[PAID[1]]: [at + 7, 1],
			[BALANCE]: [at + 7, 1]
		});
	});

	it('raises each on its own', async () => {
		const { w, old } = await open();
		// The first ones pay 10 sat/vB.
		w.refuse = (tx): string | undefined =>
			tx.ins.length === 1 && rateOf(old, tx) < 12
				? 'min relay fee not met'
				: undefined;
		const at = await close(w, old);
		await w.blocks(6);
		expect(spent(w, old)).to.deep.equal({
			[TAKEN]: [at],
			[PAID[1]]: [undefined, 1],
			[BALANCE]: [undefined, 1]
		});
		await w.block();
		expect(spent(w, old)[BALANCE]).to.deep.equal([at + 7, 1]);
		expect(shared(w, old)).to.deep.equal([[at, ALL]]);
	});

	for (const [who, before] of [
		['this version', (): void => undefined],
		[
			'an earlier one, which kept the one for all of them',
			(w: OrdinaryWorld): void => {
				w.manager.splitPenalty = (): boolean => false;
			}
		]
	] as [string, (w: OrdinaryWorld) => void][])
		it(`goes on after a start with what ${who} left`, async () => {
			const { w, old } = await open();
			w.refuse = (tx): string | undefined =>
				tx.ins.length > 1 ? undefined : 'server busy';
			before(w);
			const at = await close(w, old);
			await w.block();
			w.refuse = undefined;
			await w.restart();
			const known = w.refused.length;
			await w.blocks(6);
			expect(spent(w, old)).to.deep.equal({
				[TAKEN]: [at],
				[PAID[1]]: [at + 7, 1],
				[BALANCE]: [at + 7, 1]
			});
			const again = w.refused.slice(known).filter(([, { ins }]) => ins[1]);
			expect(again).to.have.length(who === 'this version' ? 0 : 1);
		});

	it('waits for no read where the server refuses to watch the script', async () => {
		const { w, old } = await open();
		w.silence(scriptOf(old, TAKEN));
		w.chain.admit(old);
		w.chain.admit(w.taken(old, TAKEN), () => undefined);
		await w.block();
		expect(shared(w, old)).to.deep.equal([[w.chain.height, ALL]]);
		expect(spent(w, old)).to.deep.equal({
			[TAKEN]: [w.chain.height],
			[PAID[1]]: [undefined, 1],
			[BALANCE]: [undefined, 1]
		});
	});

	it('needs no more than one refusal and one read without an answer, whichever is first', async () => {
		// The server is busy, and says at the next block that an output is spent.
		const { w, old } = await open();
		w.refuse = (): string => 'server busy';
		const at = await close(w, old);
		w.refuse = undefined;
		await w.blocks(2);
		expect(spent(w, old)).to.deep.equal({
			[TAKEN]: [at],
			[PAID[1]]: [at + 2, 1],
			[BALANCE]: [at + 2, 1]
		});

		// The read has no answer some time after the refusal.
		const late = await open();
		const { server } = late.w;
		const read = server.getScriptHashHistory.bind(server);
		const script = computeScriptHash(scriptOf(late.old, TAKEN));
		let end!: () => void;
		const wait = new Promise<void>((resolve) => (end = resolve));
		server.getScriptHashHistory = async (hash): ReturnType<typeof read> => {
			if (hash !== script) return read(hash);
			await wait;
			throw refusedHistory(new Error('no answer'), { times: 0 });
		};
		await late.w.blockOf(late.old, late.w.taken(late.old, TAKEN));
		expect(refused(late.w, late.old)).to.deep.equal([[at, ALL]]);
		expect(spent(late.w, late.old)).to.have.all.keys(String(TAKEN));
		end();
		await settle();
		await late.w.block();
		expect(spent(late.w, late.old)[BALANCE]).to.deep.equal([at + 1, 1]);
	});

	it('goes by what the server said last of the penalty and of the script', async () => {
		// Busy at first, and then the output is spent.
		const { w, old } = await open();
		w.refuse = (): string => 'server busy';
		await close(w, old);
		const [[, penalty]] = w.refused.filter(([, { ins }]) => ins[2]);
		w.refuse = undefined;
		w.manager.emit('broadcast:tx', penalty.toBuffer());
		await settle();
		expect(spent(w, old)[BALANCE]).to.deep.equal([undefined, 1]);

		// No answer at first, and then one.
		const later = await open();
		later.w.refuse = (): string => 'server busy';
		later.w.silence(scriptOf(later.old, TAKEN));
		await later.w.blockOf(later.old);
		later.w.answer();
		await later.w.minute();
		later.w.refuse = (): string => MISSING;
		await later.w.blocks(2);
		later.w.refuse = undefined;
		await later.w.blocks(2);
		const { height } = later.w.chain;
		expect(spent(later.w, later.old)).to.deep.equal(
			Object.fromEntries(ALL.map((sats) => [sats, [height, 3]]))
		);
	});

	it('has each on record before it is sent', async () => {
		const { w, old } = await open();
		const known: boolean[] = [];
		w.refuse = (tx): undefined => {
			if (tx.ins.length === 1 && ofOld(old, tx)) {
				const [{ state }] = w.store.loadAllChainMonitors();
				known.push(
					state.commitmentBroadcast!.penaltiesApart === true &&
						state.trackedOutputs.some(
							({ sweepTxHex }) => sweepTxHex === tx.toHex()
						)
				);
			}
			return undefined;
		};
		await close(w, old);
		expect(known).to.deep.equal(ALL.map(() => true));
	});

	it('stays one transaction for some other refusals, and where the server answers', async () => {
		const busy = await open();
		busy.w.silence(scriptOf(busy.old, TAKEN));
		busy.w.refuse = (): string => 'server busy';
		await busy.w.block(busy.old);
		await busy.w.blocks(2);
		busy.w.refuse = undefined;
		await busy.w.blocks(2);
		const { height } = busy.w.chain;
		expect(spent(busy.w, busy.old)).to.deep.equal(
			Object.fromEntries(ALL.map((sats) => [sats, [height, 3]]))
		);

		const wrong = await open();
		wrong.w.refuse = (): string => MISSING;
		await wrong.w.block(wrong.old);
		await wrong.w.blocks(2);
		wrong.w.refuse = undefined;
		await wrong.w.blocks(2);
		expect(spent(wrong.w, wrong.old)).to.deep.equal(
			Object.fromEntries(ALL.map((sats) => [sats, [height, 3]]))
		);
	});

	it('sends the one for that payment again at each block, and a dearer one after 6', async () => {
		const { w, old } = await open();
		const at = await close(w, old);
		await w.blocks(19);
		const [first, ...others] = refused(w, old);
		expect(first).to.deep.equal([at, ALL]);
		expect(new Set(others.map(String))).to.deep.equal(
			new Set([...Array(20).keys()].map((after) => `${at + after},${TAKEN}`))
		);
		expect(raises(w, old)).to.deep.equal([1.5, 1.5, 1.5]);
	});

	it('is not offered again after a start in the same block', async () => {
		const { w, old } = await open();
		const at = await close(w, old);
		expect(apart(w)).to.equal(true);
		await w.restart();
		await w.blocks(8);
		expect(shared(w, old)).to.deep.equal([[at, ALL]]);
		expect(spent(w, old)).to.deep.equal({
			[TAKEN]: [at],
			[PAID[1]]: [at + 1, 1],
			[BALANCE]: [at + 1, 1]
		});
	});

	it('leaves a penalty for one output as it is, whatever else it spends', async () => {
		const { w, old } = await open();
		w.refuse = (): string => 'server busy';
		await close(w, old);
		const monitor = w.manager.getMonitor(w.id)!;
		const [waits] = monitor
			.getTrackedOutputs()
			.filter(({ outputIndex }) => old.outs[outputIndex].value === TAKEN);
		// As one that brings a coin for its fee.
		const tx = new Transaction();
		tx.addInput(old.getHash(), waits.outputIndex);
		tx.addInput(w.coins.getHash(), 0);
		waits.sweepTxHex = tx.toHex();
		expect(monitor.splitPenalty(tx.toBuffer())).to.equal(undefined);
		expect(waits.sweepTxHex).to.equal(tx.toHex());
	});

	it('leaves the claim of a payment near its end and that of a second stage as they are', async () => {
		const { w } = await open('anchors', []);
		const NEAR = 50_000;
		const SEEN = 42_000;
		w.receive(0, NEAR, 20);
		for (const [n, sats] of [...PAID, SEEN].entries()) w.pay(n, false, sats);
		const old = w.states.at(-1)!;
		w.claim(0, false);
		for (const n of [0, 1, 2]) w.claim(n);
		await w.blocks(4);
		w.silence(scriptOf(old, TAKEN));
		const seen = w.taken(old, SEEN);
		await w.blockOf(old, w.taken(old, TAKEN), seen);
		const at = w.chain.height;
		await w.blocks(2);
		expect(spent(w, old)).to.deep.equal({
			[TAKEN]: [at],
			[SEEN]: [at],
			[NEAR]: [at + 1, 1],
			[PAID[1]]: [at + 1, 1],
			[BALANCE - NEAR]: [at + 1, 1]
		});
		const second = w.chain.spender(seen.getId(), 0)!;
		expect(w.chain.confirmed.get(second)?.height).to.equal(at + 1);
		for (const claim of [
			second,
			w.chain.spender(
				old.getId(),
				old.outs.findIndex(({ value }) => value === NEAR)
			)
		])
			expect(w.sent.filter(([, txid]) => txid === claim)).to.deep.equal([
				[at, claim]
			]);
	});

	it("ends the one for the payment and takes the peer's second stage once the server answers", async () => {
		const { w, old } = await open();
		await close(w, old);
		await w.blocks(3);
		const second = w.taken(old, TAKEN).getId();
		expect(w.chain.spender(second, 0)).to.equal(undefined);
		w.answer();
		await w.block();
		const tried = new Set(w.refused.map(([, tx]) => tx.getId()));
		await w.minute();
		await w.block();
		const claim = w.chain.spender(second, 0)!;
		expect(w.chain.confirmed.get(claim)?.height).to.equal(w.chain.height);
		await w.blocks(14);
		for (const [, tx] of w.refused) expect(tried).to.include(tx.getId());
		const last = w.refused.length;
		await w.blocks(8);
		expect(w.refused).to.have.length(last);
	});

	it('keeps one that cannot pay for a transaction of its own until the fee falls', async () => {
		const SMALL = 1_300;
		const { w, old } = await open('anchors', [...PAID, SMALL]);
		const at = await close(w, old);
		await w.blocks(3);
		expect(shared(w, old)).to.deep.equal([[at, [SMALL, ...ALL]]]);
		expect(spent(w, old)).to.deep.equal({
			[TAKEN]: [at],
			[PAID[1]]: [at + 1, 1],
			[BALANCE]: [at + 1, 1]
		});
		w.manager.updateMonitorFeeRates(250 * 2);
		await w.block();
		expect(spent(w, old)[SMALL]).to.deep.equal([at + 4, 1]);
	});
});
