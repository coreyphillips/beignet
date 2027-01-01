/**
 * The search for the transaction that spent a funding, by txid, while the
 * server has no answer for the funding: which txids it asks for, in which
 * order, how many at a time, and what it does with each answer.
 */
import { expect } from 'chai';
import {
	CloseSearch,
	type ICloseCandidates,
	SEARCH_MESSAGE,
	SEARCH_PAUSE_MS,
	SEARCH_TURN,
	type SearchAnswer
} from '../../src/lightning/chain/close-search';

/** A txid of its own for each number, in display byte order. */
const txid = (n: number, channel = 0): string =>
	channel.toString(16).padStart(8, 'c') + n.toString(16).padStart(56, '0');
const numbered = (id: string): number => parseInt(id.slice(8), 16);
const settled = (): Promise<void> => new Promise((done) => setImmediate(done));

interface IFunding {
	name: string;
	likely: string[];
	states: number;
	channel: number;
	watched: boolean;
}

/** A server that counts, and the watcher around a search. */
class World {
	readonly messages: string[][] = [];
	readonly found: [string, string][] = [];
	readonly failures: unknown[] = [];
	/** What the server has. */
	readonly has = new Map<string, Buffer>();
	/** Its answer for a txid, where that is not whether it has it. */
	answer?: (id: string) => SearchAnswer;
	/** What it does with a whole message. */
	take = async (ids: readonly string[]): Promise<SearchAnswer[]> =>
		ids.map((id) => (this.answer ? this.answer(id) : this.has.get(id) ?? null));
	/** The spends that it shows elsewhere, by funding, and who was looked for there. */
	readonly shows = new Map<string, string>();
	readonly looked: string[] = [];
	time = 1_000_000;
	unanswered: IFunding[] = [];
	reads = { likely: 0, rounds: 0 };
	readonly search: CloseSearch<IFunding>;

	constructor(
		random: () => number = Math.random,
		private within = 72
	) {
		this.search = new CloseSearch<IFunding>(
			{
				ask: (ids): Promise<SearchAnswer[]> => {
					this.messages.push([...ids]);
					return this.take(ids);
				},
				candidates: (funding): ICloseCandidates | undefined =>
					funding.watched
						? {
								first: (): string[] => {
									this.reads.likely++;
									return funding.likely;
								},
								rest: (): Buffer => {
									this.reads.rounds++;
									return this.list(funding);
								},
								within: this.within
						  }
						: undefined,
				look: async ({ name }): Promise<string | undefined> => {
					this.looked.push(name);
					return this.shows.get(name);
				},
				found: (funding, id, raw): boolean => {
					if (raw.toString() !== 'spends ' + funding.name) return false;
					this.found.push([funding.name, id]);
					return true;
				},
				failed: (error): void => {
					this.failures.push(error);
				}
			},
			() => this.time,
			random
		);
	}

	private lists = new Map<string, Buffer>();
	private list({ states, channel }: IFunding): Buffer {
		const key = states + '/' + channel;
		let list = this.lists.get(key);
		if (!list) {
			list = Buffer.concat(
				Array.from({ length: states }, (_, n) =>
					Buffer.from(txid(n, channel), 'hex')
				)
			);
			this.lists.set(key, list);
		}
		return list;
	}

	funding(states: number, likely: string[] = [], channel = 0): IFunding {
		const funding = {
			name: 'funding ' + channel,
			states,
			likely,
			channel,
			watched: true
		};
		this.unanswered.push(funding);
		this.search.unread(funding);
		return funding;
	}

	/** The check of each funding, none of which has an answer. */
	async checks(): Promise<void> {
		for (const funding of this.unanswered) this.search.unread(funding);
		// A turn has up to ten messages.
		for (let i = 0; i < 15; i++) await settled();
	}

	async block(): Promise<void> {
		this.time += SEARCH_PAUSE_MS;
		this.search.block();
		await this.checks();
	}

	async minute(): Promise<void> {
		this.time += 60_000;
		this.search.minute();
		await this.checks();
	}

	/** All that was asked for since the last call. */
	asked(): string[] {
		return this.messages.splice(0).flat();
	}

	spend({ name }: IFunding, id: string): void {
		this.has.set(id, Buffer.from('spends ' + name));
	}
}

