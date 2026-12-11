/**
 * #2187 Step 6d, contract section 11 with v1.1: the drained stop's read
 * (1.1 and 1.2 with v1.1 MUST-1 to MUST-3), the acceptor's own record,
 * the faults and the guards, over 4b's `profileNodePair` (the reads are
 * LN's `assetPaymentsDrain`, reached through helpers/asset-payments-drain.ts).
 *
 * - D5c (6, pin, diff review NOTE-3; control D5): S's own refused record
 *   at the next height with the link cut: `move`'s fee round start
 *   rejects (the peer offline) and wrote no record, so T1 is reported
 *   once and the next read starts it again; after the reconnect the next
 *   read's round commits. A fee round that formed, that R's host
 *   refused and whose start then rejected (stubbed after the real start)
 *   is not started again at its height.
 * - D6 (6): the acceptor's own refused record at the next height (the
 *   opener's host refuses its fulfil round): CM's read answers
 *   `own: 'acceptor'`, and the acceptor holds `['outbox']`, not
 *   `roundInProgress`, while its info still reads a round in progress
 *   (the earlier build's next start replaces that record). Once the
 *   refusal lifts and the fulfil commits, it holds `['reconnect']` (a
 *   round since its last resume), and the opener's read has no `own`.
 * - D1f (5 and 6, diff review MUST-1, with the revocation replay fixed):
 *   R's revocation of S's fee round lost, then a drain with `move`
 *   and a reconnect. S's replay takes R's revocation, but R's resume found
 *   S asking for it, so R still holds `['reconnect']` and recycles S once
 *   more; after that second reconnect both read `[]`, with no further
 *   recycle.
 * - D9 (5): the node's info read stubbed to throw for the channel: the
 *   channel holds exactly `['unreadable']`; CM's drain read stubbed to
 *   throw: the same; neither stub, no `unreadable`.
 * - D9b (6, v1.1 MUST-2): CM's `finalAliases` stubbed to throw: the read
 *   is exactly one entry, the zero id with `['unreadable']`, never `[]`,
 *   with `move` too.
 * - G2 (6) (guard; control D9's world with the version): a hold
 *   invoice's HTLC held on both sides, then both hosts lose
 *   `assetSplicePaymentsVersion` (read live): both reads `[]`, with
 *   `move` no recycle. Red at the base by its member only (the read is
 *   reached through `assetPaymentsDrain` alone).
 * - G3 (5) (guard; control D9): a node whose only final channel is plain,
 *   with the switch on and a host declaring version 1: the read is `[]`
 *   and CM's drain read is never called. Red at the base by its member
 *   only.
 *
 * The closing channel (D7) and the forward in flight (D8) are in
 * `asset-payments-drain-4.test.ts`. Texts are literals. Mutants are listed
 * in the worker's mutants log (the worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { mnemonicToSeedSync } from 'bip39';
import { join } from 'path';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { bip32RootFromSeed } from '../../src/lightning/keys/wallet-keys';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { FIT_TERMS, scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	internals,
	payInvoice,
	profileNodePair,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { refuseFulfilsOf } from './helpers/asset-payments-chain';
import {
	completeRecoveryHost,
	finalTestNode,
	type IFinalTestNode
} from './helpers/asset-conversion-node';
import { generateFinalGeneration } from './helpers/final-generation';
import { boundParticipant } from './helpers/final-opening-signing';
import { fundReadyPair } from './helpers/final-update-pair';
import {
	T1_DRAIN,
	countDrainReads,
	countRecycles,
	drainOf,
	drainReadOf,
	holdsOf,
	recycled,
	updatesOf,
	ZERO_ID
} from './helpers/asset-payments-drain';

type Any = Record<string, unknown>;

/** The fields of a channel's info that the drain reads, for a control. */
function infoOf(
	node: IProfileNodePair['sender']['node'],
	id: Buffer
): Record<string, unknown> {
	const i = node.getAuxiliaryChannelInfo(id) as
		| (Any & { htlcs?: unknown[] })
		| undefined;
	return {
		htlcs: i?.htlcs?.length ?? 0,
		outbox: i?.outbox,
		roundInProgress: i?.roundInProgress
	};
}

/**
 * R's host refuses the next round that carries a change of each kind set
 * true, once a kind (as D5's `refuseAddOnce`).
 */
function refuseOnce(w: IProfileNodePair): Record<string, boolean> {
	const host = w.p.dualFunding[w.receiver.side] as unknown as {
		checkAssetUpdate?: (round: { changes: { kind: string }[] }) => unknown;
	};
	const was = host.checkAssetUpdate;
	const refusing: Record<string, boolean> = {};
	host.checkAssetUpdate = (round: { changes: { kind: string }[] }): unknown => {
		const kind = round.changes.find((c): boolean => refusing[c.kind])?.kind;
		if (kind) {
			refusing[kind] = false;
			throw new Error('No units');
		}
		return was?.(round);
	};
	return refusing;
}

