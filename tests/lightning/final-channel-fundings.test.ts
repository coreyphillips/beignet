/**
 * The fundings that a final channel's row names. An app tells the channel's
 * own transactions from payments by `fundingTxid` and `previousFundingTxids`
 * (issue #1060), and what has locked by `lockedFundingTxids` (issue #1899).
 *
 * A switch between bitcoin and an asset starts an era of its own. The row
 * named the splices of the current asset era alone, so after a switch the
 * wallet's own opening was a payment to somebody.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { ChannelState } from '../../src/lightning/channel/types';
import {
	finalBranchReaders,
	type IFinalChannelFunding
} from '../../src/lightning/storage/final-branch-readers';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { startFunding } from './helpers/conversion-funding';
import {
	adoptBoth,
	assetEraSplice,
	convertAgain,
	eraSplice,
	lockRun,
	lockRunOf,
	lockSide,
	remine,
	restartOver,
	settleLong,
	splicedPlainPair
} from './helpers/conversion-lock';
import { conversionInit, STUB_COIN } from './helpers/conversion-managers';
import {
	channelOf,
	openPlainChannel,
	readyChannel,
	type ILiveNodes
} from './helpers/final-life';

/** What a row says of the channel's fundings. */
const fundingsIn = (m: ChannelManager, id: Buffer): Record<string, unknown> => {
	const [row] = m.finalOpeningInfo(id);
	return {
		now: row.fundingTxid,
		before: row.previousFundingTxids,
		locked: row.lockedFundingTxids
	};
};
/** The row of a channel that ran on `txids`, one after the other, and locked each. */
const ranOn = (...txids: string[]): Record<string, unknown> => ({
	now: txids.at(-1),
	before: txids.length > 1 ? txids.slice(0, -1) : undefined,
	locked: txids
});

describe('The fundings of a final channel', function () {
	this.timeout(180_000);
	let s: Scratch;
	const lives: ILiveNodes[] = [];
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-fundings-');
	});
	afterEach((): void => {
		STUB_COIN.salt = '';
		for (const live of lives.splice(0)) live.close();
		s.release();
	});

	it('are its opening alone while it has neither switched nor spliced, locked once both sides are ready', async () => {
		const live = await openPlainChannel(s);
		lives.push(live);
		const id = Buffer.from(channelOf(live), 'hex');
		const opening = Transaction.fromHex(
			live.wallets[0].store.loadFinalOpening(channelOf(live))!.fundingTxHex
		).getId();
		const rows = (): Record<string, unknown>[] =>
			live.nodes.map(({ node }) => fundingsIn(node.getChannelManager(), id));
		const opened = { now: opening, before: undefined, locked: undefined };
		expect(rows()).to.deep.equal([opened, opened]);
		await readyChannel(live);
		expect(rows()).to.deep.equal([ranOn(opening), ranOn(opening)]);
		live.restart(0);
		expect(live.nodes[0].node.listChannels()[0].state).to.equal(
			ChannelState.AWAITING_FUNDING_CONFIRMED
		);
		expect(rows()).to.deep.equal([ranOn(opening), ranOn(opening)]);
	});

	it('are all named, the oldest first, through splices and switches, a restart and a close', async () => {
		const { p, opening, child } = await splicedPlainPair(s);
		const ran = [opening, child.getId()];
		const expectBoth = (at: string): void => {
			for (const i of [0, 1])
				expect(
					fundingsIn(p.managers[i], p.channelId),
					'side ' + i + ' ' + at
				).to.deep.equal(ranOn(...ran));
		};
		expectBoth('after a splice of its opening');

		await startFunding(p);
		const r = await lockRunOf(p);
		expectBoth('before its switch to an asset locks');
		await adoptBoth(r);
		ran.push(r.cand);
		expectBoth('with an asset');
		for (const label of ['first', 'second']) {
			ran.push((await assetEraSplice(r, label)).txid);
			expectBoth('after the ' + label + ' splice with an asset');
		}

		const { r2 } = await convertAgain(r, ' back');
		await adoptBoth(r2);
		ran.push(r2.cand);
		expectBoth('back to bitcoin');
		const heights: [string, number][] = [];
		for (const label of ['third', 'fourth']) {
			const splice = await eraSplice(r2, label);
			ran.push(splice.txid);
			heights.push([splice.txid, splice.height!]);
			expectBoth('after the ' + label + ' splice, in bitcoin again');
		}

		await restartOver(r2, heights.slice(-1));
		expectBoth('after a restart');
		// The forwards read the row for each payment: what lies behind a
		// funding never changes, so it is read once.
		let reads = 0;
		for (const store of p.stores) {
			const readers = finalBranchReaders(store)!;
			const { finalChannelFundings } = readers;
			readers.finalChannelFundings = (id): IFinalChannelFunding[] => {
				reads++;
				return finalChannelFundings(id);
			};
		}
		expectBoth('at the next listing');
		expect(reads).to.equal(0);

		for (const [i, m] of p.managers.entries())
			m.setMonitorDestinationScript(
				Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, i + 1)])
			);
		expect(
			p.managers[0].initiateShutdown(
				p.channelId,
				Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, 1)])
			)
		).to.include({ ok: true });
		await settleLong(p);
		expect(
			p.managers.map((m) => m.finalOpeningInfo(p.channelId)[0].state)
		).to.deep.equal([ChannelState.CLOSED, ChannelState.CLOSED]);
		expectBoth('once closed');
	});

	it('leave the channel on the list when they cannot be read, and are named again at the next read', async () => {
		const { p, opening, child } = await splicedPlainPair(s);
		const readers = finalBranchReaders(p.stores[0])!;
		const { finalChannelFundings } = readers;
		p.crash(0, {
			afterCrash: (): void => {
				readers.finalChannelFundings = (): never => {
					throw new Error('planted');
				};
			}
		});
		expect(fundingsIn(p.managers[0], p.channelId)).to.deep.equal(
			ranOn(child.getId())
		);
		readers.finalChannelFundings = finalChannelFundings;
		expect(fundingsIn(p.managers[0], p.channelId)).to.deep.equal(
			ranOn(opening, child.getId())
		);
	});

	it('keep a switch that the chain took back, on which the channel is held', async () => {
		const r = await lockRun(s, 'asset');
		await adoptBoth(r);
		const manager = r.p.managers[r.K];
		const ran = ranOn(r.parent, r.cand);
		expect(fundingsIn(manager, r.p.channelId)).to.deep.equal(ran);
		remine(r);
		expect(await lockSide(r, r.K)).to.equal('ok');
		expect(manager.finalOpeningInfo(r.p.channelId)[0].state).to.equal(
			ChannelState.ERRORED
		);
		expect(fundingsIn(manager, r.p.channelId)).to.deep.equal(ran);
	});
});
