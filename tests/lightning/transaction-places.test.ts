/**
 * The block of a transaction, on a server that says of a height only whether
 * the block there has it: which heights are asked for, how many at a time, how
 * far down, and what each answer leads to.
 */
import { expect } from 'chai';
import {
	PLACES_A_TURN,
	PLACES_AT_ONCE,
	PLACES_BACK,
	TransactionPlaces,
	type IPlaceHints,
	type PlaceAnswer
} from '../../src/lightning/chain/transaction-places';

const ID = 'ab'.repeat(32);

/** A server with one transaction, and the wallet's tip. */
class Server {
	tip = 900_000;
	/** The height of the block that has it, 0 while none has. */
	at = 0;
	/** How many more messages it answers. */
	answers = Infinity;
	readonly messages: number[][] = [];
	readonly places = new TransactionPlaces(async (txid, heights) => {
		expect(txid).to.equal(ID);
		this.messages.push([...heights]);
		if (this.answers-- <= 0) throw new Error('busy');
		return heights.map((height): PlaceAnswer => {
			if (!this.at) return 'none';
			return height === this.at ? 'here' : 'elsewhere';
		});
	});

	find(hints?: IPlaceHints): Promise<number | null | undefined> {
		return this.places.find(ID, this.tip, hints);
	}

	/** The heights that were asked for since the last call, message by message. */
	asked(): number[][] {
		return this.messages.splice(0);
	}
}

/** `from`, and so many below it. */
const down = (from: number, count: number): number[] =>
	Array.from({ length: count }, (_, i) => from - i);

describe('the block of a transaction on a server that tells only of one height', () => {
	it('is found with one question where it is known, or in the newest block', async () => {
		const server = new Server();
		server.at = server.tip;
		expect(await server.find()).to.equal(server.at);
		expect(server.asked()).to.deep.equal([[server.tip]]);

		const other = new Server();
		other.at = 700_000;
		expect(await other.find({ known: 700_000 })).to.equal(700_000);
		expect(await other.find()).to.equal(700_000);
		expect(other.asked()).to.deep.equal([[700_000], [700_000]]);
	});

	it('is told from one that no block has with one question', async () => {
		const server = new Server();
		expect(await server.find()).to.equal(null);
		expect(await server.find({ known: 700_000 })).to.equal(null);
		expect(server.asked()).to.deep.equal([[server.tip], [700_000]]);
	});

	it('is found 200 blocks deep at the first call, 20 heights at a time from the tip down', async () => {
		const server = new Server();
		server.at = server.tip - 199;
		expect(await server.find()).to.equal(server.at);
		const [first, ...messages] = server.asked();
		expect(first).to.deep.equal([server.tip]);
		expect(messages).to.have.length(11);
		for (const message of messages)
			expect(message).to.have.length(PLACES_AT_ONCE);
		// The server can be a block ahead of the wallet.
		expect(messages.flat()).to.deep.equal(down(server.tip + 1, 220));
		expect(await server.find()).to.equal(server.at);
		expect(server.asked()).to.deep.equal([[server.at]]);
	});

	it('is found in the block after the tip', async () => {
		const server = new Server();
		server.at = server.tip + 1;
		expect(await server.find()).to.equal(server.at);
	});

	it('deeper than one call goes, is found by the next ones, which go on below', async () => {
		const server = new Server();
		server.at = server.tip - 2500;
		const seen = new Set<number>();
		const below = async (): Promise<number[]> => {
			const [first, newest, ...older] = server.asked();
			expect(first).to.deep.equal([server.tip]);
			// The newest go again: a new branch can have it there.
			expect(newest).to.deep.equal(down(server.tip + 1, PLACES_AT_ONCE));
			return older.flat();
		};
		for (const height of [undefined, undefined, server.at]) {
			expect(await server.find()).to.equal(height);
			const older = await below();
			expect(older.length).to.be.at.most(PLACES_A_TURN - PLACES_AT_ONCE);
			if (!height) expect(older).to.have.length(PLACES_A_TURN - PLACES_AT_ONCE);
			for (const at of older) {
				expect(seen.has(at), String(at)).to.equal(false);
				seen.add(at);
			}
			server.tip += 1;
		}
	});

	it('is not looked for below where it can be, nor for longer than a year of blocks', async () => {
		const server = new Server();
		// The server says that a block has it, and it is none of these.
		server.at = 1;
		const since = server.tip - 1500;
		const all: number[] = [];
		for (let i = 0; i < 3; i++) {
			expect(await server.find({ since })).to.equal(undefined);
			const asked = server.asked().flat();
			all.push(...asked);
			if (i === 2) expect(asked).to.have.length(1 + PLACES_AT_ONCE);
		}
		expect(Math.min(...all)).to.equal(since);
		expect(new Set(all)).to.have.property('size', 1502);

		const other = new Server();
		other.at = 1;
		let calls = 0;
		for (let asked = PLACES_A_TURN; asked > 1 + PLACES_AT_ONCE; calls++) {
			expect(await other.find()).to.equal(undefined);
			asked = other.asked().flat().length;
		}
		// Each call asks for 980 that it did not ask for before.
		expect(calls).to.equal(Math.ceil((PLACES_BACK - 20) / 980) + 1);
	});

	it('asks for no block below the first', async () => {
		const server = new Server();
		server.tip = 7;
		server.at = 99;
		for (let i = 0; i < 2; i++) {
			expect(await server.find()).to.equal(undefined);
			expect(server.asked()).to.deep.equal([[7], down(8, 8)]);
		}
	});

	it('is looked for from the tip again once its block has it no more', async () => {
		const server = new Server();
		server.at = server.tip - 3;
		expect(await server.find()).to.equal(server.at);
		server.at += 1;
		expect(await server.find()).to.equal(server.at);
		server.at = 0;
		expect(await server.find()).to.equal(null);
		server.tip += 30;
		server.at = server.tip;
		server.asked();
		expect(await server.find()).to.equal(server.tip);
		expect(server.asked()).to.deep.equal([[server.tip]]);
	});

	it('goes on where a message had no answer', async () => {
		const server = new Server();
		server.at = server.tip - 500;
		server.answers = 6;
		const failed = await server.find().catch((error: Error) => error.message);
		expect(failed).to.equal('busy');
		const before = server.asked().slice(1, -1).flat();
		expect(before).to.deep.equal(down(server.tip + 1, 100));
		server.answers = Infinity;
		expect(await server.find()).to.equal(server.at);
		expect(server.asked()[2]).to.deep.equal(down(server.tip - 99, 20));
	});

	it('leaves no block out when many came since the last call', async () => {
		const server = new Server();
		server.at = 1;
		expect(await server.find()).to.equal(undefined);
		// It was not in a block that the wallet knew, and is in one that came since.
		server.tip += 500;
		server.at = server.tip - 300;
		expect(await server.find()).to.equal(server.at);
	});

	it('is asked for once by two that want it at the same time', async () => {
		const server = new Server();
		server.at = server.tip - 30;
		expect(await Promise.all([server.find(), server.find()])).to.deep.equal([
			server.at,
			server.at
		]);
		expect(server.asked()).to.have.length(3);
	});
});
