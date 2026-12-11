/**
 * #2187 Step 3a, contract section 11, the round between two channel
 * managers (helpers/conversion-managers.ts), frames held, dropped or cut
 * through its PeerLink, and the asset era a conversion made (6c: a plain
 * channel converted to asset, `lockRun(s, 'plain')` and `adoptBoth(r)`).
 *
 * - R1 (6c): a version 2 round with adds, a fulfil and a malformed fail.
 * - R3 (6c): the guard and the starts during a version 2 round.
 * - R6 (5, 6c): a version 2 round across a real reestablish with the
 *   origin's authorization lost (v1.1 SHOULD-8).
 * - V5 (6c): the opener's drop and its replacement.
 * - V8 (6): `startAssetSpliceUpdate` with the pair.
 * - L1 (6c): lasting refusals answered (the receiver's ledger and host).
 * - L4 (6c): a host fault after the offer, stuck, replayed and cleared.
 */
import { expect } from 'chai';
import type { AssetSpliceUpdateTransport } from '../../src/lightning/channel/asset-splice-update-transport';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import type { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { decodeCustomMessage } from '../../src/lightning/message/custom';
import { scratch } from './helpers/channel-type-pairs';
import {
	PAIR_HEIGHT,
	conversionPair,
	type IConversionPair,
	type IWireMessage
} from './helpers/conversion-managers';
import { adoptBoth, lockRun } from './helpers/conversion-lock';
import { settleLong } from './helpers/conversion-two-exits';
import {
	PHASE,
	fee,
	fulfil,
	malformed,
	onionOf,
	outcome,
	paymentRoundOf,
	paymentsHost,
	recordOf,
	rememberedOf,
	roundStuckOf,
	v2Add,
	withPaymentsSwitch,
	type IAddOptions
} from './helpers/asset-payments-round';

const SHA = Buffer.alloc(32, 0x22);
const transport = (m: ChannelManager): AssetSpliceUpdateTransport =>
	(m as unknown as { assetUpdates: AssetSpliceUpdateTransport }).assetUpdates;
/** The envelope phase of a subtype 100 message on the link. */
const phaseOf = (m: IWireMessage): number | undefined =>
	m.name === 'asset_update'
		? decodeCustomMessage(m.payload).payload[41]
		: undefined;
const updateFrom =
	(from: 0 | 1, ...phases: number[]) =>
	(m: IWireMessage): boolean =>
		m.from === from &&
		m.name === 'asset_update' &&
		(!phases.length || phases.includes(phaseOf(m)!));
interface IJournalRecord {
	kind: string;
	height?: string;
	stage?: string;
	local?: boolean;
	values?: { txid: string; nonce: string }[];
	attempt?: string;
	bytes?: string;
}
const journal = (p: IConversionPair, i: 0 | 1): IJournalRecord[] =>
	p.stores[i].readAssetSpliceJournal<{
		kind: string;
		height?: string;
		stage?: string;
		local?: boolean;
		values?: { txid: string; nonce: string }[];
		attempt?: string;
		bytes?: string;
	}>(p.id).records;
const stagesAt = (p: IConversionPair, i: 0 | 1, h: bigint): string[] =>
	journal(p, i)
		.filter((r) => r.kind === 'asset-update-stage' && r.height === String(h))
		.map((r) => r.stage!);
const headOf = (p: IConversionPair, i: 0 | 1): string => {
	const h = p.stores[i].assetSpliceUpdateHead(p.id);
	return `next=${h.nextNumber} inProgress=${!!h.inProgress}`;
};
const nextOf = (p: IConversionPair, i: 0 | 1): bigint =>
	p.stores[i].assetSpliceUpdateHead(p.id).nextNumber;
const nextIdOf = (p: IConversionPair, i: 0 | 1): bigint =>
	p.stores[i].assetSpliceUpdateHead(p.id).nextLocalId;
async function pay(
	p: IConversionPair,
	i: 0 | 1,
	changes: readonly unknown[]
): Promise<string> {
	try {
		await paymentRoundOf(transport(p.managers[i]))(p.id, changes);
		return 'resolved';
	} catch (e) {
		return 'rejected: ' + (e as Error).message;
	} finally {
		await settleLong(p);
	}
}
/** An add of the era: amounts and expiry of the managers' tip. */
const add = (
	id: bigint,
	n: number,
	record?: Buffer,
	options: IAddOptions = {}
): AssetUpdateChange =>
	v2Add(id, n, record, {
		amountMsat: 1_000_000n,
		cltvExpiry: PAIR_HEIGHT + 400,
		...options
	});
/** An asset era a conversion made, with the pair on both inits (6c). */
async function era(s: ReturnType<typeof scratch>): Promise<IConversionPair> {
	const r = await lockRun(s, 'plain', { payments: true });
	await adoptBoth(r);
	return r.p;
}

describe('Routed asset payments: the version 2 round between managers (#2187 Step 3a, section 11, R1, R3, R6, V5, V8, L1 and L4)', function () {
	this.timeout(150000);
	const s = scratch('asset-payments-round-2-');
	after(() => s.release());

	it('R1 (6c). in an asset era a conversion made, a version 2 round with two adds, a fulfil and a malformed fail commits; the onions and records read back on both sides', async () => {
		await withPaymentsSwitch(async () => {
			const p = await era(s);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			const h = nextOf(p, O);
			expect(
				await pay(p, A, [add(nextIdOf(p, A), 1), add(nextIdOf(p, A) + 1n, 2)])
			).to.equal('resolved');
			const peerFirst = nextIdOf(p, O);
			const theirs = p.stores[O].assetSpliceUpdateHead(p.id).nextPeerId - 2n;
			expect(
				await pay(p, O, [
					add(peerFirst, 3, recordOf(3, 64)),
					add(peerFirst + 1n, 4),
					fulfil(theirs, 1),
					malformed('peer', theirs + 1n, SHA, 0xc005)
				])
			).to.equal('resolved');
			for (const i of [0, 1] as const) {
				expect(headOf(p, i), 'side ' + i).to.equal(
					`next=${h + 2n} inProgress=false`
				);
				expect(stagesAt(p, i, h + 1n)).to.include('intent-v2');
				expect(stagesAt(p, i, h + 1n)).to.not.include('intent');
				const r = rememberedOf(p.stores[i], p.id, h + 1n)!;
				expect(r.version).to.equal(2);
				const adds = r.changes.filter(
					(c) => c.kind === 'add'
				) as (AssetUpdateChange & {
					onion: Buffer;
					hostRecord: Buffer;
				})[];
				expect(adds.map((a) => a.onion.toString('hex'))).to.deep.equal([
					onionOf(3).toString('hex'),
					onionOf(4).toString('hex')
				]);
				expect(adds.map((a) => a.hostRecord.toString('hex'))).to.deep.equal([
					recordOf(3, 64).toString('hex'),
					''
				]);
			}
			expect(p.errors).to.deep.equal([[], []]);
		});
	});

	it('R3 (6c). during a version 2 round the asset splice guard and the starts are refused on both sides', async () => {
		await withPaymentsSwitch(async () => {
			const p = await era(s);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			p.link.drop(updateFrom(A, PHASE.authorization, PHASE.exit, PHASE.final));
			expect(await pay(p, O, [add(nextIdOf(p, O), 5)])).to.equal('resolved');
			const h = nextOf(p, O);
			for (const i of [O, A]) {
				expect(stagesAt(p, i, h), 'side ' + i).to.include('intent-v2');
				expect(() => p.stores[i].assertAssetSpliceCanStart(p.id)).to.throw(
					'An asset commitment update is still in progress'
				);
			}
			expect(
				await outcome(
					p.managers[O].startAssetSpliceUpdate(p.channelId, [fee(400)])
				)
			).to.equal('rejected: Another asset update is awaiting settlement');
			expect(await pay(p, A, [add(nextIdOf(p, A), 6)])).to.equal(
				'rejected: Another asset update is awaiting settlement'
			);
			p.link.clearRules();
		});
	});

	for (const kind of ['5', '6c'] as const)
		it(`R6 (${kind}). a version 2 round whose origin's authorization is lost to a disconnect: after the reestablish the receiver's offer carries its renewed reconnect nonce, the origin takes it, and the round commits`, async () => {
			await withPaymentsSwitch(async () => {
				const p =
					kind === '5'
						? await conversionPair(s, 'asset', {
								generations: [5, 5],
								payments: true
						  })
						: await era(s);
				const O = p.opener,
					A = (1 - O) as 0 | 1;
				const h = nextOf(p, O);
				p.link.cutAt(updateFrom(O, PHASE.authorization));
				expect(await pay(p, O, [add(nextIdOf(p, O), 7)])).to.equal('resolved');
				expect(stagesAt(p, O, h), 'the origin staged').to.deep.equal([
					'intent-v2',
					'offer'
				]);
				expect(stagesAt(p, A, h), 'the receiver did not').to.deep.equal([]);
				p.link.clearRules();
				await p.reconnect();
				await settleLong(p);
				for (const i of [O, A])
					expect(headOf(p, i), 'side ' + i).to.equal(
						`next=${h + 1n} inProgress=false`
					);
				const offer = JSON.parse(
					Buffer.from(
						journal(p, A).find(
							(r) =>
								r.kind === 'asset-update-stage' &&
								r.height === String(h) &&
								r.stage === 'offer'
						)!.bytes!,
						'hex'
					).toString()
				) as { nonces: string[] };
				const renewed = journal(p, A)
					.filter(
						(r) =>
							r.kind === 'asset-reconnect-nonces' &&
							r.local === true &&
							r.height === String(h)
					)
					.at(-1)!.values!;
				expect(offer.nonces, 'the renewed reconnect nonces').to.deep.equal(
					renewed.map((v) => v.nonce)
				);
				expect(p.errors).to.deep.equal([[], []]);
			});
		});

	it('V5 (6c). the opener loses the pair with a version 2 intent the acceptor acked: the opener drops it and its replacement, the fulfil as version 1, replaces the record at the acceptor and commits', async () => {
		await withPaymentsSwitch(async () => {
			const p = await era(s);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			expect(await pay(p, A, [add(nextIdOf(p, A), 8)])).to.equal('resolved');
			const theirs = p.stores[O].assetSpliceUpdateHead(p.id).nextPeerId - 1n;
			const h = nextOf(p, O);
			p.link.drop(updateFrom(A));
			expect(
				await pay(p, O, [fulfil(theirs, 8), add(nextIdOf(p, O), 9)])
			).to.equal('resolved');
			expect(stagesAt(p, A, h)).to.deep.equal([]);
			expect(headOf(p, A)).to.equal(`next=${h} inProgress=true`);
			p.link.clearRules();
			p.disconnect();
			p.inits[A].clearBit(465);
			await p.reconnect();
			await settleLong(p);
			expect(
				journal(p, O).filter(
					(r) => r.kind === 'asset-update-dropped' && r.height === String(h)
				)
			).to.have.length(1);
			expect(p.errors[O]).to.include(
				'Error: Asset update version 2 intent dropped: the payments pair is not negotiated'
			);
			for (const i of [O, A]) {
				expect(headOf(p, i), 'side ' + i).to.equal(
					`next=${h + 1n} inProgress=false`
				);
				const r = rememberedOf(p.stores[i], p.id, h)!;
				expect([r.version, r.changes.map((c) => c.kind)]).to.deep.equal([
					1,
					['fulfill']
				]);
			}
		});
	});

	it('V8 (6). with the pair, startAssetSpliceUpdate refuses an add and a fulfil, and a fee change runs as version 2', async () => {
		await withPaymentsSwitch(async () => {
			const p = await conversionPair(s, 'asset', { payments: true });
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			const text =
				'Asset update starts take fee changes only with the payments pair';
			expect(
				await outcome(
					p.managers[O].startAssetSpliceUpdate(p.channelId, [add(0n, 10)])
				)
			).to.equal('rejected: ' + text);
			expect(
				await outcome(
					p.managers[A].startAssetSpliceUpdate(p.channelId, [fulfil(0n, 10)])
				)
			).to.equal('rejected: ' + text);
			const h = nextOf(p, O);
			await p.managers[O].startAssetSpliceUpdate(p.channelId, [fee(400)]);
			await settleLong(p);
			for (const i of [O, A]) {
				expect(headOf(p, i)).to.equal(`next=${h + 1n} inProgress=false`);
				expect(stagesAt(p, i, h)).to.include('intent-v2');
			}
		});
	});

	it('L1 (6c). lasting refusals at the receiver are answered: its ledger with its tip ahead, and checkAssetUpdate; the origin writes asset-update-refused, both heads are free, and a fulfil started next at that height commits', async () => {
		await withPaymentsSwitch(async () => {
			const p = await era(s);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			let refuse: string | undefined;
			Object.assign(p.dualFunding[A], {
				assetSplicePaymentsVersion: 1,
				checkAssetUpdate: paymentsHost(A, { refuse: () => refuse })
					.checkAssetUpdate,
				// #2187 Step 6d (section 5): required for bit 465.
				retireHtlcPayout: (): undefined => undefined
			});
			expect(await pay(p, A, [add(nextIdOf(p, A), 11)])).to.equal('resolved');
			const theirs = p.stores[O].assetSpliceUpdateHead(p.id).nextPeerId - 1n;
			const h = nextOf(p, O);
			p.managers[A].handleNewBlock(PAIR_HEIGHT + 190);
			await settleLong(p);
			const refusals = (): number =>
				journal(p, O).filter(
					(r) => r.kind === 'asset-update-refused' && r.height === String(h)
				).length;
			expect(
				await pay(p, O, [
					add(nextIdOf(p, O), 12, undefined, { cltvExpiry: PAIR_HEIGHT + 200 })
				])
			).to.equal('resolved');
			expect(refusals(), 'the ledger').to.equal(1);
			expect(p.errors[O].at(-1)).to.equal(
				'Error: Asset update refused by the peer: Invalid or near-expiry asset HTLC'
			);
			refuse = 'The host holds no such units';
			expect(await pay(p, O, [add(nextIdOf(p, O), 13)])).to.equal('resolved');
			refuse = undefined;
			expect(refusals(), 'checkAssetUpdate').to.equal(2);
			expect(p.errors[O].at(-1)).to.equal(
				'Error: Asset update refused by the peer: The host holds no such units'
			);
			expect(
				journal(p, A).filter(
					(r) => r.kind === 'asset-update-peer' && r.height === String(h)
				),
				'the refuser writes nothing'
			).to.deep.equal([]);
			for (const i of [O, A])
				expect(headOf(p, i)).to.equal(`next=${h} inProgress=false`);
			expect(await pay(p, O, [fulfil(theirs, 11)])).to.equal('resolved');
			for (const i of [O, A])
				expect(headOf(p, i)).to.equal(`next=${h + 1n} inProgress=false`);
		});
	});

	it('L4 (6c). a host fault after the offer is reported, roundStuck gives the height, and the round replays at a reestablish and commits once the host recovers', async () => {
		await withPaymentsSwitch(async () => {
			const p = await era(s);
			const O = p.opener,
				A = (1 - O) as 0 | 1;
			const host = p.dualFunding[A] as unknown as {
				signAssetUpdateViews: (round: unknown) => Promise<Buffer>;
			};
			const sign = host.signAssetUpdateViews.bind(host);
			let faulty = true;
			host.signAssetUpdateViews = async (round): Promise<Buffer> => {
				if (faulty) throw new Error('The host fault');
				return sign(round);
			};
			const h = nextOf(p, O);
			expect(await pay(p, O, [add(nextIdOf(p, O), 14)])).to.equal('resolved');
			expect(p.errors[A]).to.include('Error: The host fault');
			expect(roundStuckOf(transport(p.managers[A]), p.id)).to.equal(h);
			faulty = false;
			p.disconnect();
			await p.reconnect();
			await settleLong(p);
			for (const i of [O, A])
				expect(headOf(p, i)).to.equal(`next=${h + 1n} inProgress=false`);
			expect(roundStuckOf(transport(p.managers[A]), p.id)).to.equal(undefined);
		});
	});
});
