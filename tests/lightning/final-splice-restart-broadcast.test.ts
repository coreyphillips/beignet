/**
 * What a start hands to the chain backend of a plain channel with a splice
 * (#2172): the opening's funding and the splice's until the splice is adopted,
 * and neither after it.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { fundingPair } from './helpers/conversion-funding';
import { STUB_COIN } from './helpers/conversion-managers';
import {
	fundEraSplice,
	settleLong,
	splicedPlainPair
} from './helpers/conversion-lock';
import type { IExitPair } from './helpers/conversion-two-exits';

describe('The fundings a start broadcasts again (#2172)', function () {
	this.timeout(180000);
	const s = scratch('final-splice-restart-broadcast-');
	after(() => s.release());
	afterEach(() => {
		STUB_COIN.salt = '';
	});

	async function startSends(p: IExitPair['p']): Promise<string[]> {
		await p.restart(0);
		const mark = p.broadcasts[0].length;
		p.managers[0].restoreFinalOpeningBroadcasts();
		await settleLong(p);
		return p.broadcasts[0]
			.slice(mark)
			.map((raw) => Transaction.fromBuffer(raw).getId());
	}

	it('sends the opening and a pending splice', async () => {
		const p = await fundingPair(s, 'plain');
		const child = await fundEraSplice({ p }, 'pending');
		expect(await startSends(p)).to.have.members([p.fundingTxid, child.txid]);
	});

	it('sends neither once the splice is adopted', async () => {
		const { p, child, opening } = await splicedPlainPair(s);
		const sent = await startSends(p);
		expect(sent).to.not.include(opening);
		expect(sent).to.not.include(child.getId());
	});
});