describe('The search for the spend of a funding that the server has no answer for', () => {
	it('asks for nothing while the reads of the funding have an answer', async () => {
		const world = new World();
		const funding = world.funding(1000);
		await world.block();
		expect(world.asked()).to.have.length(SEARCH_TURN);
		world.search.answered(funding);
		world.unanswered = [];
		for (let i = 0; i < 5; i++) {
			await world.block();
			await world.minute();
		}
		expect(world.asked()).to.deep.equal([]);
	});

	it('begins at the first block or minute at which the funding has no answer again', async () => {
		for (const next of ['block', 'minute'] as const) {
			const world = new World();
			const funding = world.funding(1000);
			await world.checks();
			await world.checks();
			expect(world.looked).to.deep.equal([]);
			expect(world.asked()).to.deep.equal([]);
			world.search.answered(funding);
			await world[next]();
			expect(world.asked()).to.deep.equal([]);
			await world[next]();
			expect(world.asked()).to.have.length(SEARCH_TURN);
		}
	});

	it('asks for the likeliest in between, and else for the newest first', async () => {
		const world = new World();
		const likely = [9000, 9001, 9002].map((n) => txid(n));
		// The current state is the newest on the list, too.
		likely.push(txid(999));
		world.funding(1000, likely);
		await world.block();
		const asked = world.asked().map(numbered);
		expect(asked.slice(0, 18)).to.deep.equal([
			9000, 998, 997, 996, 9001, 995, 994, 993, 9002, 992, 991, 990, 999, 989,
			988, 987, 986, 985
		]);
		expect(new Set(asked).size).to.equal(SEARCH_TURN);
	});

	it('sends messages of 20, each after the answers to the last, and 200 a turn', async () => {
		const world = new World();
		let under = 0;
		let most = 0;
		const take = world.take;
		world.take = async (ids): Promise<SearchAnswer[]> => {
			most = Math.max(most, ++under);
			await settled();
			under--;
			return take(ids);
		};
		world.funding(1000);
		await world.block();
		await world.checks();
		expect(world.messages.map(({ length }) => length)).to.deep.equal(
			new Array(SEARCH_TURN / SEARCH_MESSAGE).fill(SEARCH_MESSAGE)
		);
		expect(most).to.equal(1);
	});

	it('begins no turn within half a minute of the last, however fast the blocks come', async () => {
		const world = new World();
		world.funding(1000);
		await world.block();
		expect(world.asked()).to.have.length(SEARCH_TURN);
		for (let i = 0; i < 10; i++) {
			world.time += 1000;
			world.search.block();
			await world.checks();
		}
		expect(world.asked()).to.deep.equal([]);
		world.time += SEARCH_PAUSE_MS;
		await world.checks();
		expect(world.asked()).to.have.length(SEARCH_TURN);
	});

	it('has one turn for a block and at most one for a minute, whatever else calls', async () => {
		const world = new World();
		world.funding(1000);
		await world.block();
		world.asked();
		// A notice of the server can bring a read at any time.
		for (let i = 0; i < 20; i++) {
			world.time += SEARCH_PAUSE_MS;
			await world.checks();
		}
		expect(world.asked()).to.deep.equal([]);
	});

	for (const [states, minutes, blocks, each] of [
		[10, 0, 1, 10],
		[1000, 4, 5, 200],
		[10_000, 49, 50, 200],
		[14_400, 71, 72, 200],
		[100_000, 499, 72, 1400]
	])
		it(`asks for each of ${states} states once in ${minutes} minutes, and again in ${blocks} blocks`, async () => {
			const world = new World(() => 0.4);
			world.funding(states);
			await world.block();
			for (let i = 0; i < minutes; i++) {
				expect(new Set(world.messages.flat()).size).to.be.lessThan(states);
				await world.minute();
			}
			let asked = world.asked();
			expect(asked).to.have.length(states);
			expect(new Set(asked).size).to.equal(states);

			// From here on each minute runs, but only the blocks need a turn.
			const again = new Set<string>();
			for (let block = 0; block < blocks; block++) {
				await world.block();
				for (let i = 0; i < 9; i++) await world.minute();
				asked = world.asked();
				expect(asked.length).to.be.at.most(each);
				for (const id of asked) again.add(id);
			}
			expect(again.size).to.equal(states);
		});

	it('comes to each of 1,000 states also in a wallet that runs for two minutes a day', async () => {
		const seen = new Set<string>();
		for (let day = 0; day < 60; day++) {
			const world = new World();
			world.funding(1000);
			await world.block();
			await world.minute();
			await world.minute();
			for (const id of world.asked()) seen.add(id);
		}
		expect(seen.size).to.equal(1000);
	});

	it('shares a turn equally between the fundings', async () => {
		const world = new World();
		for (let channel = 0; channel < 30; channel++)
			world.funding(channel ? 1000 : 3, [], channel);
		await world.block();
		await world.checks();
		const by = new Map<string, number>();
		for (const id of world.asked())
			by.set(id.slice(0, 8), (by.get(id.slice(0, 8)) ?? 0) + 1);
		expect(by.size).to.equal(30);
		expect(by.get(txid(0, 0).slice(0, 8))).to.equal(3);
		by.delete(txid(0, 0).slice(0, 8));
		expect(Math.max(...by.values()) - Math.min(...by.values())).to.be.at.most(
			1
		);
	});

	it('hands on a spend, and from then on asks for that one alone at each block', async () => {
		const world = new World();
		const funding = world.funding(1000, [txid(9000)]);
		world.spend(funding, txid(700));
		await world.block();
		expect(world.found).to.deep.equal([]);
		while (!world.found.length) await world.minute();
		expect(world.found).to.deep.equal([[funding.name, txid(700)]]);
		expect(world.search.foundFor(funding)).to.equal(txid(700));
		world.asked();
		await world.minute();
		await world.minute();
		expect(world.asked()).to.deep.equal([]);
		for (let i = 1; i < 4; i++) {
			await world.block();
			expect(world.asked()).to.deep.equal([txid(700)]);
			expect(world.found).to.have.length(1 + i);
		}
	});

	it('asks for that one at the next minute, too, while its block is not known', async () => {
		const world = new World();
		const funding = world.funding(10, [txid(9000)]);
		world.spend(funding, txid(7));
		while (!world.found.length) await world.block();
		world.asked();
		for (let i = 0; i < 3; i++) {
			world.search.again(funding);
			await world.minute();
			expect(world.asked()).to.deep.equal([txid(7)]);
		}
		await world.minute();
		expect(world.asked()).to.deep.equal([]);
		await world.block();
		expect(world.asked()).to.deep.equal([txid(7)]);
	});

	it('looks elsewhere first, once a block, and asks for what that shows', async () => {
		const world = new World();
		const funding = world.funding(1000);
		await world.block();
		await world.minute();
		expect(world.looked).to.deep.equal([funding.name]);
		expect(world.asked()).to.have.length(2 * SEARCH_TURN);
		world.shows.set(funding.name, txid(3));
		world.spend(funding, txid(3));
		await world.block();
		await world.minute();
		expect(world.looked).to.have.length(2);
		expect(world.asked()).to.deep.equal([]);
		expect(world.search.foundFor(funding)).to.equal(txid(3));
		await world.block();
		expect(world.looked).to.have.length(2);
		expect(world.asked()).to.deep.equal([txid(3)]);
		expect(world.found).to.deep.equal([[funding.name, txid(3)]]);
		// The server has it no more: another look, and then all the others.
		world.has.clear();
		world.shows.clear();
		await world.block();
		expect(world.looked).to.have.length(3);
		expect(world.asked()).to.have.length(SEARCH_TURN);
	});

	it('looks elsewhere for each of many fundings, with questions in between', async () => {
		const world = new World();
		for (let channel = 0; channel < 25; channel++)
			world.funding(1000, [], channel);
		await world.block();
		expect(world.looked).to.have.length(SEARCH_TURN / SEARCH_MESSAGE);
		world.asked();
		// What fails there holds nothing back.
		const { search } = world;
		(search as unknown as { host: { look: unknown } }).host.look =
			async (): Promise<never> => {
				world.looked.push('fails');
				throw new Error('No answer');
			};
		await world.minute();
		await world.minute();
		expect(world.looked).to.have.length(25);
		expect(world.asked()).to.have.length(2 * SEARCH_TURN);
		expect(world.failures).to.have.length(15);
	});

	it('asks for all the others at once when the server has the spend no more', async () => {
		const world = new World();
		const funding = world.funding(100);
		world.spend(funding, txid(50));
		await world.block();
		world.asked();
		world.has.delete(txid(50));
		world.spend(funding, txid(20));
		await world.block();
		const [alone, ...others] = world.messages.splice(0);
		expect(alone).to.deep.equal([txid(50)]);
		expect(others.flat()).to.include(txid(20));
		expect(world.search.foundFor(funding)).to.equal(txid(20));
	});

	it('keeps to the spend while the server gives no answer for it', async () => {
		const world = new World();
		const funding = world.funding(100);
		world.spend(funding, txid(50));
		await world.block();
		world.asked();
		world.answer = (): undefined => undefined;
		await world.block();
		await world.minute();
		await world.minute();
		expect(world.asked()).to.deep.equal([txid(50), txid(50), txid(50)]);
		world.answer = undefined;
		await world.minute();
		expect(world.found).to.have.length(2);
	});

	it('asks once more at the next turn where one of a message had no answer', async () => {
		const world = new World();
		world.funding(60);
		const silent = new Set([txid(41), txid(7)]);
		world.answer = (id): SearchAnswer => (silent.has(id) ? undefined : null);
		await world.block();
		expect(world.asked()).to.have.length(60);
		await world.minute();
		expect(world.asked()).to.deep.equal([txid(41), txid(7)]);
		// Not again before the next round.
		await world.minute();
		expect(world.asked()).to.deep.equal([]);
		await world.block();
		expect(world.asked()).to.have.length(60);
	});

	it('takes bytes that are no spend of the funding for no answer', async () => {
		const world = new World();
		const funding = world.funding(30);
		world.has.set(txid(4), Buffer.from('another transaction'));
		await world.block();
		world.asked();
		expect(world.search.foundFor(funding)).to.equal(undefined);
		await world.minute();
		expect(world.asked()).to.deep.equal([txid(4)]);
		expect(world.found).to.deep.equal([]);
	});

	it('ends the turn at a message without any answer, and goes on there', async () => {
		const world = new World(() => 0);
		world.funding(1000);
		const take = world.take;
		let messages = 0;
		world.take = async (ids): Promise<SearchAnswer[]> => {
			if (++messages === 3) throw new Error('Timed out');
			return take(ids);
		};
		await world.block();
		expect(world.messages).to.have.length(3);
		const missed = world.messages[2];
		world.asked();
		await world.minute();
		expect(world.messages[0]).to.deep.equal(missed);
		expect(world.asked()).to.have.length(SEARCH_TURN);
		expect(world.failures).to.deep.equal([]);
	});

	it('goes on with those that the server was not asked for', async () => {
		const world = new World(() => 0);
		world.funding(100, [txid(9000), txid(9001)]);
		const got: string[] = [];
		// A server for which three at a time are enough.
		world.take = async (ids): Promise<SearchAnswer[]> => {
			got.push(...ids.slice(0, 3));
			return ids.slice(0, 3).map(() => null);
		};
		await world.block();
		expect(world.messages).to.have.length(1);
		for (let i = 0; i < 33; i++) await world.minute();
		expect(got).to.have.length(102);
		expect(new Set(got).size).to.equal(102);
	});

	it('hears no answer that comes after one of the funding itself', async () => {
		const world = new World();
		const funding = world.funding(10);
		world.spend(funding, txid(5));
		let answer: () => void = () => undefined;
		const take = world.take;
		world.take = async (ids): Promise<SearchAnswer[]> => {
			await new Promise<void>((done) => (answer = done));
			return take(ids);
		};
		await world.block();
		expect(world.messages).to.have.length(1);
		world.search.answered(funding);
		answer();
		await settled();
		expect(world.found).to.deep.equal([]);
	});

	it('ends with the watch, and with the watcher', async () => {
		const world = new World();
		const funding = world.funding(1000);
		await world.block();
		funding.watched = false;
		world.asked();
		await world.block();
		expect(world.asked()).to.deep.equal([]);

		funding.watched = true;
		await world.checks();
		let answer: () => void = () => undefined;
		const take = world.take;
		world.take = async (ids): Promise<SearchAnswer[]> => {
			await new Promise<void>((done) => (answer = done));
			return take(ids);
		};
		world.spend(funding, txid(999));
		await world.block();
		expect(world.asked()).to.have.length(SEARCH_MESSAGE);
		world.search.stop();
		answer();
		for (let i = 0; i < 5; i++) await settled();
		expect(world.asked()).to.deep.equal([]);
		expect(world.found).to.deep.equal([]);

		// A watcher that starts again searches again.
		world.take = take;
		await world.checks();
		await world.block();
		expect(world.found).to.deep.equal([[funding.name, txid(999)]]);
	});

	it('reads the likeliest once a block and the list once a round', async () => {
		const world = new World();
		world.funding(980, [txid(9000)]);
		await world.block();
		for (let i = 0; i < 3; i++) await world.minute();
		expect(world.reads).to.deep.equal({ likely: 1, rounds: 1 });
		await world.block();
		expect(world.reads).to.deep.equal({ likely: 2, rounds: 1 });
		await world.block();
		expect(world.reads).to.deep.equal({ likely: 3, rounds: 2 });
	});
});
