/**
 * #2187 Step 6c2, contract section 10 with v1.1: the conversion's two
 * preconditions (section 3), on K1's pair of managers at generation 6
 * (asset-payments-close-managers.test.ts) and on 5b2's forward world.
 * - G3 (guard, green at base; control C1): the switch off: the hold, where
 *   it exists, answers undefined with no head or journal read; a start
 *   goes as at base.
 * - C1 (v1.1 MUST-1): a fee round standing (the acceptor's layout_ack
 *   held, probe 6c2-3): the start refused T5; the round released and
 *   settled: started.
 * - C2: the owed read answering true for the channel: the opener's start
 *   refused T6, and with the acceptor's own read true the acceptor's
 *   assess refuses it too (after the opener's start is taken), ending the
 *   attempt; both false: started.
 * - C3: the node's owed read across B: D fulfils, B's upstream fulfil
 *   refused by ch1: true for ch2 and false for ch1; the fulfil admitted at
 *   a block: false.
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { decodeCustomMessage } from '../../src/lightning/message/custom';
import { scratch } from './helpers/channel-type-pairs';
import {
	agreeOnTerms,
	conversionPair,
	startConversion,
	track,
	type IConversionPair,
	type IWireMessage
} from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	PHASE,
	preimageOf,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { TWO, acrossWorld } from './helpers/asset-payments-forward-across';
import {
	T5,
	T6,
	holdAnswers,
	owe,
	owedOf
} from './helpers/asset-payments-refusals';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function declare(p: IConversionPair): void {
	for (const h of p.dualFunding)
		(
			h as unknown as { assetSplicePaymentsVersion?: number }
		).assetSplicePaymentsVersion = 1;
}
const phaseOf = (m: IWireMessage): number | undefined =>
	m.name === 'asset_update'
		? decodeCustomMessage(m.payload).payload[41]
		: undefined;
/** Start a conversion from the opener; its error, if any. */
async function start(p: IConversionPair): Promise<string | undefined> {
	agreeOnTerms(p);
	const t = track(
		startConversion(p.managers[p.opener], p.channelId, {
			reference: Buffer.alloc(8, 3)
		})
	);
	await settleLong(p);
	await t.done;
	return t.error;
}
/** The store's head and journal reads from now on. */
function readsOf(store: SqliteStorage): { count: number } {
	const reads = { count: 0 };
	const own = store as unknown as Record<string, (...a: unknown[]) => unknown>;
	for (const name of [
		'assetSpliceUpdateHead',
		'readAssetSpliceJournal',
		'readAssetSpliceJournalAfter'
	]) {
		const was = own[name].bind(store);
		own[name] = (...a: unknown[]): unknown => {
			reads.count++;
			return was(...a);
		};
	}
	return reads;
}
/** K1's fee round, standing: the acceptor's layout_ack held. */
async function standingRound(p: IConversionPair): Promise<void> {
	const A = (1 - p.opener) as 0 | 1;
	p.link.hold((m) => m.from === A && phaseOf(m) === PHASE.layout_ack, true);
	await p.managers[p.opener].startAssetSpliceUpdate(p.channelId, [
		{ kind: 'fee', feeratePerKw: 300 }
	]);
	await settleLong(p);
}

describe('Routed asset payments: the conversion waits for a standing round and an owed upstream resolution (#2187 Step 6c2, section 10 with v1.1, G3, C1 to C3)', function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-conversion-owed-');
	afterEach(() => s.release());

	it('G3 (guard, green at base; control C1). the switch off: the hold, where it exists, answers undefined with no head or journal read; a start goes as at base', async () => {
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// builds its world with the switch off itself, as at the base.
		await withPaymentsSwitchOff(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [6, 6],
				payments: true
			});
			declare(p);
			const O = p.opener;
			const m = p.managers[O] as Any;
			const reads = readsOf(p.stores[O]);
			if (typeof m.conversionPaymentsHold === 'function')
				expect(m.conversionPaymentsHold(p.id)).to.equal(undefined);
			expect(reads.count).to.equal(0);
			expect(await start(p)).to.equal(undefined);
		});
	});

	it('C1 (v1.1 MUST-1). a fee round standing: the start refused T5; released and settled: started', async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [6, 6],
				payments: true
			});
			declare(p);
			await standingRound(p);
			expect(await start(p)).to.equal(T5);
			p.link.release();
			await settleLong(p);
			expect(await start(p)).to.equal(undefined);
		});
	});

	it("C2. the owed read true: the opener's start refused T6; the acceptor's own read true: its assess refuses T6; both false: started", async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', {
				generations: [6, 6],
				payments: true
			});
			declare(p);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			owe(p.managers[O], (id) => id === p.id);
			owe(p.managers[A], () => false);
			expect(await start(p)).to.equal(T6);
			// The acceptor's own read: its assess refuses after the opener's
			// start is taken; the attempt ends, so the next start is taken.
			owe(p.managers[O], () => false);
			owe(p.managers[A], (id) => id === p.id);
			const answers = holdAnswers(p.managers[A]);
			expect(await start(p)).to.equal(undefined);
			expect(answers).to.deep.equal([T6]);
			owe(p.managers[A], () => false);
			expect(await start(p)).to.equal(undefined);
			expect(answers.slice(1).every((a) => a === undefined)).to.equal(true);
		});
	});

	it("C3. the node's owed read: D fulfils and B's upstream fulfil is refused: true for ch2, false for ch1; admitted at a block: false", async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 5 });
			const ch1 = w.p.channelId;
			const m = w.B.manager as Any;
			const fulfill = m.fulfillHtlc.bind(m);
			let refusing = true;
			m.fulfillHtlc = (id: Buffer, ...a: unknown[]): unknown =>
				refusing && Buffer.isBuffer(id) && id.equals(ch1)
					? { ok: false, actions: [], error: 'refused by the test' }
					: fulfill(id, ...a);
			const preimage = preimageOf(81);
			const k = w.second.nextId();
			w.cAdd({ scid: w.second.alias(), preimage, allocations: TWO });
			await w.settle();
			expect(w.links()).to.have.length(1);
			const owed = owedOf(w.B.manager);
			expect(owed(w.second.id), 'before the fulfil').to.equal(true);
			expect(w.second.fulfil(k, preimage).ok).to.equal(true);
			await w.settle();
			expect(w.links(), 'the link kept').to.have.length(1);
			expect(owed(w.second.id), 'ch2').to.equal(true);
			expect(owed(w.p.id), 'ch1').to.equal(false);
			refusing = false;
			await w.block();
			await w.settle();
			expect(w.links()).to.deep.equal([]);
			expect(owed(w.second.id), 'settled upstream').to.equal(false);
			w.close();
		});
	});
});
