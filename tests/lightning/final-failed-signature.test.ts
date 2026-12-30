/**
 * An update of a plain final channel that is stored, and whose signature then
 * fails, as on a file that is busy for a moment. The other side has to know of
 * the update all the same: the next signature covers it.
 */
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	expectAgreed,
	offer,
	payBothWays,
	ratedPair,
	type IRatedPair
} from './helpers/final-rates';

const ROLES = ['opener', 'acceptor'] as const;

describe('An update whose signature fails', function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-failed-signature-');
	});
	afterEach((): void => s.release());

	/** Side i offers a payment and cannot sign for it, this once. */
	async function offerUnsigned(p: IRatedPair, i: 0 | 1): Promise<void> {
		const store = p.stores[i] as Partial<IRatedPair['stores'][0]>;
		let failed = false;
		store.signFinalUpdateCommitmentBatch = (): never => {
			failed = true;
			delete store.signFinalUpdateCommitmentBatch;
			throw new Error('database is locked');
		};
		expect(offer(p, i).error, 'the caller keeps its record').to.equal(
			undefined
		);
		expect(failed).to.equal(true);
		await p.settle();
		expect(
			p.stores[i].loadFinalUpdateStatus(p.id)!.pending!.direction
		).to.equal('local');
	}
	async function goesOn(p: IRatedPair, payments: number): Promise<void> {
		await settleLong(p);
		expect(p.broadcasts, 'nothing is closed').to.deep.equal([[], []]);
		expectAgreed(p, 253, payments);
		await payBothWays(p);
	}

	for (const role of ROLES) {
		for (const next of ['same', 'other'] as const)
			it(`of the ${role} is signed for with the next payment of the ${next} side`, async () => {
				const p = await ratedPair(s);
				await offerUnsigned(p, p[role]);
				const from = next === 'same' ? p[role] : ((1 - p[role]) as 0 | 1);
				expect(offer(p, from).error).to.equal(undefined);
				await goesOn(p, 2);
			});

		for (const stopped of ['same', 'other'] as const)
			it(`of the ${role} is made again after a stop of the ${stopped} side`, async () => {
				const p = await ratedPair(s);
				await offerUnsigned(p, p[role]);
				p.crash(stopped === 'same' ? p[role] : ((1 - p[role]) as 0 | 1), {
					reopen: true
				});
				await p.reconnect();
				await goesOn(p, 1);
			});
	}
});
