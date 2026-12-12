/**
 * #2151 E1a, contract A6 F1 to F4 (sections A1 and A2): the public start,
 * `ChannelManager.startConversion` over the transport's existing start, and
 * `LightningNode.startConversion` over the manager's.
 *
 * Unwritten code is reached through narrow casts that fail with "not
 * implemented: <name>": `ChannelManager.startConversion`,
 * `LightningNode.startConversion` and the transport's
 * `ASSET_CONVERSION_START_TEXTS`. Every text is a literal.
 */
import { expect } from 'chai';
import type { IAssetConversionTerms } from '../../src/lightning/channel';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { scratch } from './helpers/channel-type-pairs';
import {
	assetParentBranch,
	buildConversion,
	conversionExits,
	openingParent,
	retainBoth
} from './helpers/channel-type-record';
import {
	conversionTerms,
	conversionTransport,
	method
} from './helpers/conversion-modules';
import {
	abandoned,
	agreeOnTerms,
	changedRows,
	conversionPair,
	FENCE,
	held,
	sentTerms,
	sharedPair,
	tableRows,
	track,
	type IConversionPair
} from './helpers/conversion-managers';
import { releasedPair } from './helpers/conversion-two-exits';

const TEXTS = {
	notOffered: 'Asset conversion is not offered by this node',
	reference: 'Invalid asset conversion agreement reference',
	notConnected: 'Asset conversion requires a connected peer',
	notNegotiated: 'Asset conversion is not negotiated with this peer',
	held: 'A conversion of this channel is in progress',
	otherAttempt: 'Another conversion of this channel is in progress',
	pending: 'Another conversion of this channel is pending'
} as const;

/** IConversionStartResult (A1.2), mirrored while it does not exist. */
interface IStartResult {
	started: true;
	channelId: string;
	attempt: string;
	termsDigest: string;
	direction: 'to-plain' | 'to-asset';
}

type Start = (
	channelId: Buffer,
	request: { reference: unknown }
) => Promise<IStartResult>;

/** A1.2's public start on side i's manager, or a throw naming it. */
const startOf = (m: ChannelManager): Start =>
	method<[Buffer, { reference: unknown }], Promise<IStartResult>>(
		m,
		'startConversion',
		'ChannelManager'
	);

/** The transport's start texts (A2.2), or a throw naming them. */
function startTexts(): Record<string, string> {
	const texts = (
		conversionTransport() as unknown as {
			ASSET_CONVERSION_START_TEXTS?: Record<string, string>;
		}
	).ASSET_CONVERSION_START_TEXTS;
	if (!texts) throw new Error('not implemented: ASSET_CONVERSION_START_TEXTS');
	return texts;
}

const message = (e: unknown): string =>
	e instanceof Error ? e.message : String(e);

/** Side i's public start, with the link run until idle: its result or its rejection's text. */
async function publicStart(
	p: IConversionPair,
	i: 0 | 1,
	reference: unknown,
	channelId: Buffer = p.channelId
): Promise<{ result?: IStartResult; error?: string }> {
	const out: { result?: IStartResult; error?: string } = {};
	const run = (async (): Promise<void> => {
		try {
			out.result = await startOf(p.managers[i])(channelId, { reference });
		} catch (e) {
			out.error = message(e);
		}
	})();
	await p.settle();
	await run;
	return out;
}

/** What side i asked its host and put on the wire since the marks. */
function since(
	p: IConversionPair,
	i: 0 | 1,
	mark: { wire: number; log: number }
): { calls: string[]; wire: string[] } {
	return {
		calls: p.hostLog.slice(mark.log).map((c) => c.side + ':' + c.name),
		wire: p.link.sent
			.slice(mark.wire)
			.filter((m) => m.from === i && m.name.startsWith('conversion_'))
			.map((m) => m.name)
	};
}

const marks = (p: IConversionPair): { wire: number; log: number } => ({
	wire: p.link.sent.length,
	log: p.hostLog.length
});

/** Side i's public start is refused with `text`, with no host call, no terms on the wire and the channel not held. */
async function refused(
	p: IConversionPair,
	text: string,
	i: 0 | 1 = 0,
	reference: unknown = Buffer.alloc(16, 0x5e)
): Promise<void> {
	agreeOnTerms(p);
	const mark = marks(p);
	const out = await publicStart(p, i, reference);
	expect(out.error, 'side ' + i).to.equal(text);
	expect(out.result).to.equal(undefined);
	expect(since(p, i, mark), 'no host call, no terms').to.deep.equal({
		calls: [],
		wire: []
	});
	expect(held(p.managers[i], p.id), 'not held').to.equal(false);
}

