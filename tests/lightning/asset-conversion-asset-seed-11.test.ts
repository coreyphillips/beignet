/**
 * #2151 Step 5c2b2, contract section 4 with amendment v1.1 item 8, and the
 * mutation survivors R1, R5 and R6: in the first update round after an
 * asset record, the peer's offer must carry, for each funding source, the
 * nonce it promised: the seed's for the seed's member, and an in-era
 * splice's own construction promise (its last `tx_complete`) for a pending
 * or adopted splice of the seed state. A changed nonce is refused with
 * "Peer changed the previously promised asset update funding nonce" and
 * no round is secured. The seed member's case is also the first negative
 * pin of the base's seed nonce check.
 *
 * Side 0 adds an HTLC; side 1's offer is rewritten on the link with
 * another valid nonce for one source and signed again with side 1's node
 * key, so the promise is the only thing it breaks; side 0 refuses it.
 *
 * - On M5's fixture (P3, N = 0, a seed splice pending): the seed member's
 *   nonce (R5), and the pending child's nonce (R1, R6).
 * - On M10's fixture (P3, N = 0, child 1 adopted, candidate 2 pending):
 *   the adopted child 1's nonce (R1, R6).
 */
import { createHash } from 'crypto';
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { STUB_COIN, type IWireMessage } from './helpers/conversion-managers';
import { updateMembers } from './helpers/record-splice-host';
import {
	assetEraSplice,
	fundAssetEraSplice,
	PAIR_HEIGHT,
	recordOutpoint,
	recordsOf,
	seedRun,
	settleLong,
	type ILockRun
} from './helpers/conversion-lock';
import {
	decodeCustomMessage,
	encodeCustomMessage
} from '../../src/lightning/message/custom';
import {
	decodeAssetOpenFrame,
	encodeAssetOpenFrame
} from '../../src/lightning/message/asset-open';
import { deriveLightningKeys } from '../../src/lightning/keys/wallet-keys';
import {
	assetSpliceUpdateHead,
	assetUpdateHistory
} from '../../src/lightning/storage/asset-update-history';
import { ecc } from '../../src/utils/ecc';

/** The refusal of a changed nonce, exact. */
const CHANGED_NONCE =
	'Peer changed the previously promised asset update funding nonce';

/** Another valid nonce: the generator point and its double, compressed. */
const OTHER_NONCE =
	'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
	'02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';

const sha256 = (b: Buffer): Buffer => createHash('sha256').update(b).digest();

/**
 * Rewrite the next asset update `authorization` frame side `from` sends:
 * its offer carries `OTHER_NONCE` at source `index` (the sources in
 * outpoint order), signed again with side `from`'s node key as the engine
 * signs an offer. Returns a flag set once a frame was rewritten.
 */
function changeNextOffer(
	r: ILockRun,
	from: 0 | 1,
	index: number
): { rewritten: boolean } {
	const state = { rewritten: false };
	r.p.link.taps.push((m: IWireMessage): void => {
		if (state.rewritten || m.from !== from || m.name !== 'asset_update') return;
		const { subtype, payload } = decodeCustomMessage(m.payload);
		const f = decodeAssetOpenFrame(payload.subarray(40));
		if (f.phase !== 'authorization') return;
		if (f.offset !== 0 || f.total !== f.bytes.length)
			throw new Error('fixture: an offer in more than one frame');
		const offer = JSON.parse(f.bytes.toString()) as {
			digest: string;
			point: string;
			nonces: string[];
		};
		const nonces = [...offer.nonces];
		expect(nonces[index], 'fixture: the offer has source ' + index).to.be.a(
			'string'
		);
		nonces[index] = OTHER_NONCE;
		const data = { digest: offer.digest, point: offer.point, nonces };
		const signature = Buffer.from(
			ecc.signSchnorr(
				sha256(
					Buffer.concat([
						Buffer.from('asset-update-device-offer/v1\0'),
						Buffer.from(JSON.stringify(data))
					])
				),
				deriveLightningKeys(r.p.roots[from], 1).nodePrivateKey
			)
		).toString('hex');
		const bytes = Buffer.from(JSON.stringify({ ...data, signature }));
		m.payload = encodeCustomMessage(
			subtype,
			Buffer.concat([
				payload.subarray(0, 40),
				encodeAssetOpenFrame({
					...f,
					digest: sha256(bytes),
					total: bytes.length,
					bytes
				})
			])
		);
		state.rewritten = true;
	});
	return state;
}

