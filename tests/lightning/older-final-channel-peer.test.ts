/**
 * A final channel whose side comes back with an older copy of its data and
 * meets its peer (#2434): two channel managers, one of them over a wallet file
 * that was put back to an earlier state. It signs nothing more, whatever is
 * asked of it, and only tells the peer how far it is itself.
 */
import type { BIP32Interface } from 'bip32';
import { expect } from 'chai';
import path from 'path';
import type { ChannelResult } from '../../src/lightning/channel/types';
import type { IChannelInfo } from '../../src/lightning/node/types';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { generateFromSeed, MAX_INDEX } from '../../src/lightning/keys/shachain';
import {
	decodeChannelReestablishMessage,
	encodeChannelReestablishMessage,
	type IChannelReestablishMessage
} from '../../src/lightning/message/channel-reestablish';
import { MessageType } from '../../src/lightning/message/types';
import { finalBranchReaders } from '../../src/lightning/storage/final-branch-readers';
import {
	finalDataLoss,
	provesFinalDataLoss
} from '../../src/lightning/storage/final-data-loss';
import {
	finalChannelKeys,
	finalNetworkOf
} from '../../src/lightning/storage/final-wallet-network';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { run, SCRIPTS } from './helpers/asset-close-run';
import {
	assetTypePair,
	keepFile,
	plainTypePair,
	scratch,
	type Scratch
} from './helpers/channel-type-pairs';
import { fundingPair, startFunding } from './helpers/conversion-funding';
import {
	adoptBoth,
	ERA_SPLICE_OUT,
	lockRunOf
} from './helpers/conversion-lock';
import {
	conversionInit,
	conversionPair,
	PAIR_HEIGHT,
	startConversion,
	updateRound,
	type IConversionPair
} from './helpers/conversion-managers';

const KINDS = ['plain', 'asset'] as const;
type Kind = (typeof KINDS)[number];
const LOSS = 'Peer proved a later commitment; original exit is unsafe';

const pairOf = async (s: Scratch, kind: Kind): Promise<IConversionPair> =>
	kind === 'plain' ? conversionPair(s, 'plain') : (await run(s, 6)).p;

/** Side `i` comes back with its files of before `since`, and meets the peer. */
async function comesBack(
	p: IConversionPair,
	i: 0 | 1,
	since: () => Promise<unknown>
): Promise<void> {
	const putBack = keepFile(p.stores[i]);
	await since();
	p.crash(i, {
		reopen: true,
		afterCrash: (): void => putBack(p.stores[i])
	});
	for (const list of [...p.errors, ...p.broadcasts]) list.length = 0;
	p.link.sent.length = 0;
	await p.reconnect();
}

/** The names of what side `i` sent to the peer since the last call. */
function said(p: IConversionPair, i: 0 | 1): string[] {
	const names = p.link.sent.filter(({ from }) => from === i);
	p.link.sent.length = 0;
	return names.map(({ name }) => name);
}

/** This side's secret of its commitment `n`. */
function secretOf(
	store: SqliteStorage,
	root: BIP32Interface,
	id: string,
	n: bigint
): Buffer {
	const { channelKeyIndex } = store.loadFinalOpeningSession(id)!;
	const keys = finalChannelKeys(finalNetworkOf(store), root, channelKeyIndex);
	return generateFromSeed(keys.perCommitmentSeed, MAX_INDEX - n);
}

const row = (p: IConversionPair, i: 0 | 1): IChannelInfo =>
	p.managers[i].finalOpeningInfo(p.channelId)[0];

function expectOlder(p: IConversionPair, i: 0 | 1): void {
	const { state, localDataLoss, htlcUsable, spendableOutboundMsat } = row(p, i);
	expect({
		state,
		localDataLoss,
		htlcUsable,
		spendableOutboundMsat
	}).to.deep.equal({
		state: 'ERRORED',
		localDataLoss: true,
		htlcUsable: false,
		spendableOutboundMsat: 0n
	});
}

const must = ({ ok, error }: ChannelResult): void => {
	if (!ok) throw new Error(error);
};
/** What a person or the node can ask of a channel, and why it is refused. */
const ASKS: {
	what: string;
	ask: (p: IConversionPair, i: 0 | 1) => unknown;
	refused: Record<Kind, RegExp>;
}[] = [
	{
		what: 'force close',
		ask: (p, i) => must(p.managers[i].forceClose(p.channelId, SCRIPTS[i])),
		refused: { plain: /later commitment/, asset: /later commitment/ }
	},
	{
		what: 'close with the peer',
		ask: (p, i) =>
			must(p.managers[i].initiateShutdown(p.channelId, SCRIPTS[i])),
		refused: { plain: /later commitment/, asset: /needs a connected peer/ }
	},
	{
		what: 'update',
		ask: (p, i) =>
			p.kind === 'plain'
				? must(p.managers[i].updateChannelFee(p.channelId, 700))
				: p.managers[i].startAssetSpliceUpdate(p.channelId, [
						{ kind: 'fee', feeratePerKw: 1900 }
				  ]),
		refused: { plain: /later commitment/, asset: /requires an established/ }
	},
	{
		what: 'splice',
		ask: (p, i) =>
			p.kind === 'plain'
				? p.managers[i].startFinalSplice(p.channelId, ERA_SPLICE_OUT)
				: p.managers[i].startAssetSplice(p.channelId, {
						fundingFeeratePerkw: 1000,
						minimumDepth: 3
				  }),
		refused: { plain: /requires live funding/, asset: /./ }
	},
	{
		what: 'switch',
		ask: (p, i) =>
			startConversion(p.managers[i], p.channelId, {
				reference: Buffer.alloc(32, 1)
			}),
		refused: { plain: /a connected peer/, asset: /a connected peer/ }
	}
];

