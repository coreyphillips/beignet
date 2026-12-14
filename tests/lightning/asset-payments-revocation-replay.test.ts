/**
 * #2187 Step 6, R1c on the node pair: S's asset update round secured
 * without R's revocation (R's revoke_and_ack dropped, then the rule
 * cleared), then a reconnect. The channel_reestablish renews S's nonces
 * for the next height, so S's replay recomputes its revocation with other
 * nonces. At the base `save` refuses it "Conflicting asset update replay"
 * (S's `local-revoke` stage) at each resume: R's revocation is never
 * taken and S's round stays in progress, after a cut as after a crash.
 *
 * - RB1 (5, switch on, crash; red at base): R1c of the checks list's gaps.
 *   An add round of a hold invoice's payment: the reestablish replays it,
 *   both heads free, the add committed and held at R, and the settle
 *   completes. Also S's `local-revoke` is the one first saved, S's renewal
 *   at the next height is kept, and the settle round offers, holds and
 *   signs with the renewed nonces only, never with those in the resent
 *   revocation.
 * - RB2 (5, on, cut and reconnect), RB3 (6, on, crash), RB4 (6, on, plain)
 *   (red at base): RB1's checks.
 * - RB5 (5, off, crash), RB6 (5, off, plain), RB7 (6, off, plain), RB8 (6,
 *   off, crash) (red at base): a version 1 fee round
 *   (`startAssetSpliceUpdate`): no manager error naming the conflict (at
 *   the base S's manager reports it twice, after a crash as after a plain
 *   reconnect), R's revocation replayed to S and both heads free.
 *
 * In every case neither manager reports the conflict. The switch is set
 * here, and restored, around each case.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	fee,
	paymentsSwitch,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import {
	internals,
	payInvoice,
	profileNodePair,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { decodeRevokeAndAckMessage } from '../../src/lightning/message/channel-commitment';
import { assetUpdateHistory } from '../../src/lightning/storage/asset-update-history';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import type { IPaymentInfo } from '../../src/lightning/node/types';

const REVOKE_AND_ACK = 133;
const CONFLICT = 'Conflicting asset update replay';

type Node = IProfileNodePair['receiver']['node'];
interface IRecord {
	kind: string;
	local?: boolean;
	height?: string;
	values?: { nonce: string }[];
}
const paymentOf = (node: Node, hash: Buffer): IPaymentInfo | undefined =>
	internals(node).payments.get(hash.toString('hex'));
const heldOf = (node: Node): Map<string, unknown[]> =>
	(node as unknown as { heldHtlcs: Map<string, unknown[]> }).heldHtlcs;
const headOf = (store: SqliteStorage, id: string): string => {
	const h = store.assetSpliceUpdateHead(id);
	return `next=${h.nextNumber} inProgress=${!!h.inProgress}`;
};
/** One side's reconnect reservations (local) or its peer's, at a height. */
const reservations = (
	store: SqliteStorage,
	id: string,
	local: boolean,
	height: string
): IRecord[] =>
	store
		.readAssetSpliceJournal<IRecord>(id)
		.records.filter(
			(r): boolean =>
				r.kind === 'asset-reconnect-nonces' &&
				!!r.local === local &&
				r.height === height
		);
const lastNonces = (
	store: SqliteStorage,
	id: string,
	local: boolean,
	height: string
): string[] =>
	(reservations(store, id, local, height).at(-1)?.values ?? []).map(
		(v): string => v.nonce
	);
const sorted = (l: string[]): string[] => [...l].sort();

