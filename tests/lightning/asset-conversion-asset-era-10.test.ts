/**
 * #2151 Step 5c2b1, contract section 8 with the diff review's MUST-1: a
 * reconnect while an in-era asset splice is adopted and its wallet import
 * is awaited.
 *
 * - X2 (P3 and P4): side 0's host refuses the child's import once, so side
 *   0 holds the bilateral adoption and awaits the import, which side 1 has
 *   made. Side 0's transport still checks its capacity, counting the
 *   channel as negotiating, and its own reconnect and resume report the
 *   unreadable begin instead of throwing. A disconnect and a reconnect then
 *   go through: both
 *   sides send `channel_reestablish`, and side 0's coordinator retries the
 *   import, which now lands, so side 0 adopts the child and a payment
 *   goes. A reconnect handler that throws is reported and skips none of
 *   the others: the final transport still reestablishes.
 */
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { MessageType } from './helpers/conversion-funding';
import { STUB_COIN } from './helpers/conversion-managers';
import {
	adoptBoth,
	convertAgain,
	expectPayment,
	fundAssetEraSplice,
	importedOf,
	lockRun,
	observeAssetChildRefusingImport,
	outcome,
	settleLong,
	type ILockRun
} from './helpers/conversion-lock';

/** The P3 or P4 asset record, adopted. */
async function shape(
	s: Scratch,
	kind: 'P3' | 'P4',
	label: string
): Promise<ILockRun> {
	const r = await lockRun(s, kind === 'P3' ? 'plain' : 'asset');
	await adoptBoth(r);
	if (kind === 'P3') return r;
	const { r2 } = await convertAgain(r, ' ' + label);
	await adoptBoth(r2);
	return r2;
}

/** A disconnect and a reconnect: 'ok' or the reconnect's throw, and the messages each side sent. */
async function reconnect(
	r: ILockRun
): Promise<{ out: string; reestablished: boolean[] }> {
	r.p.disconnect();
	await r.p.settle();
	const mark = r.p.link.sent.length;
	let out = 'ok';
	try {
		await r.p.reconnect();
	} catch (e) {
		out = 'throws: ' + (e instanceof Error ? e.message : String(e));
	}
	for (let k = 0; k < 4; k++) await settleLong(r.p);
	return {
		out,
		reestablished: [0, 1].map((i): boolean =>
			r.p.link.sent
				.slice(mark)
				.some(
					(m): boolean =>
						m.from === i && m.type === MessageType.CHANNEL_REESTABLISH
				)
		)
	};
}

async function reconnectAwaitingImport(
	r: ILockRun,
	label: string
): Promise<void> {
	await expectPayment(r, r.G, label + ' a round in the era');
	const child = await fundAssetEraSplice(r, label);
	const imports = await observeAssetChildRefusingImport(r, child, label);
	const t = (
		r.p.managers[0] as unknown as {
			assetSplice: {
				checkCapacity(): void;
				reconnected(peer: string): void;
				resume(peer: string, id: string): void;
				inbound: Map<string, unknown>;
			};
		}
	).assetSplice;
	expect(
		outcome((): void => t.checkCapacity()),
		label + ": side 0's capacity check goes with the awaited channel"
	).to.equal('ok');
	// Seven other channels' requests: the awaited channel is the eighth
	// attempt, counted as active as `negotiating` reads it.
	const inbound = t.inbound;
	t.inbound = new Map(
		[1, 2, 3, 4, 5, 6, 7].map((n): [string, unknown] => [
			'ff'.repeat(31) + String(n).padStart(2, '0'),
			{ peer: 'x', htlcDeadline: null, deadline: Date.now() + 60000 }
		])
	);
	let full: string;
	try {
		full = outcome((): void => t.checkCapacity());
	} finally {
		t.inbound = inbound;
	}
	expect(
		full,
		label + ": side 0's awaited channel counts toward the transport's cap"
	).to.equal('throws: Too many unfinished asset splice attempts');
	// The transport's own reconnect and resume contain the channel's
	// unreadable begin and report it.
	const peer = r.p.stores[0].loadFinalOpeningSession(r.p.id)!.peer;
	const reports = r.p.errors[0].length;
	expect(
		[
			outcome((): void => t.reconnected(peer)),
			outcome((): void => t.resume(peer, r.p.id))
		],
		label + ": side 0's transport reconnect and resume go"
	).to.deep.equal(['ok', 'ok']);
	expect(
		r.p.errors[0].slice(reports),
		label + ': side 0 reports the awaited import once for each'
	).to.deep.equal([
		'Asset splice adoption is awaiting its wallet proof',
		'Asset splice adoption is awaiting its wallet proof'
	]);
	expect(
		await reconnect(r),
		label + ': the reconnect goes through and both sides reestablish'
	).to.deep.equal({ out: 'ok', reestablished: [true, true] });
	expect(
		{ imports: imports(), imported: importedOf(r, 0).includes(child.txid) },
		label + ": side 0's coordinator retries the import at the reconnect"
	).to.deep.equal({ imports: 2, imported: true });
	await expectPayment(r, r.G, label + ' after the import');
	// A reconnect handler that throws skips none of the others.
	const reconnected = t.reconnected.bind(t);
	t.reconnected = (from: string): void => {
		reconnected(from);
		throw new Error('A reconnect handler failed');
	};
	const errors = r.p.errors[0].length;
	expect(
		await reconnect(r),
		label +
			': with a reconnect handler that throws, both sides still reestablish'
	).to.deep.equal({ out: 'ok', reestablished: [true, true] });
	expect(
		r.p.errors[0].slice(errors),
		label + ": side 0 reports the handler's throw"
	).to.include('A reconnect handler failed');
	t.reconnected = reconnected;
}

describe('Asset splices on a converted channel 10 (#2151 Step 5c2b1, section 8: a reconnect awaiting an import)', function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-era-10-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	for (const kind of ['P3', 'P4'] as const)
		it(
			'X2 (' +
				kind +
				"), diff review MUST-1. side 0's import of an adopted in-era child refused once: its capacity check goes, a reconnect goes through with both sides reestablishing, the coordinator retries and lands the import, and a payment goes; a reconnect handler that throws is reported and skips none of the others",
			async () => {
				await reconnectAwaitingImport(
					await shape(s, kind, 'X2 ' + kind),
					'X2 ' + kind
				);
			}
		);
});