/** Ask for everything. Nothing goes to the peer or to the chain. */
async function expectNothingSigned(
	p: IConversionPair,
	i: 0 | 1,
	kind: Kind = p.kind
): Promise<void> {
	said(p, i);
	for (const { what, ask, refused } of ASKS) {
		const error = await Promise.resolve()
			.then(() => ask(p, i))
			.then(
				() => 'nothing: it is done',
				(e: Error) => e.message
			);
		expect(error, what).to.match(refused[kind]);
		await p.settle();
		expect(said(p, i), what + ' to the peer').to.deep.equal([]);
	}
	expect(p.broadcasts[i], 'to the chain').to.have.length(0);
}

describe('A final channel that comes back with older data', function () {
	this.timeout(300_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('older-peer-');
	});
	afterEach((): void => {
		s.release();
	});

	for (const kind of KINDS)
		for (const [i, copy, since] of [
			[0, 0, 1],
			[1, 1, 2]
		] as const)
			it(`signs nothing: ${kind}, side ${i}, a copy of state ${copy}, ${since} behind`, async () => {
				const p = await pairOf(s, kind);
				for (let n = 0; n < copy; n++) await updateRound(p);
				await comesBack(p, i, async () => {
					for (let n = 0; n < since; n++) await updateRound(p);
				});
				expect(said(p, i)).to.deep.equal(['CHANNEL_REESTABLISH']);
				expect(p.errors[i]).to.include(LOSS);
				expectOlder(p, i);
				await expectNothingSigned(p, i);
				// The plain peer closes when it hears how far this side is.
				expect(p.broadcasts[1 - i]).to.have.length(kind === 'plain' ? 1 : 0);
				expect(row(p, (1 - i) as 0 | 1).localDataLoss).to.equal(undefined);
			});

	for (const kind of KINDS)
		it(`signs nothing: ${kind}, switched to the other type since the copy`, async () => {
			const p = await fundingPair(s, kind);
			await comesBack(p, 0, async () => {
				await startFunding(p, 0);
				await adoptBoth(await lockRunOf(p));
				await updateOf(p, kind === 'plain' ? 'asset' : 'plain');
			});
			expect(p.broadcasts[0], 'to the chain').to.have.length(0);
			expectOlder(p, 0);
			await expectNothingSigned(p, 0);
		});

	for (const kind of KINDS)
		it(`tells the peer again at each connection, and does not go on when it takes its word back: ${kind}`, async () => {
			const p = await pairOf(s, kind);
			await updateRound(p);
			await comesBack(p, 0, () => updateRound(p));
			// What the peer would say if it were no further than the copy.
			const { payload } = p.link.sent.find(
				({ from, name }) => from === 1 && name === 'CHANNEL_REESTABLISH'
			)!;
			const fits: IChannelReestablishMessage = {
				...decodeChannelReestablishMessage(payload, { finalTaproot: true }),
				nextCommitmentNumber: 2n,
				nextRevocationNumber: 1n,
				yourLastPerCommitmentSecret: secretOf(p.stores[0], p.roots[0], p.id, 0n)
			};
			for (const again of [
				(): Promise<void> => p.reconnect(),
				(): Promise<void> => p.restart(0)
			]) {
				p.disconnect();
				said(p, 0);
				await again();
				expect(said(p, 0)).to.deep.equal(['CHANNEL_REESTABLISH']);
				expectOlder(p, 0);
			}
			// A connection in which it says that alone.
			p.disconnect();
			p.link.drop({ from: 1, name: 'CHANNEL_REESTABLISH' });
			await p.reconnect();
			p.link.clearRules();
			p.link.inject(
				1,
				MessageType.CHANNEL_REESTABLISH,
				encodeChannelReestablishMessage(fits)
			);
			await p.settle();
			expectOlder(p, 0);
			await expectNothingSigned(p, 0);
		});

	for (const kind of KINDS)
		it(`does not stop a start, also of a copy from the middle of a switch: ${kind}`, async () => {
			for (const messages of [10, 20, 30]) {
				const p = await fundingPair(s, kind);
				let n = 0;
				p.link.drop(() => ++n > messages);
				await startFunding(p, 0);
				expect(n, 'the switch had more to say').to.be.greaterThan(messages);
				p.crash(0, {
					reopen: true,
					afterCrash: () =>
						finalBranchReaders(p.stores[0])!.markFinalDataLoss(p.id)
				});
				p.link.clearRules();
				said(p, 0);
				await p.reconnect();
				p.managers[0].handleNewBlock(PAIR_HEIGHT + 1);
				await p.settle();
				expect(said(p, 0)).to.deep.equal(['CHANNEL_REESTABLISH']);
				expect(p.broadcasts[0], 'to the chain').to.have.length(0);
				expectOlder(p, 0);
			}
		});

	it('signs nothing by its store, whoever asks it', async () => {
		const { id, devices } = await assetTypePair(s, 2);
		const [{ store, root }] = devices;
		const channelId = Buffer.from(id, 'hex');
		const asks: Record<string, () => unknown> = {
			'an exit': () => store.loadFinalFundingExits(id),
			'an update': () =>
				store.assetSpliceUpdateBatch(id, root, 3n, [], () => 100),
			'a splice': () =>
				store.assetSpliceSignatureRound(
					root,
					{ channelId } as never,
					{} as never,
					0
				),
			'a close': () => store.assetCloseStep(id, root, () => undefined),
			'a switch': () =>
				(
					store as unknown as {
						recordConversionAttempt(id: string, fields: object): number;
					}
				).recordConversionAttempt(id, {})
		};
		finalBranchReaders(store)!.markFinalDataLoss(id);
		for (const [what, ask] of Object.entries(asks))
			expect(ask, what).to.throw(LOSS);
	});

	it('is not said by a copy of the wallet, which does not read how far its channels are', async () => {
		const { id, stores, sides } = plainTypePair(s, 2);
		const file = path.join(s.dir(), 'copy.db');
		await stores[0].backup(file);
		const copy = SqliteStorage.openFinalWallet(file, sides[0].binding);
		s.closing(() => copy.close());
		const word = stores[1].finalUpdateReestablish(id, sides[1].root);
		expect(provesFinalDataLoss(copy, id, sides[0].root, word)).to.equal(false);
		expect(finalDataLoss(copy, id)).to.equal(undefined);
	});

	describe('is known by its own secret, which the peer shows', () => {
		for (const kind of KINDS)
			it(kind, async () => {
				const { id, devices } =
					kind === 'plain' ? plainTypePair(s, 2) : await assetTypePair(s, 2);
				const [{ store, root }] = devices;
				const secret = (n: bigint): Buffer => secretOf(store, root, id, n);
				const point = getPublicKey(Buffer.alloc(32, 9));
				const msg = (
					revoked: bigint,
					shown: Buffer
				): IChannelReestablishMessage => ({
					channelId: Buffer.from(id, 'hex'),
					nextCommitmentNumber: revoked + 1n,
					nextRevocationNumber: revoked,
					yourLastPerCommitmentSecret: shown,
					myCurrentPerCommitmentPoint: point
				});
				const { revoked } = finalBranchReaders(store)!.finalOwnStates(id);
				const next = BigInt(revoked) + 1n;
				for (const [what, message] of [
					['its state', msg(next - 1n, secret(next - 2n))],
					['a number alone', msg(next, Buffer.alloc(32))],
					['another secret', msg(next, secret(next - 2n))],
					['a secret of its own', msg(next + 3n, secret(next - 1n))],
					['a number that no channel has', msg(2n ** 64n - 1n, secret(0n))],
					[
						'its commitments alone',
						{ ...msg(next - 1n, secret(next - 2n)), nextCommitmentNumber: 9n }
					],
					[
						'another channel',
						{ ...msg(next, secret(next - 1n)), channelId: Buffer.alloc(32) }
					]
				] as const) {
					expect(provesFinalDataLoss(store, id, root, message), what).to.equal(
						false
					);
					expect(finalDataLoss(store, id), what).to.equal(undefined);
				}
				expect(store.loadFinalFundingExits(id)).to.have.length(1);
				expect(
					provesFinalDataLoss(store, id, root, msg(next, secret(next - 1n)))
				).to.equal(true);
				expect(finalDataLoss(store, id)).to.deep.equal({ point });
				expect(() => store.loadFinalFundingExits(id)).to.throw(LOSS);
				// It stays, with the point of the latest proof.
				const later = getPublicKey(Buffer.alloc(32, 8));
				const further = {
					...msg(next + 5n, secret(next + 4n)),
					myCurrentPerCommitmentPoint: later
				};
				expect(provesFinalDataLoss(store, id, root, further)).to.equal(true);
				expect(finalDataLoss(store, id)).to.deep.equal({ point: later });
				expect(
					provesFinalDataLoss(
						store,
						id,
						root,
						msg(next - 1n, secret(next - 2n))
					)
				).to.equal(true);
				expect(finalDataLoss(store, id)).to.deep.equal({ point: later });
			});
	});
});

/** One more round of a pair whose type is `kind` by now. */
async function updateOf(p: IConversionPair, kind: Kind): Promise<void> {
	await updateRound(Object.assign(Object.create(p), { kind }));
}