describe('Routed asset payments: the revocation replay after a reconnect (#2187 Step 6, R1c)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-revocation-replay-');
	let w: IProfileNodePair | undefined;
	let reports: string[] = [];
	afterEach((): void => {
		w?.close();
		w = undefined;
		reports = [];
		s.release();
	});
	/** The pair, every build's manager reporting into `reports`. */
	const pair = (generation: 5 | 6): Promise<IProfileNodePair> =>
		profileNodePair(s, {
			generation,
			onBuild: (side, _node, manager: ChannelManager): void => {
				manager.on('error', (_id, message): void => {
					reports.push(side + ' ' + message);
				});
			}
		});
	const conflicts = (): string[] =>
		reports.filter((r): boolean => r.includes(CONFLICT));
	const comeBack = async (
		p: IProfileNodePair,
		side: 0 | 1,
		how: 'crash' | 'plain'
	): Promise<void> => {
		if (how === 'crash') await p.crash(side);
		else {
			p.cut();
			await p.reconnect();
		}
	};

	for (const [name, generation, how] of [
		[
			"RB1 (5, switch on, crash; red at base). S's add round secured without R's revocation, then crash() of S: the reestablish replays it, both heads free, the add committed and held at R",
			5,
			'crash'
		],
		[
			'RB2 (5, on, cut and reconnect; red at base). RB1 after a plain reconnect',
			5,
			'plain'
		],
		['RB3 (6, on, crash; red at base). RB1 at generation 6', 6, 'crash'],
		['RB4 (6, on, plain; red at base). RB2 at generation 6', 6, 'plain']
	] as const)
		it(name, async (): Promise<void> => {
			await withPaymentsSwitch(async (): Promise<void> => {
				w = await pair(generation);
				const S = w.sender.side,
					R = w.receiver.side;
				w.p.link.drop(
					(m): boolean => m.from === R && m.type === REVOKE_AND_ACK
				);
				const inv = w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'gaps r1c',
					hold: true
				});
				expect(payInvoice(w, inv).status).to.equal('PENDING');
				await w.settle();
				const h = w.p.stores[S].assetSpliceUpdateHead(w.p.id);
				expect(h.inProgress, "S's round in progress").to.not.equal(undefined);
				const at = h.inProgress!.stateNumber;
				const stages = assetUpdateHistory(w.p.stores[S], w.p.id).stages;
				expect(
					[stages.has(at + '/local-revoke'), stages.has(at + '/peer-revoke')],
					"S's revocation on disk, R's not"
				).to.deep.equal([true, false]);
				const first = stages.get(at + '/local-revoke');
				w.p.link.clearRules();
				await comeBack(w, S, how);
				await w.settle();
				const after = assetUpdateHistory(w.p.stores[S], w.p.id).stages;
				expect(
					after.has(at + '/peer-revoke'),
					"R's revocation replayed"
				).to.equal(true);
				expect(after.get(at + '/local-revoke'), 'the first saved').to.equal(
					first
				);
				const next = String(at + 1n);
				expect(
					reservations(w.p.stores[S], w.p.id, true, next).length,
					"S's renewal kept"
				).to.be.greaterThan(0);
				expect([
					headOf(w.p.stores[S], w.p.id),
					headOf(w.p.stores[R], w.p.id)
				]).to.deep.equal([
					`next=${at + 1n} inProgress=false`,
					`next=${at + 1n} inProgress=false`
				]);
				expect(
					(
						w.p.stores[S].assetSpliceUpdateHead(w.p.id).committed?.htlcs ?? []
					).map((x): string => `${x.offeredBy} ${x.id}`)
				).to.deep.equal(['local 0']);
				expect(
					heldOf(w.receiver.node).has(inv.paymentHash.toString('hex')),
					'held at R'
				).to.equal(true);
				expect(w.receiver.node.settleHeldHtlc(inv.paymentHash)).to.equal(true);
				await w.settle();
				expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
					'COMPLETED'
				);
				expect(conflicts()).to.deep.equal([]);
				// The settle round at the next height, for each side X with peer
				// Y: the nonces in X's resent revocation are not X's renewed ones;
				// Y holds the renewed ones; X offered them and Y took that offer;
				// X's authority signed with each and never claimed a stale one.
				for (const x of [S, R]) {
					const y = x === S ? R : S,
						sx = w.p.stores[x],
						hx = assetUpdateHistory(sx, w.p.id).stages,
						hy = assetUpdateHistory(w.p.stores[y], w.p.id).stages,
						renewed = lastNonces(sx, w.p.id, true, next),
						stale = decodeRevokeAndAckMessage(
							Buffer.from(hx.get(at + '/local-revoke')!, 'hex'),
							{ finalTaproot: true }
						).nextLocalNonces!.map((n): string => n.nonce.toString('hex')),
						offer = hx.get(next + '/offer');
					expect(renewed, `side ${x} renewed`).to.have.length(stale.length);
					expect(
						stale.filter((n): boolean => renewed.includes(n)),
						`side ${x}: the stale nonces share none with the renewed`
					).to.deep.equal([]);
					expect(
						sorted(lastNonces(w.p.stores[y], w.p.id, false, next))
					).to.deep.equal(sorted(renewed));
					expect(offer, `side ${x}'s offer`).to.be.a('string');
					expect(
						sorted(
							(
								JSON.parse(Buffer.from(offer!, 'hex').toString()) as {
									nonces: string[];
								}
							).nonces
						)
					).to.deep.equal(sorted(renewed));
					expect(hy.get(next + '/peer-offer')).to.equal(offer);
					const a = (
						sx as unknown as {
							requireOpeningAuthority(): {
								read(slot: string): { result: string | null } | null;
							};
						}
					).requireOpeningAuthority();
					for (const n of renewed)
						expect(a.read('commitment/nonce/' + n)?.result, 'signed').to.be.a(
							'string'
						);
					for (const n of stale)
						expect(a.read('commitment/nonce/' + n), 'never claimed').to.equal(
							null
						);
				}
			});
		});

	for (const [name, generation, how] of [
		[
			"RB5 (5, off, crash; red at base). A version 1 fee round secured at S without R's revocation, then crash() of S: R's revocation replayed, both heads free, no conflict reported",
			5,
			'crash'
		],
		[
			'RB6 (5, off, plain; red at base). RB5 after a plain reconnect',
			5,
			'plain'
		],
		['RB7 (6, off, plain; red at base). RB6 at generation 6', 6, 'plain'],
		['RB8 (6, off, crash; red at base). RB5 at generation 6', 6, 'crash']
	] as const)
		it(name, async (): Promise<void> => {
			const sw = paymentsSwitch(),
				was = sw.enabled;
			sw.enabled = false;
			try {
				w = await pair(generation);
				const S = w.sender.side,
					R = w.receiver.side;
				w.p.link.drop(
					(m): boolean => m.from === R && m.type === REVOKE_AND_ACK
				);
				// Not awaited: the round cannot finish before the reconnect.
				void w.sender.manager
					.startAssetSpliceUpdate(w.p.channelId, [fee(400)])
					.catch((): void => undefined);
				await w.settle();
				const h = w.p.stores[S].assetSpliceUpdateHead(w.p.id);
				expect(h.inProgress, "S's round in progress").to.not.equal(undefined);
				const at = h.inProgress!.stateNumber;
				expect(String(at)).to.equal('1');
				const stages = assetUpdateHistory(w.p.stores[S], w.p.id).stages;
				expect(
					[stages.has('1/local-revoke'), stages.has('1/peer-revoke')],
					"S's revocation on disk, R's not"
				).to.deep.equal([true, false]);
				w.p.link.clearRules();
				await comeBack(w, S, how);
				await w.settle();
				expect(conflicts()).to.deep.equal([]);
				expect(
					assetUpdateHistory(w.p.stores[S], w.p.id).stages.has('1/peer-revoke'),
					"R's revocation replayed"
				).to.equal(true);
				expect([
					headOf(w.p.stores[S], w.p.id),
					headOf(w.p.stores[R], w.p.id)
				]).to.deep.equal([
					'next=2 inProgress=false',
					'next=2 inProgress=false'
				]);
			} finally {
				sw.enabled = was;
			}
		});
});
