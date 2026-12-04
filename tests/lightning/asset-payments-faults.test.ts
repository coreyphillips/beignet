/**
 * #2187 Step 3a, the diff review's MUST-1 and MUST-2: the update
 * transport's failure report and its block step never throw, on the
 * version 1 path with the switch off (helpers/asset-payments-round.ts).
 */
import { expect } from 'chai';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	PHASE,
	fee,
	paymentsWorld,
	type PaymentsWorld
} from './helpers/asset-payments-round';

/** Unhandled rejections while `fn` runs, in place of mocha's handler. */
async function unhandled(fn: () => Promise<void>): Promise<string[]> {
	const seen: string[] = [];
	const saved = process.listeners('unhandledRejection');
	process.removeAllListeners('unhandledRejection');
	const h = (reason: unknown): void => {
		seen.push(String(reason));
	};
	process.on('unhandledRejection', h);
	try {
		await fn();
		await new Promise<void>((r): void => {
			setTimeout(r, 200);
		});
	} finally {
		process.removeListener('unhandledRejection', h);
		for (const l of saved)
			process.on('unhandledRejection', l as (...a: unknown[]) => void);
	}
	return seen;
}

/** The opener's fee round whose layout_ack is lost: its session waits. */
async function waiting(): Promise<PaymentsWorld> {
	const w = await paymentsWorld({ payments: [false, false] });
	w.dropPhases(1);
	expect(await w.start(0, [fee(400)])).to.equal('resolved');
	await w.drain();
	return w;
}

describe('#2187 Step 3a diff review: a failing step and a block never throw out of the transport', function () {
	this.timeout(60000);
	let w: PaymentsWorld | undefined;
	afterEach((): void => {
		w?.close();
		w = undefined;
	});

	it('a step that fails with a live session and an unreadable history is reported, never an unhandled rejection', async (): Promise<void> => {
		w = await waiting();
		const ack = w.sent.find(
			(m): boolean => m.from === 1 && m.phase === PHASE.layout_ack
		)!;
		const store: SqliteStorage = w.store(0);
		for (const digest of ['aa', 'bb'])
			store.appendAssetSpliceEvent(w.id, store.readAssetSpliceJournal(w.id), {
				kind: 'asset-update-stage',
				id: w.id,
				digest: digest.repeat(32),
				height: '7',
				stage: 'local-shares',
				bytes: 'ab'
			});
		const seen = await unhandled(async (): Promise<void> => {
			w!.inject(1, ack.payload!);
			await w!.drain();
		});
		expect(seen).to.deep.equal([]);
		expect(w.errors[0]).to.deep.equal([
			'Error: Inconsistent original asset update journal'
		]);
	});

	it("a block reports one channel's throwing callback and returns", async (): Promise<void> => {
		w = await waiting();
		(w.sides[0] as unknown as { channel: () => never }).channel = (): never => {
			throw new Error('This channel cannot be read');
		};
		expect((): void => w!.block(0)).to.not.throw();
		expect(w.errors[0]).to.deep.equal(['Error: This channel cannot be read']);
	});
});
