/**
 * #2187 Step 3a, contract section 11, the wire: the version 2 intent codec,
 * its bounds, the malformed fail's two forms, the version 2 batch digest,
 * and the `layout_refused` frame (sections 3.2, 3.4, 5.1 and v1.1
 * SHOULD-3).
 *
 * - W1: vectors for each change kind in version 2, re-encoded exactly; the
 *   version 1 vector is byte for byte as at the base (guard).
 * - W2: each bound at and one over it.
 * - W3: 13 adds with full records at 20-digit fields fit; 14 do not.
 * - W4: the malformed fail as a 34-byte version 1 fail and back.
 * - W5: the version 2 digest binds the onion and the record; the version 1
 *   digest keeps its formula (guard).
 * - W6: the refusal frame, its bounds, phase 9 on subtype 96, and its
 *   reason under BOLT 1's string rules.
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import * as ecc from '@bitcoinerlab/secp256k1';
import { AssetOpeningSession } from '../../src/lightning/channel/asset-opening-session';
import {
	decodeAssetOpenFrame,
	encodeAssetOpenFrame,
	type IAssetOpenFrame
} from '../../src/lightning/message/asset-open';
import { BeignetCustomSubtype } from '../../src/lightning/message/custom';
import type { AssetUpdateChange } from '../../src/lightning/channel/asset-splice-update-provider';
import {
	ASSET,
	PHASE,
	decodeIntent,
	declineReasonOf,
	encodeIntent,
	fail,
	fee,
	fulfil,
	hashOf,
	malformed,
	malformedAsFail,
	malformedOf,
	onionOf,
	paymentsHost,
	paymentsWorld,
	preimageOf,
	readIntent,
	recordOf,
	refusalPayload,
	v1Add,
	v2Add
} from './helpers/asset-payments-round';

const ID = 'ab'.repeat(32);
const SHA = Buffer.alloc(32, 0x11);
const sha = (b: Buffer): Buffer => createHash('sha256').update(b).digest();
const hex = (b: Buffer): string => b.toString('hex');
const json = (v: unknown): Buffer => Buffer.from(JSON.stringify(v));
/** The add of v2Add(id, n, record) as the initiator writes it, by hand. */
const addFields = (id: bigint, n: number): unknown[] => [
	'add',
	'initiator',
	String(id),
	'5000000',
	hex(hashOf(n)),
	601000,
	[[ASSET, '3']]
];
const thrown = (fn: () => unknown): string => {
	try {
		fn();
		return 'no error';
	} catch (e) {
		return (e as Error).message;
	}
};

