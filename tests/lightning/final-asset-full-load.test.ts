/**
 * Under mainnet's rules a wallet refuses a round of the peer that would leave
 * more than 8 of the peer's payments open on an asset channel. Two wallets
 * under these rules never meet that: each counts its own payments before it
 * offers one, those that still wait for a round included. Here each has 8 open,
 * then payments come and end in an order that a seed gives, with rounds that
 * cross, cuts, restarts and stops between any two messages.
 */
import { expect } from 'chai';
import { decodeAssetOpenFrame } from '../../src/lightning/message/asset-open';
import {
	PaymentStatus,
	type AuxiliaryPaymentError
} from '../../src/lightning/node/types';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import {
	internals,
	payInvoice,
	profileNodePair,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { ASSET, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch } from './helpers/channel-type-pairs';
import { customPayload } from './helpers/conversion-managers';
import { curveOnce } from './helpers/curve-once';
import { records } from './helpers/final-network';

const MOST = 8;
const STEPS = 200;

/** Numbers from 0 to 1 that `seed` alone decides (mulberry32). */
const numbers = (seed: number) => (): number => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

describe("Mainnet's rules: two wallets with as many payments as each may offer", function () {
	this.timeout(240_000);
	withAssetOpens();
	const s = scratch('final-asset-full-load-');
	let world: IProfileNodePair | undefined;
	afterEach(() => {
		world?.close();
		world = undefined;
		s.release();
	});

	/** The heights at which both sides asked for a round of their own. */
	const crossed = (w: IProfileNodePair): number => {
		const asked = new Map<string, Set<number>>();
		for (const { from, name, payload } of w.p.link.sent) {
			if (name !== 'asset_update') continue;
			const { frame } = customPayload(payload);
			if (decodeAssetOpenFrame(frame.subarray(40)).phase !== 'layout') continue;
			const height = frame.subarray(32, 40).toString('hex');
			asked.set(height, (asked.get(height) ?? new Set()).add(from));
		}
		return [...asked.values()].filter(({ size }) => size === 2).length;
	};

	const run = async (seed: number): Promise<void> => {
		const w = (world = await profileNodePair(s, {
			generation: 6,
			// One host asks for more than the rules let it have.
			auxiliary: { maxHtlcs: 12 },
			receiverAuxiliary: { maxHtlcs: undefined },
			afterTypePair: ({ devices }) => {
				for (const { store } of devices) records().turnOnMainnetRules(store);
			}
		}));
		const next = numbers(seed);
		const below = (n: number): number => Math.floor(next() * n);
		const { link, managers, nodeIds } = w.p;
		const sides = [w.sender, w.receiver];
		const paid: { from: number; hash: Buffer }[] = [];
		const statusOf = ({ from, hash }: (typeof paid)[number]): string =>
			internals(sides[from].node).payments.get(hash.toString('hex'))!.status;
		const open = (): typeof paid =>
			paid.filter((x) => statusOf(x) === PaymentStatus.PENDING);
		let atLimit = 0;
		/** Whether `from` may offer one more. */
		const pay = (from: number): boolean => {
			const [sender, receiver] = [sides[from], sides[1 - from]];
			const invoice = receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'load',
				hold: true
			});
			try {
				payInvoice({ ...w, sender, receiver }, invoice, {
					allocations: [{ assetId: ASSET, units: 1n }]
				});
			} catch (error) {
				const { code } = error as AuxiliaryPaymentError;
				if (code !== 'ASSET_HTLC_LIMIT_REACHED') throw error;
				atLimit++;
				return false;
			}
			paid.push({ from, hash: invoice.paymentHash });
			return true;
		};
		/** Both offer as many as they may. */
		const fill = async (): Promise<void> => {
			for (const from of [0, 1]) while (pay(from));
			await w.settle();
			expect(open().length).to.equal(2 * MOST);
		};
		/** The payee ends one that it holds. */
		const end = (
			{ from, hash }: (typeof paid)[number],
			settles: boolean
		): void => {
			const { node } = sides[1 - from];
			try {
				if (settles) node.settleHeldHtlc(hash);
				else node.cancelHoldInvoice(hash);
			} catch (error) {
				// While the channel takes no fulfil, it stays held.
				if (!String(error).includes('the parts stay held')) throw error;
			}
		};
		await fill();
		for (let step = 0; step < STEPS; step++) {
			const what = next();
			if (!link.connected && what < 0.2) {
				link.connected = true;
				managers.forEach((m, i) => m.handlePeerReconnected(nodeIds[1 - i]));
			} else if (what < 0.4) pay(below(2));
			else if (what < 0.6 && open().length)
				end(open()[below(open().length)], next() < 0.7);
			else if (what < 0.64) {
				// What was on its way is lost with the link.
				link.lose();
				const side = below(2) as 0 | 1;
				if (what < 0.62) w.cut();
				else if (what < 0.63) await w.restart(side, { connect: false });
				else await w.crash(side, { connect: false });
			} else if (what < 0.66 && link.connected) await w.block();
			else await link.flush(1 + below(12));
		}
		await w.reconnect();
		// What was held while the link was down is dispatched at a block.
		await w.block();
		await fill();
		for (let n = 0; open().length && n < 20; n++) {
			for (const x of open()) end(x, true);
			await w.block();
		}
		expect(open()).to.deep.equal([]);
		expect(
			paid.filter((x) => statusOf(x) === PaymentStatus.COMPLETED).length
		).to.be.above(2 * MOST);
		expect(atLimit).to.be.above(10);
		expect(crossed(w)).to.be.above(5);
		for (const { side, store } of sides) {
			const { records: journal } = store.readAssetSpliceJournal<{
				kind: string;
			}>(w.p.id);
			expect(journal.map(({ kind }) => kind)).to.not.include(
				'asset-update-refused'
			);
			expect(
				[...w.nodeErrors[side], ...w.managerErrors[side]].filter((e) =>
					e.includes('refused')
				)
			).to.deep.equal([]);
			expect(
				w.logs[side].filter((l) => l.action === 'refused_over_limit')
			).to.deep.equal([]);
			for (const { htlcs } of assetUpdateHistory(store, w.p.id).states.values())
				for (const by of ['local', 'peer'])
					expect(htlcs.filter((h) => h.offeredBy === by).length).to.be.at.most(
						MOST
					);
		}
	};

	for (const seed of [1, 2, 3])
		it(`never refuses the other's round, in the order of seed ${seed}`, () =>
			withPaymentsSwitch(() => curveOnce(() => run(seed))));
});