describe('Asset conversion start (#2151 E1a, A6 F1 to F4: the public start)', function () {
	this.timeout(120000);
	const s = scratch('conversion-start-');
	const pairs = {
		plain: sharedPair(s, 'plain'),
		asset: sharedPair(s, 'asset')
	};
	after(() => s.release());

	for (const kind of ['plain', 'asset'] as const)
		it(`F1. ${kind} parent: resolves once the terms are sent with its five fields; the attempt is the verify context's and the digest the wire's; a 64-byte reference; the attempt runs to the fence`, async () => {
			const p = await pairs[kind]();
			const reference = Buffer.alloc(64, 0x5e);
			agreeOnTerms(p);
			const mark = marks(p);
			const told = [abandoned(p, 0).length, abandoned(p, 1).length];
			const out = await publicStart(p, 0, reference);
			expect(out.error, 'start').to.equal(undefined);
			const verify = p.hostLog
				.slice(mark.log)
				.find((c) => c.side === 0 && c.name === 'verifyConversionTerms');
			expect(verify, 'the initiator verified').to.not.equal(undefined);
			const ctx = verify!.args[0] as { attempt: Buffer };
			const terms = verify!.args[1] as IAssetConversionTerms;
			const wire = sentTerms(p, 0, mark.wire);
			const onWire = conversionTerms().assetConversionTermsDigest(
				JSON.parse(wire.bytes.toString('utf8')) as IAssetConversionTerms
			);
			expect(out.result).to.deep.equal({
				started: true,
				channelId: p.id,
				attempt: ctx.attempt.toString('hex'),
				termsDigest: onWire.toString('hex'),
				direction: kind === 'plain' ? 'to-asset' : 'to-plain'
			});
			expect(wire.attempt, "the wire's attempt").to.equal(out.result!.attempt);
			expect(
				(verify!.args[2] as Buffer).toString('hex'),
				'the verified digest'
			).to.equal(out.result!.termsDigest);
			expect(terms.agreement.reference, 'the 64 bytes').to.equal(
				reference.toString('hex')
			);
			expect(abandoned(p, 0).slice(told[0])).to.deep.equal([FENCE]);
			expect(abandoned(p, 1).slice(told[1])).to.deep.equal([FENCE]);
		});

	it('F2. a 0-byte, a 65-byte or a non-Buffer reference gets the reference text before any gate, with no host call, and no row changes on a channel with no orphan', async () => {
		const p = await pairs.plain();
		agreeOnTerms(p);
		const bad: [string, unknown][] = [
			['0 bytes', Buffer.alloc(0)],
			['65 bytes', Buffer.alloc(65, 0x5e)],
			['a hex string', '5e'.repeat(16)],
			['undefined', undefined]
		];
		const before = p.stores.map((st) => tableRows(st));
		const mark = marks(p);
		for (const [label, reference] of bad) {
			const out = await publicStart(p, 0, reference);
			expect(out.error, label).to.equal(TEXTS.reference);
		}
		// Every gate refuses these, so only a check ahead of them answers.
		const unknown = Buffer.alloc(32, 0xab);
		for (const [label, reference] of bad)
			expect(
				(await publicStart(p, 0, reference, unknown)).error,
				label + ', an unknown channel'
			).to.equal(TEXTS.reference);
		expect(since(p, 0, mark), 'no host call, no terms').to.deep.equal({
			calls: [],
			wire: []
		});
		expect(held(p.managers[0], p.id), 'not held').to.equal(false);
		for (const i of [0, 1] as const)
			expect(
				changedRows(before[i], tableRows(p.stores[i])),
				'side ' + i + ': no row changed'
			).to.deep.equal([]);
		p.disconnect();
		try {
			for (const [label, reference] of bad)
				expect(
					(await publicStart(p, 0, reference)).error,
					label + ', disconnected'
				).to.equal(TEXTS.reference);
		} finally {
			await p.reconnect();
		}
		expect(since(p, 0, mark).calls, 'still no host call').to.deep.equal([]);
	});

	describe('F3. refused with no host call', () => {
		it('not offered: a generation 5 store, and a manager with no transport', async () => {
			const p5 = await conversionPair(s, 'plain', { generations: [5, 5] });
			await refused(p5, TEXTS.notOffered);
			// A1.1: the reference check runs right after the not-offered gate.
			await refused(p5, TEXTS.notOffered, 0, Buffer.alloc(0));
			const bare = Object.create(ChannelManager.prototype) as ChannelManager;
			let error: string | undefined;
			try {
				await startOf(bare)(Buffer.alloc(32, 0xcd), {
					reference: Buffer.alloc(16, 0x5e)
				});
			} catch (e) {
				error = message(e);
			}
			expect(error, 'no transport').to.equal(TEXTS.notOffered);
		});

		it('disconnected, then started once reconnected', async () => {
			const p = await pairs.plain();
			p.disconnect();
			try {
				await refused(p, TEXTS.notConnected);
			} finally {
				await p.reconnect();
			}
			const told = abandoned(p, 0).length;
			agreeOnTerms(p);
			expect((await publicStart(p, 0, Buffer.alloc(16, 0x5e))).error).to.equal(
				undefined
			);
			expect(abandoned(p, 0).slice(told)).to.deep.equal([FENCE]);
		});

		it('not negotiated: the peer has no bit 463', async () => {
			await refused(
				await conversionPair(s, 'plain', { without463: [false, true] }),
				TEXTS.notNegotiated
			);
		});

		it('a second start while the first is at its host; the first then resolves and runs to the fence', async () => {
			const p = await pairs.asset();
			agreeOnTerms(p);
			const terms = p.hosts[0].terms;
			let answer!: () => void;
			const gate = new Promise<void>((done) => (answer = done));
			p.hosts[0].terms = async (
				ctx,
				request
			): Promise<IAssetConversionTerms> => {
				await gate;
				return terms(ctx, request);
			};
			const told = [abandoned(p, 0).length, abandoned(p, 1).length];
			const mark = marks(p);
			let first: Promise<IStartResult>;
			try {
				first = startOf(p.managers[0])(p.channelId, {
					reference: Buffer.alloc(16, 0x5e)
				});
			} catch (e) {
				first = Promise.reject(e);
			}
			const t = track(first);
			await p.settle();
			expect(since(p, 0, mark).calls, 'the first is at its host').to.deep.equal(
				['0:conversionTerms']
			);
			const second = await publicStart(p, 0, Buffer.alloc(16, 0x5e));
			expect(second.error, 'the second').to.equal(TEXTS.held);
			expect(since(p, 0, mark), 'nothing more').to.deep.equal({
				calls: ['0:conversionTerms'],
				wire: []
			});
			answer();
			await p.settle();
			await t.done;
			expect(t.error, 'the first start').to.equal(undefined);
			expect((await first).started).to.equal(true);
			expect(abandoned(p, 0).slice(told[0])).to.deep.equal([FENCE]);
			expect(abandoned(p, 1).slice(told[1])).to.deep.equal([FENCE]);
		});

		it('a released channel, at the giver and at the taker', async () => {
			const x = await releasedPair(s, 'plain');
			await refused(x.p, TEXTS.otherAttempt, x.G);
			await refused(x.p, TEXTS.otherAttempt, x.K);
		});

		it("an unreleased pending candidate, at both sides: the store's own throw, which ASSET_CONVERSION_START_TEXTS names", async () => {
			expect(startTexts().pending, 'the start text').to.equal(TEXTS.pending);
			const p = await conversionPair(s, 'asset', { rounds: 1 });
			const devices = p.stores.map((store, i) => ({ store, root: p.roots[i] }));
			const c = buildConversion(devices, p.id, {
				type: 'plain',
				stateNumber: 1,
				parent: openingParent(devices[0].store, p.id)
			});
			const parents = devices.map((d) => assetParentBranch(d.store, p.id, 1));
			retainBoth(devices, p.id, conversionExits(devices, c, parents));
			for (const i of [0, 1] as const)
				await refused(p, startTexts().pending, i);
		});
	});

	it('F4. LightningNode.startConversion forwards to the manager and broadcasts nothing; a refusal passes through', async () => {
		const id = Buffer.alloc(32, 0xcd);
		const result: IStartResult = {
			started: true,
			channelId: id.toString('hex'),
			attempt: 'ee'.repeat(32),
			termsDigest: 'ff'.repeat(32),
			direction: 'to-asset'
		};
		const seen: [string, string][] = [];
		let refuse: string | undefined = undefined;
		const fail = (): never => expect.fail('the start broadcasts nothing');
		const node = Object.assign(Object.create(LightningNode.prototype), {
			channelManager: {
				startConversion: async (
					channelId: Buffer,
					request: { reference: Buffer }
				): Promise<IStartResult> => {
					seen.push([
						channelId.toString('hex'),
						request.reference.toString('hex')
					]);
					if (refuse) throw new Error(refuse);
					return result;
				}
			},
			chainWatcher: { broadcastTransaction: fail },
			_chainBackend: { broadcastTransaction: fail }
		}) as object;
		const start = method<[Buffer, { reference: Buffer }], Promise<unknown>>(
			node,
			'startConversion',
			'LightningNode'
		);
		expect(
			await start(id, { reference: Buffer.alloc(16, 0x5e) })
		).to.deep.equal(result);
		refuse = TEXTS.notConnected;
		let error: string | undefined;
		try {
			await start(id, { reference: Buffer.alloc(1, 1) });
		} catch (e) {
			error = message(e);
		}
		expect(error).to.equal(TEXTS.notConnected);
		expect(seen).to.deep.equal([
			[id.toString('hex'), '5e'.repeat(16)],
			[id.toString('hex'), '01']
		]);
	});
});