/** Each side's latest secured asset state number. */
const securedOf = (r: ILockRun): (string | undefined)[] =>
	[0, 1].map(
		(i): string | undefined =>
			assetUpdateHistory(r.p.stores[i], r.p.id).latest?.height
	);

/**
 * Side 0 adds an HTLC while side 1's offer carries another nonce for
 * source `index`: side 0 reports the refusal, and neither side secures a
 * round past the seed at 0 (asserted).
 */
async function refusedRound(
	r: ILockRun,
	index: number,
	label: string
): Promise<void> {
	expect(securedOf(r), label + ': both sides are at the seed').to.deep.equal([
		'0',
		'0'
	]);
	const changed = changeNextOffer(r, 1, index);
	const mark = r.p.errors[0].length;
	let refused: string | undefined;
	try {
		await r.p.managers[0].startAssetSpliceUpdate(r.p.channelId, [
			{
				kind: 'add',
				htlc: {
					id: assetSpliceUpdateHead(r.p.stores[0], r.p.id).nextLocalId,
					offeredBy: 'local',
					amountMsat: 1_000_000n,
					paymentHash: sha256(Buffer.from(label)),
					cltvExpiry: PAIR_HEIGHT + 200,
					allocations: []
				}
			}
		] as never);
	} catch (e) {
		refused = e instanceof Error ? e.message : String(e);
	}
	for (let k = 0; k < 4; k++) await settleLong(r.p);
	expect(refused, label + ': side 0 starts the round').to.equal(undefined);
	expect(
		changed.rewritten,
		label + ": side 1's offer was rewritten on the link"
	).to.equal(true);
	// Each drive of the round reads the offer again, so the one refusal can
	// be reported more than once; nothing else is reported.
	expect(
		[...new Set(r.p.errors[0].slice(mark))],
		label + ': side 0 refuses the changed nonce, and reports nothing else'
	).to.deep.equal(['Error: ' + CHANGED_NONCE]);
	expect(
		securedOf(r),
		label + ': neither side secures a round past the seed'
	).to.deep.equal(['0', '0']);
}

/** The position of `outpoint` among `all`, in the sources' outpoint order. */
const sourceIndex = (outpoint: string, all: readonly string[]): number =>
	[...all].sort((a, b): number => a.localeCompare(b)).indexOf(outpoint);

describe("Asset splices at an asset record seed 11 (#2151 Step 5c2b2, section 4: the first round's nonce refusal)", function () {
	this.timeout(180000);
	const s = scratch('conversion-asset-seed-11-');
	after((): void => s.release());
	afterEach((): void => {
		STUB_COIN.salt = '';
	});

	for (const source of ['the seed member', 'the pending child'] as const)
		it(
			"M5's fixture (P3, N = 0), " +
				source +
				"'s nonce changed. the first round after the record over a pending seed splice refuses the peer's offer with the changed nonce text, and no round is secured",
			async (): Promise<void> => {
				const label = 'M5 ' + source;
				const r = await seedRun(s, 'P3', label);
				const record = recordOutpoint(recordsOf(r, 0).at(-1)!);
				const child = await fundAssetEraSplice(r, label);
				// The pair's update host asserts the members it is shown.
				updateMembers(r.p, 2);
				await refusedRound(
					r,
					sourceIndex(source === 'the seed member' ? record : child.outpoint, [
						record,
						child.outpoint
					]),
					label
				);
			}
		);

	it("M10's fixture (P3, N = 0), the adopted child 1's nonce changed. the first round after the record over child 1 and a pending candidate 2 refuses the peer's offer with the changed nonce text, and no round is secured", async (): Promise<void> => {
		const label = 'M10 adopted child';
		const r = await seedRun(s, 'P3', label);
		const first = await assetEraSplice(r, label + ' first');
		const second = await fundAssetEraSplice(r, label + ' second');
		// The pair's update host asserts the members it is shown.
		updateMembers(r.p, 2);
		await refusedRound(
			r,
			sourceIndex(first.outpoint, [first.outpoint, second.outpoint]),
			label
		);
	});
});
