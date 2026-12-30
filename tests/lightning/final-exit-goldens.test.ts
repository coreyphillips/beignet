/**
 * What a regtest wallet that did not ask for mainnet's rules sends for a
 * final channel that ends, and when: the same bytes at the same heights as
 * before those rules sent an exit again and raised its claims. The goldens
 * (fixtures/final-exit-goldens.json) were captured from this file on the
 * engine before that: CAPTURE_FINAL_EXIT_GOLDENS=1 captures them again.
 *
 * One rule is for every final wallet, and its scene is named here: a deadline
 * that passed while the wallet was away is acted on within a minute of the
 * start, and not at the next block.
 */
import fs from 'fs';
import path from 'path';
import { expect } from 'chai';
import { sha256 } from '../../src/lightning/crypto/provider';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	exitWorld,
	type ExitWorld,
	type IExitEvent,
	type IOpenPayment
} from './helpers/final-exit-world';
import { repeatable } from './helpers/final-life';

const FILE = path.join(__dirname, 'fixtures', 'final-exit-goldens.json');

/** One line for each send and each word to the application. */
const lineOf = ({ height, what, said, tx, fee }: IExitEvent): string =>
	`${height} ${what}: ${said}` +
	(tx
		? ` | ${tx.virtualSize()} vB, ${fee ?? '?'} sat, ${sha256(
				tx.toBuffer()
		  ).toString('hex')}`
		: '');

const RATES = [1, 1, 50, 50, 300, 300, 2];
const PAYMENTS: readonly IOpenPayment[] = [
	{ sat: 15_000, expiry: 180 },
	{ received: true, sat: 20_000, expiry: 240 }
];
const UNFUNDED = "an opening's funding that the server refuses for 14 blocks";
const FLOOR = 'min relay fee not met, 393 < 3930';

/** A commitment in a block, while the estimate rises and falls again. */
const claimed =
	(which: 'ours' | 'peers' | 'peersOld') =>
	async (w: ExitWorld): Promise<void> => {
		await w.start();
		await w.mine(w[which]);
		for (const rate of RATES) {
			w.estimate.satPerVbyte = rate;
			await w.block();
		}
		await w.mine();
		// The delayed outputs come due.
		w.chain.height += 143;
		await w.block(2);
		await w.mine();
		await w.block();
	};

const AWAY = 'a deadline that passed while the wallet was away';

/** The server refuses `names` for 14 blocks and then takes them. */
const refusedFor14 = async (
	w: ExitWorld,
	...names: string[]
): Promise<void> => {
	const refused = w.known
		.filter(([name]) => names.includes(name))
		.map(([, tx]) => tx.getId());
	w.refuse = (tx): string | undefined =>
		refused.includes(tx.getId()) ? FLOOR : undefined;
	await w.start();
	await w.block(14);
	w.refuse = undefined;
	await w.block(2);
};

const SCENES: Record<string, (w: ExitWorld) => Promise<void>> = {
	[AWAY]: async (w): Promise<void> => {
		await w.start();
		await w.minute();
		await w.block(2);
	},
	'an exit that the server refuses for 14 blocks': async (w) => {
		await w.start();
		w.refuse = (tx): string | undefined =>
			tx.getId() === w.ours.getId() ? FLOOR : undefined;
		await w.block(14);
		w.refuse = undefined;
		await w.block(2);
	},
	'an exit that the server takes and forgets': async (w) => {
		await w.start();
		await w.block();
		w.forget(w.ours.getId());
		await w.block(3);
		await w.reconnect();
	},
	'a close that both signed and the server refuses for 14 blocks': async (
		w
	) => {
		w.closeTogether([2500, 1000]);
		await refusedFor14(w, 'our close', "the peer's close");
	},
	'a splice that the server refuses for 14 blocks': async (w) => {
		await w.splice();
		await refusedFor14(w, 'the splice');
	},
	[UNFUNDED]: (w): Promise<void> => refusedFor14(w, 'the funding'),
	'our commitment in a block': claimed('ours'),
	"the peer's commitment in a block": claimed('peers'),
	"the peer's old commitment in a block": claimed('peersOld')
};

const paymentsOf = (title: string): readonly IOpenPayment[] =>
	/close that both|splice|opening/.test(title) ? [] : PAYMENTS;

describe("A final wallet without mainnet's rules ends its channels as before", function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-exit-goldens-');
	});
	afterEach((): void => s.release());

	for (const [title, scene] of Object.entries(SCENES))
		it(title, async () => {
			const lines = await repeatable('final exit/' + title, async () => {
				const w = exitWorld(s, {
					rules: false,
					payments: paymentsOf(title),
					unfunded: title === UNFUNDED
				});
				await scene(w);
				return w.take().map(lineOf);
			});
			const goldens = fs.existsSync(FILE)
				? (JSON.parse(fs.readFileSync(FILE, 'utf8')) as Record<
						string,
						string[]
				  >)
				: {};
			if (process.env.CAPTURE_FINAL_EXIT_GOLDENS) {
				goldens[title] = lines;
				fs.writeFileSync(FILE, JSON.stringify(goldens, null, '\t') + '\n');
			}
			if (title !== AWAY) {
				expect(lines).to.deep.equal(goldens[title]);
				return;
			}
			// The same exit, at the start's height in place of the next block's.
			const at = goldens[title].findIndex((l): boolean =>
				l.startsWith('201 our commitment: ')
			);
			const now = goldens[title].map((line, i): string =>
				i === at ? line.replace('201', '200') : line
			);
			expect(at, 'the exit in the golden').to.be.greaterThan(-1);
			expect(lines).to.deep.equal(now);
		});
});