/**
 * The calls of a side's update transport `start`, passed through; with
 * `after` set, a start rejects with that text once the real one settles,
 * as a start that formed a round and then failed.
 */
function countStarts(m: ChannelManager): { calls: number; after?: string } {
	const t = updatesOf(m) as unknown as {
		start(id: string, changes: unknown): Promise<void>;
	};
	const count: { calls: number; after?: string } = { calls: 0 };
	const start = t.start.bind(t);
	t.start = (id: string, changes: unknown): Promise<void> => {
		count.calls++;
		const after = count.after;
		if (after === undefined) return start(id, changes);
		const fail = (): Promise<void> => Promise.reject(new Error(after));
		return start(id, changes).then(fail, fail);
	};
	return count;
}

/** The drain read as plain entries: hex ids and holds. */
const entriesOf = (
	entries: { channelId: Buffer; holds: string[] }[]
): { channelId: string; holds: string[] }[] =>
	entries.map((e): { channelId: string; holds: string[] } => ({
		channelId: e.channelId.toString('hex'),
		holds: [...e.holds]
	}));

describe("Routed asset payments: the drained stop's read, the acceptor's own record, faults and guards (#2187 Step 6d, section 11 with v1.1, D1f, D5c, D6, D9, D9b, G2, G3)", function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-drain-2-');
	const open: { close(): void }[] = [];
	afterEach(() => {
		for (const w of open.splice(0)) w.close();
		s.release();
	});

	for (const generation of [5, 6] as const)
		it(`D1f (${generation}, diff review MUST-1, the replay fixed). R's revocation of S's fee round lost: the first reconnect's replay gives it to S while R holds reconnect; move recycles S once more, and the second reconnect clears both`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileNodePair(s, { generation });
				open.push(w);
				const S = w.sender.side,
					R = w.receiver.side,
					id = w.p.channelId;
				const inv = w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'd1f'
				});
				expect(payInvoice(w, inv).status).to.equal('PENDING');
				await w.settle();
				expect(
					internals(w.sender.node).payments.get(inv.paymentHash.toString('hex'))
						?.status
				).to.equal('COMPLETED');
				const feerate = w.p.stores[S].assetSpliceUpdateHead(w.p.id).committed!
					.feerate;
				w.p.link.drop((m): boolean => m.from === R && m.type === 133);
				await w.sender.manager.startAssetSpliceUpdate(id, [
					{ kind: 'fee', feeratePerKw: feerate }
				]);
				await w.settle();
				const at = w.p.stores[S].assetSpliceUpdateHead(w.p.id).inProgress!
					.stateNumber;
				const both = (): string[][] => [
					holdsOf(w.sender.node, id),
					holdsOf(w.receiver.node, id)
				];
				expect(both(), "R's revocation lost").to.deep.equal([
					['roundInProgress'],
					['reconnect']
				]);
				w.p.link.clearRules();
				const counts = countRecycles(w.receiver.manager);
				drainOf(w.receiver.node, true);
				expect(recycled(counts), 'the first recycle').to.equal(1);
				w.cut();
				await w.reconnect();
				const head = w.p.stores[S].assetSpliceUpdateHead(w.p.id);
				expect(
					[head.nextNumber, head.inProgress],
					"S's replay took R's revocation"
				).to.deep.equal([at + 1n, undefined]);
				expect(holdsOf(w.receiver.node, id, true)).to.deep.equal(['reconnect']);
				expect(recycled(counts), 'again, the peer was behind').to.equal(2);
				w.cut();
				await w.reconnect();
				expect(both(), 'the second reconnect').to.deep.equal([[], []]);
				drainOf(w.receiver.node, true);
				expect(recycled(counts), 'no further recycle').to.equal(2);
			});
		});

	it("D5c (6, pin, diff review NOTE-3; control D5). S's own refused record with the peer offline: move's fee round start rejects, T1 once, and starts again at the next read; reconnected, the next read's round commits; a round the peer refuses is started once a height", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 6 });
			open.push(w);
			const S = w.sender,
				id = w.p.channelId;
			const refusing = refuseOnce(w);
			const pay = async (tag: string): Promise<string | undefined> => {
				const inv = w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: tag
				});
				payInvoice(w, inv);
				await w.settle();
				return internals(S.node).payments.get(inv.paymentHash.toString('hex'))
					?.status;
			};
			expect(await pay('d5c-a')).to.equal('COMPLETED');
			refusing.add = true;
			expect(await pay('d5c-b'), 'refused').to.equal('FAILED');
			const next = S.store.assetSpliceUpdateHead(w.p.id).nextNumber;
			expect(holdsOf(S.node, id)).to.deep.equal(['roundInProgress']);
			const starts = countStarts(S.manager);
			const before = w.managerErrors[S.side].length;
			const t1 = (): string[] =>
				w.managerErrors[S.side]
					.slice(before)
					.filter((m): boolean => m.includes(T1_DRAIN));
			w.cut();
			holdsOf(S.node, id, true);
			await w.settle();
			holdsOf(S.node, id, true);
			await w.settle();
			expect(starts.calls, 'started again: no round formed').to.equal(2);
			expect(t1(), 'T1 once').to.have.length(1);
			expect(
				S.store.assetSpliceUpdateHead(w.p.id).nextNumber,
				'nothing formed'
			).to.equal(next);
			await w.reconnect();
			expect(holdsOf(S.node, id, true)).to.deep.equal(['roundInProgress']);
			await w.settle();
			expect(starts.calls, 'the third start').to.equal(3);
			expect(
				S.store.assetSpliceUpdateHead(w.p.id).nextNumber,
				'the fee round committed'
			).to.equal(next + 1n);
			expect(holdsOf(S.node, id)).to.deep.equal(['reconnect']);

			// A round that formed and the peer refused: once a height.
			refusing.add = true;
			expect(await pay('d5c-c'), 'refused again').to.equal('FAILED');
			expect(holdsOf(S.node, id)).to.deep.equal(['roundInProgress']);
			// The start rejects once the round it formed is refused.
			refusing.fee = true;
			starts.after = 'formed, then down';
			holdsOf(S.node, id, true);
			await w.settle();
			expect(refusing.fee, 'the fee round formed and was refused').to.equal(
				false
			);
			expect(
				t1().filter((m): boolean => m.includes('formed, then down')),
				'T1 for the round that formed'
			).to.have.length(1);
			holdsOf(S.node, id, true);
			await w.settle();
			expect(starts.calls, 'once a height').to.equal(4);
			expect(holdsOf(S.node, id)).to.deep.equal(['roundInProgress']);
		});
	});

	it("D6 (6). the acceptor's own refused record at the next height: CM's read answers own 'acceptor', the acceptor holds ['outbox'] and not roundInProgress; once the fulfil commits, ['reconnect']", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 6 });
			open.push(w);
			const S = w.sender;
			const R = w.receiver;
			const id = w.p.channelId;
			// The opener's host refuses every round that carries R's fulfil.
			const lift = refuseFulfilsOf(w, R.side);
			const inv = R.node.createInvoice({
				amountMsat: 5_000n,
				description: 'd6'
			});
			payInvoice(w, inv);
			await w.settle();
			// Control: R's info reads its fulfil in the outbox and a round in
			// progress (its own refused record stands at the next height).
			expect(infoOf(R.node, id)).to.deep.equal({
				htlcs: 0,
				outbox: 1,
				roundInProgress: true
			});
			const head = R.store.assetSpliceUpdateHead(w.p.id);
			expect(head.inProgress).to.equal(undefined);
			const read = drainReadOf(R.manager, id);
			expect(read?.own).to.equal('acceptor');
			expect(read?.nextHeight).to.equal(head.nextNumber);
			expect(drainReadOf(S.manager, id)?.own).to.equal(undefined);
			expect(holdsOf(R.node, id)).to.deep.equal(['outbox']);
			expect(holdsOf(S.node, id)).to.deep.equal(['htlcs']);
			// A block retries the round, refused again: still not held.
			await w.block();
			expect(holdsOf(R.node, id, true)).to.deep.equal(['outbox']);
			// The refusal lifts: the fulfil commits at the next block, a round
			// since R's last resume.
			lift();
			await w.block();
			expect(infoOf(R.node, id)).to.deep.equal({
				htlcs: 0,
				outbox: undefined,
				roundInProgress: undefined
			});
			expect(drainReadOf(R.manager, id)?.own).to.equal(undefined);
			expect(holdsOf(R.node, id)).to.deep.equal(['reconnect']);
		});
	});

	it("D9 (5). the node's info read, then CM's drain read, stubbed to throw for the channel: exactly ['unreadable']; neither stub, no unreadable", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			open.push(w);
			const node = w.sender.node;
			const id = w.p.channelId;
			const own = node as unknown as Any;
			const read = node.getAuxiliaryChannelInfo.bind(node);
			own.getAuxiliaryChannelInfo = (channelId: Buffer): unknown => {
				if (channelId.equals(id)) throw new Error('test: no info');
				return read(channelId);
			};
			expect(entriesOf(drainOf(node))).to.deep.equal([
				{ channelId: w.p.id, holds: ['unreadable'] }
			]);
			delete own.getAuxiliaryChannelInfo;
			expect(holdsOf(node, id)).to.not.include('unreadable');
			const m = w.sender.manager as unknown as Any;
			m.assetPaymentsDrainRead = (): never => {
				throw new Error('test: no drain read');
			};
			expect(entriesOf(drainOf(node, true))).to.deep.equal([
				{ channelId: w.p.id, holds: ['unreadable'] }
			]);
			delete m.assetPaymentsDrainRead;
			expect(holdsOf(node, id)).to.not.include('unreadable');
		});
	});

	it("D9b (6) (v1.1 MUST-2). CM's finalAliases stubbed to throw: one entry, the zero id with ['unreadable'], never []", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 6 });
			open.push(w);
			const node = w.receiver.node;
			const m = w.receiver.manager as unknown as Any;
			m.finalAliases = (): never => {
				throw new Error('test: no openings');
			};
			const expected = [
				{ channelId: ZERO_ID.toString('hex'), holds: ['unreadable'] }
			];
			expect(entriesOf(drainOf(node))).to.deep.equal(expected);
			expect(entriesOf(drainOf(node, true))).to.deep.equal(expected);
			delete m.finalAliases;
			expect(
				drainOf(node).some((e): boolean => e.channelId.equals(ZERO_ID))
			).to.equal(false);
		});
	});

	it('G2 (6) (guard, green at base but for its member; control D9). a held HTLC on both sides, then both hosts lose the payments version: both reads [], no recycle with move', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 6 });
			open.push(w);
			const id = w.p.channelId;
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'g2',
				hold: true
			});
			expect(payInvoice(w, inv).status).to.equal('PENDING');
			await w.settle();
			// Control: the HTLC is listed on both sides with the version.
			expect(infoOf(w.sender.node, id).htlcs).to.equal(1);
			expect(infoOf(w.receiver.node, id).htlcs).to.equal(1);
			for (const h of w.p.dualFunding)
				delete (h as unknown as Any).assetSplicePaymentsVersion;
			const counts = [w.sender, w.receiver].map(
				(x): Map<string, number> => countRecycles(x.manager)
			);
			for (const x of [w.sender, w.receiver]) {
				expect(drainOf(x.node, true)).to.deep.equal([]);
				expect(drainOf(x.node)).to.deep.equal([]);
			}
			expect(counts.map(recycled)).to.deep.equal([0, 0]);
		});
	});

	it("G3 (5) (guard, green at base but for its member; control D9). a node whose only final channel is plain, the switch on and a host declaring version 1: the read is [] and CM's drain read is never called", async () => {
		await withPaymentsSwitch(async () => {
			const sides = [0, 1].map(
				(): { mnemonic: string; side: ReturnType<typeof boundParticipant> } => {
					const { binding, mnemonic } = generateFinalGeneration(5);
					return {
						mnemonic,
						side: boundParticipant(
							bip32RootFromSeed(mnemonicToSeedSync(mnemonic)),
							1,
							binding
						)
					};
				}
			);
			const dir = s.dir();
			const stores = sides.map(
				(x, i): SqliteStorage =>
					SqliteStorage.createFinalWallet(
						join(dir, 'plain-' + i),
						x.side.binding
					)
			);
			s.closing((): void =>
				stores.forEach((st): void => {
					try {
						st.close();
					} catch {
						// Already closed.
					}
				})
			);
			fundReadyPair(
				stores[0],
				stores[1],
				sides[0].side,
				sides[1].side,
				FIT_TERMS
			);
			const host = Object.assign(completeRecoveryHost([]), {
				assetSplicePaymentsVersion: 1,
				checkAssetUpdate: (): undefined => undefined,
				retireHtlcPayout: (): undefined => undefined
			});
			const n: IFinalTestNode = finalTestNode(5, {
				wallet: { db: stores[0], mnemonic: sides[0].mnemonic },
				host,
				auxiliary: { valueIncomingHtlc: (): bigint => 1_000n }
			});
			open.push({ close: (): void => n.node.destroy() });
			const m = n.node.getChannelManager() as ChannelManager;
			// Control: the plain final channel is listed among the openings.
			expect(m.finalAliases()).to.have.length(1);
			const reads = countDrainReads(m);
			expect(drainOf(n.node, true)).to.deep.equal([]);
			expect(drainOf(n.node)).to.deep.equal([]);
			expect(reads.calls).to.equal(0);
		});
	});
});