describe('Routed asset payments: the version 2 wire (#2187 Step 3a, section 11, W1 to W6)', function () {
	this.timeout(120000);

	it('W1. vectors for add, fulfill, fail, malformed and fee in version 2 re-encode exactly', () => {
		const record = Buffer.from('c0ffee01', 'hex');
		const changes: AssetUpdateChange[] = [
			v2Add(5n, 1, record),
			v2Add(6n, 2),
			fulfil(3n, 9),
			fail(4n, Buffer.from('0707', 'hex')),
			malformed('peer', 7n, SHA, 0xc005),
			fee(1000)
		];
		const vector = json([
			2,
			ID,
			[
				[...addFields(5n, 1), hex(onionOf(1)), 'c0ffee01'],
				[...addFields(6n, 2), hex(onionOf(2)), ''],
				['fulfill', 'acceptor', '3', hex(preimageOf(9))],
				['fail', 'acceptor', '4', '0707'],
				['malformed', 'acceptor', '7', hex(SHA), 49157],
				['fee', 1000]
			]
		]);
		expect(hex(encodeIntent(ID, true, changes, 2)), 'v2 encoding').to.equal(
			hex(vector)
		);
		const read = readIntent(ID, true, vector);
		expect(read.version).to.equal(2);
		const [a, b, , , m] = read.changes as (AssetUpdateChange & {
			onion?: Buffer;
			hostRecord?: Buffer;
			sha256OfOnion?: Buffer;
			failureCode?: number;
		})[];
		expect(hex(a.onion!), 'onion byte for byte').to.equal(hex(onionOf(1)));
		expect(hex(a.hostRecord!), 'record byte for byte').to.equal('c0ffee01');
		expect(b.hostRecord!.length, 'an empty record decodes as 0 bytes').to.equal(
			0
		);
		expect(m.kind).to.equal('malformed');
		expect([hex(m.sha256OfOnion!), m.failureCode]).to.deep.equal([
			hex(SHA),
			0xc005
		]);
		expect(hex(encodeIntent(ID, true, read.changes, 2)), 're-encoded').to.equal(
			hex(vector)
		);
	});

	it('W1. the version 1 vector is byte for byte as at the base (guard, green at base; its control is the version 2 vector above)', () => {
		const v1 = [
			v1Add(5n, 1),
			fulfil(3n, 9),
			fail(4n, Buffer.from('0707', 'hex')),
			fee(1000)
		];
		const v1Vector = json([
			1,
			ID,
			[
				addFields(5n, 1),
				['fulfill', 'acceptor', '3', hex(preimageOf(9))],
				['fail', 'acceptor', '4', '0707'],
				['fee', 1000]
			]
		]);
		expect(hex(encodeIntent(ID, true, v1, 1)), 'v1 encoding').to.equal(
			hex(v1Vector)
		);
		expect(decodeIntent(ID, true, v1Vector)).to.have.length(4);
	});

	it('W2. each bound at and one over it: onion, record, malformed code, change count, intent size, case, and each version shape', () => {
		const add = (onion: string, record: string): Buffer =>
			json([2, ID, [[...addFields(0n, 1), onion, record]]]);
		const onion = hex(onionOf(1));
		expect(
			readIntent(ID, true, add(onion, '')).version,
			'onion 1,366'
		).to.equal(2);
		for (const [label, o] of [
			['1,365', onion.slice(2)],
			['1,367', onion + '00'],
			['empty', ''],
			['uppercase', onion.toUpperCase()]
		])
			expect(
				thrown(() => readIntent(ID, true, add(o, ''))),
				'onion ' + label
			).to.equal('Invalid asset update value');
		const r1024 = '5a'.repeat(1024);
		expect(
			(
				readIntent(ID, true, add(onion, r1024)).changes[0] as {
					hostRecord?: Buffer;
				}
			).hostRecord?.length,
			'record 1,024'
		).to.equal(1024);
		expect(
			thrown(() => readIntent(ID, true, add(onion, r1024 + '5a'))),
			'record 1,025'
		).to.equal('Invalid asset update value');
		expect(
			thrown(() => readIntent(ID, true, add(onion, 'AB'))),
			'record uppercase'
		).to.equal('Invalid asset update value');
		const bad = (code: number): string =>
			thrown(() =>
				readIntent(
					ID,
					true,
					json([2, ID, [['malformed', 'acceptor', '1', hex(SHA), code]]])
				)
			);
		expect(bad(32768), 'code 32,768').to.equal('no error');
		expect(bad(65535), 'code 65,535').to.equal('no error');
		expect(bad(32767), 'code 32,767').to.equal(
			'Unknown or malformed asset update operation'
		);
		expect(bad(65536), 'code 65,536').to.equal(
			'Unknown or malformed asset update operation'
		);
		// Mutation pins: a code that is not an integer, a sixth field and a
		// 31-byte onion hash.
		expect(bad(40000.5), 'code 40,000.5').to.equal(
			'Unknown or malformed asset update operation'
		);
		expect(
			thrown(() =>
				readIntent(
					ID,
					true,
					json([2, ID, [['malformed', 'acceptor', '1', hex(SHA), 49157, 0]]])
				)
			),
			'a 6-field malformed'
		).to.equal('Unknown or malformed asset update operation');
		expect(
			thrown(() =>
				readIntent(
					ID,
					true,
					json([
						2,
						ID,
						[['malformed', 'acceptor', '1', hex(SHA).slice(2), 49157]]
					])
				)
			),
			'a 31-byte onion hash'
		).to.equal('Invalid asset update value');
		// The change count.
		const fees = (n: number): AssetUpdateChange[] =>
			Array.from({ length: n }, () => fee(300));
		expect(encodeIntent(ID, true, fees(967), 2)[1], '967 changes').to.equal(
			'2'.charCodeAt(0)
		);
		expect(
			thrown(() => encodeIntent(ID, true, fees(968), 2)),
			'968 changes'
		).to.equal('Invalid asset update intent');
		expect(
			thrown(() =>
				readIntent(ID, true, json([2, ID, Array(968).fill(['fee', 300])]))
			),
			'968 decoded'
		).to.equal('Wrong asset update intent or channel');
		// The size: one fail whose reason brings the intent to 65,533 and 65,534 bytes.
		const sized = (total: number): Buffer[] => {
			for (const id of ['1', '10']) {
				const overhead = json([2, ID, [['fail', 'acceptor', id, '']]]).length;
				if ((total - overhead) % 2 === 0)
					return [Buffer.alloc((total - overhead) / 2, 0x33), Buffer.from(id)];
			}
			throw new Error('unreachable');
		};
		for (const [total, expected] of [
			[65533, 'no error'],
			[65534, 'Asset update intent exceeds its wire limit']
		] as const) {
			const [reason, id] = sized(total);
			expect(
				thrown(() =>
					encodeIntent(ID, true, [fail(BigInt(id.toString()), reason)], 2)
				),
				total + ' bytes'
			).to.equal(expected);
		}
		// Each version's shapes.
		const nine = json([1, ID, [[...addFields(0n, 1), onion, '']]]);
		const malformedV1 = json([
			1,
			ID,
			[['malformed', 'acceptor', '1', hex(SHA), 49157]]
		]);
		const seven = json([2, ID, [addFields(0n, 1)]]);
		for (const [label, bytes] of [
			['a 9-field add in version 1', nine],
			['a malformed in version 1', malformedV1],
			['a 7-field add in version 2', seven]
		] as const)
			expect(
				thrown(() => readIntent(ID, true, bytes)),
				label
			).to.equal('Unknown or malformed asset update operation');
		for (const [label, change] of [
			['an onion', v2Add(0n, 1)],
			['a record alone', { ...v1Add(0n, 1), hostRecord: Buffer.alloc(1) }],
			['a malformed', malformed('peer', 1n, SHA, 0xc005)]
		] as const)
			expect(
				thrown(() => encodeIntent(ID, true, [change as AssetUpdateChange], 1)),
				'version 1 with ' + label
			).to.equal('Asset update change needs intent version 2');
		expect(
			thrown(() => encodeIntent(ID, true, [v1Add(0n, 1)], 2)),
			'a version 2 add needs its onion'
		).to.equal('Invalid asset update value');
	});

	it('W3. 13 adds with one issuance and a 1,024-byte record at 20-digit ids, msat and units encode; 14 do not', () => {
		const big = 18446744073709551615n;
		const adds = (n: number): AssetUpdateChange[] =>
			Array.from({ length: n }, (_, k) =>
				v2Add(big - BigInt(k), k + 1, recordOf(k, 1024), {
					amountMsat: big,
					cltvExpiry: 499999999,
					allocations: [{ assetId: ASSET, units: big }]
				})
			);
		const thirteen = encodeIntent(ID, true, adds(13), 2);
		expect(thirteen.length).to.be.at.most(65533);
		expect(readIntent(ID, true, thirteen).changes).to.have.length(13);
		expect(thrown(() => encodeIntent(ID, true, adds(14), 2))).to.equal(
			'Asset update intent exceeds its wire limit'
		);
	});

	it('W4. a malformed fail goes as a 34-byte fail and reads back; 33, 35 and a code without BADONION read as none', () => {
		const m = malformed('peer', 3n, SHA, 0xc005);
		const f = malformedAsFail(m) as AssetUpdateChange & { reason: Buffer };
		expect({ ...f, reason: hex(f.reason) }).to.deep.equal({
			kind: 'fail',
			offeredBy: 'peer',
			id: 3n,
			reason: hex(SHA) + 'c005'
		});
		const back = malformedOf(f.reason)!;
		expect([hex(back.sha256OfOnion), back.failureCode]).to.deep.equal([
			hex(SHA),
			0xc005
		]);
		expect(malformedOf(f.reason.subarray(0, 33)), '33 bytes').to.equal(
			undefined
		);
		expect(
			malformedOf(Buffer.concat([f.reason, Buffer.of(0)])),
			'35 bytes'
		).to.equal(undefined);
		expect(
			malformedOf(Buffer.concat([SHA, Buffer.from('4005', 'hex')])),
			'no BADONION'
		).to.equal(undefined);
		// It travels as a version 1 fail, as the base encodes one.
		expect(
			decodeIntent(ID, true, encodeIntent(ID, true, [f], 1))[0]
		).to.deep.include({
			kind: 'fail'
		});
	});

	it('W5. the version 2 digest binds each onion and record byte, and so does the device offer', async () => {
		const w = await paymentsWorld();
		try {
			const d = w.f.devices[0];
			const batch = (changes: AssetUpdateChange[], version?: 1 | 2): unknown =>
				(
					d.store.assetSpliceUpdateBatch as unknown as (
						...a: unknown[]
					) => unknown
				)(
					w.id,
					d.party.root,
					1n,
					changes,
					() => 600900,
					...(version === undefined ? [] : [version])
				);
			const digestOf = (b: unknown): string => (b as { digest: string }).digest;
			const record = recordOf(1, 16);
			const a = batch([v2Add(0n, 1, record)], 2);
			const onionFlip = {
				...v2Add(0n, 1, record),
				onion: Buffer.from(onionOf(1))
			} as AssetUpdateChange & { onion: Buffer };
			onionFlip.onion[700] ^= 1;
			const recordFlip = v2Add(0n, 1, Buffer.from(record).fill(0x7f, 15));
			const digests = [a, batch([onionFlip], 2), batch([recordFlip], 2)].map(
				digestOf
			);
			expect(new Set(digests).size, 'three distinct digests').to.equal(3);
			// The device offer of the version 2 round signs its digest.
			const offer = JSON.parse(
				(a as { offer(): Buffer }).offer().toString()
			) as {
				digest: string;
				point: string;
				nonces: string[];
				signature: string;
			};
			expect(offer.digest).to.equal(digests[0]);
			const signed = (digest: string): Buffer =>
				sha(
					Buffer.concat([
						Buffer.from('asset-update-device-offer/v1\0'),
						json({ digest, point: offer.point, nonces: offer.nonces })
					])
				);
			expect(
				ecc.verifySchnorr(
					signed(offer.digest),
					Buffer.from(d.party.binding.nodeId, 'hex').subarray(1),
					Buffer.from(offer.signature, 'hex')
				),
				'the offer signs the version 2 digest'
			).to.equal(true);
			expect(
				hex(signed(digests[1])),
				'an onion byte moves the signed bytes'
			).to.not.equal(hex(signed(digests[0])));
			expect(
				hex(signed(digests[2])),
				'a record byte moves the signed bytes'
			).to.not.equal(hex(signed(digests[0])));
			expect(w.stages(0, 1), 'the version 2 stage').to.deep.equal([
				'intent-v2',
				'offer'
			]);
		} finally {
			w.close();
		}
	});

	it('W5. the version 1 digest keeps its base formula (guard, green at base; its control is the version 2 digest above)', async () => {
		const w = await paymentsWorld();
		try {
			const d = w.f.devices[0];
			const v1 = d.store.assetSpliceUpdateBatch(
				w.id,
				d.party.root,
				1n,
				[v1Add(0n, 1)],
				() => 600900
			) as unknown;
			const digestOf = (b: unknown): string => (b as { digest: string }).digest;
			const i = v1 as {
				height: bigint;
				prior?: { digest: string };
				next: { feerate: number };
				localPoint: Buffer;
				peerPoint: Buffer;
				sources: {
					funding: { fundingTxHex: string; fundingOutputIndex: number };
					root: string;
					localBalanceMsat: bigint;
					remoteBalanceMsat: bigint;
				}[];
			};
			const { Transaction } = await import('bitcoinjs-lib');
			const members = i.sources.map((s) => [
				Transaction.fromHex(s.funding.fundingTxHex).getId() +
					':' +
					s.funding.fundingOutputIndex,
				s.root,
				String(s.localBalanceMsat),
				String(s.remoteBalanceMsat)
			]);
			const formula = sha(
				Buffer.concat([
					Buffer.from('asset-update-batch/v1\0'),
					json([
						w.id,
						'1',
						i.prior?.digest ?? null,
						i.next.feerate,
						[[...addFields(0n, 1).slice(0, 6), [[ASSET, '3']]]],
						[hex(i.localPoint), hex(i.peerPoint)],
						members
					])
				])
			);
			expect(digestOf(v1), 'the version 1 formula').to.equal(hex(formula));
		} finally {
			w.close();
		}
	});

	describe('W6. layout_refused', () => {
		const A = Buffer.alloc(32, 0x5e);
		const frameOf = (reason: Buffer): Buffer =>
			refusalPayload(ID, 1n, A, reason).subarray(40);
		const REFUSED = 'layout_refused' as IAssetOpenFrame['phase'];

		it('its vector, its 1 to 256 byte reason, and phase 9 refused on subtype 96', () => {
			const raw = frameOf(Buffer.from('nope'));
			expect(
				hex(
					encodeAssetOpenFrame({
						phase: REFUSED,
						attempt: A,
						digest: A,
						total: 4,
						offset: 0,
						bytes: Buffer.from('nope')
					})
				)
			).to.equal(hex(raw));
			expect(raw[1]).to.equal(9);
			const f = decodeAssetOpenFrame(raw);
			expect([f.phase, f.bytes.toString()]).to.deep.equal([REFUSED, 'nope']);
			for (const size of [0, 257])
				expect(
					thrown(() => decodeAssetOpenFrame(frameOf(Buffer.alloc(size, 0x61)))),
					size + ' bytes'
				).to.equal('Invalid asset update refusal frame');
			expect(
				thrown(() => decodeAssetOpenFrame(frameOf(Buffer.alloc(256, 0x61))))
			).to.equal('no error');
			const offset = Buffer.from(raw);
			offset.writeUInt32BE(1, 70);
			expect(
				thrown(() => decodeAssetOpenFrame(offset)),
				'offset 1'
			).to.equal('Invalid asset update refusal frame');
			const short = Buffer.from(raw);
			short.writeUInt32BE(5, 66);
			expect(
				thrown(() => decodeAssetOpenFrame(short)),
				'total over the bytes'
			).to.equal('Invalid asset update refusal frame');
			// Phase 9 on subtype 96, as the conversion wire test reaches the session.
			const stops: string[] = [];
			const session = Object.assign(
				Object.create(AssetOpeningSession.prototype) as object,
				{
					ctx: { attempt: A },
					stopped: false,
					paused: false,
					chunks: new Map(),
					hashes: new Map(),
					read: (): null => null,
					save: (): void => {
						stops.push('saved');
					},
					enqueue: (): void => {
						stops.push('enqueued');
					},
					stop: (reason: string): void => {
						stops.push(reason);
					}
				}
			) as unknown as AssetOpeningSession;
			session.custom(BeignetCustomSubtype.ASSET_OPEN, raw);
			expect(stops).to.deep.equal(['Unexpected asset opening phase']);
		});

		it('its reason under BOLT 1: a newline goes escaped, a long reason is cut on a code point, and a control character is reported escaped (v1.1 SHOULD-3)', async () => {
			let refusal = 'bad\nline';
			const w = await paymentsWorld({
				payments: [true, true],
				hosts: (i) =>
					paymentsHost(i, i === 1 ? { refuse: (): string => refusal } : {})
			});
			try {
				const reasons = (): string[] =>
					w.sent
						.filter((m) => m.from === 1 && m.phase === PHASE.layout_refused)
						.map((m) => m.payload!.subarray(40 + 74).toString('utf8'));
				expect(await w.pay(0, [v2Add(0n, 1)])).to.equal('resolved');
				await w.drain();
				expect(reasons(), 'a newline is escaped').to.deep.equal([
					'bad\\x0aline'
				]);
				refusal = 'a' + 'é'.repeat(200);
				expect(await w.pay(0, [v2Add(0n, 2)])).to.equal('resolved');
				await w.drain();
				const long = w.sent.filter(
					(m) => m.from === 1 && m.phase === PHASE.layout_refused
				)[1];
				const bytes = long.payload!.subarray(40 + 74);
				expect(bytes.length, 'cut back to a code point boundary').to.equal(255);
				expect(bytes.toString('utf8')).to.equal('a' + 'é'.repeat(127));
				expect(reasons()).to.have.length(2);
				// A received reason with a control character is reported escaped.
				expect(
					w.remembered(0, 1),
					'nothing stands at height 1 after two refusals'
				).to.equal(undefined);
				expect(await w.pay(0, [v2Add(0n, 3)]), 'a third round').to.equal(
					'resolved'
				);
				w.dropPhases(1);
				await w.drain();
				const standing = w.remembered(0, 1)!;
				w.inject(
					1,
					refusalPayload(
						w.id,
						1n,
						Buffer.from(standing.entry.attempt, 'hex'),
						Buffer.from('x\u0007y')
					)
				);
				await w.drain();
				expect(w.errors[0].at(-1)).to.equal(
					'Error: Asset update refused by the peer: x\\x07y'
				);
				expect(
					declineReasonOf(Buffer.from('ok reason')),
					'a clean reason as is'
				).to.equal('ok reason');
			} finally {
				w.close();
			}
		});
	});
});
