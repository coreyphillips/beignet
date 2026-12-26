/**
 * #2359: a plain final Taproot channel opened between two peers that both
 * negotiate asset conversion opens with the asset type's channel
 * parameters at both sides (the asset channel's dust limit, and at most
 * the HTLCs either side of an asset channel may hold), so it can later
 * convert to an asset. No channel config is written: each node's manager
 * runs with the defaults (483 accepted HTLCs).
 *
 * The opening is live: two generation 6 nodes exchange open_channel2,
 * accept_channel2, the interactive construction, commitment_signed and
 * tx_signatures. The conversion then runs over the two stores that
 * opening wrote, through the conversion pair of the plain to asset tests
 * (helpers/conversion-managers.ts), up to both sides' adoption.
 *
 * A written config is fitted the same way: a dust limit above the asset
 * type's comes down to it, an HTLC count below 83 is kept.
 *
 * Unchanged: a side whose peer does not negotiate the conversion, a wallet
 * without asset channels, a channel that is not final Taproot, and a peer
 * that announces 483 anyway, which is not refused: the channel opens and
 * cannot convert.
 */
import { expect } from 'chai';
import { mnemonicToSeedSync } from 'bip39';
import { Transaction, payments } from 'bitcoinjs-lib';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
	DEFAULT_CHANNEL_CONFIG,
	type IChannelConfig
} from '../../src/lightning/channel/types';
import { deriveV2ChannelId } from '../../src/lightning/channel/validation';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import { bip32RootFromSeed } from '../../src/lightning/keys/wallet-keys';
import {
	decodeAcceptChannel2Message,
	decodeOpenChannel2Message,
	encodeAcceptChannel2Message
} from '../../src/lightning/message/dual-funding';
import { MessageType } from '../../src/lightning/message/types';
import type { IFundingProvider } from '../../src/lightning/node/types';
import type { FinalFundingWitnessSigner } from '../../src/lightning/storage/final-opening-funding';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { electrumScriptHash } from './helpers/auxiliary-chain';
import {
	announce,
	finalTestNode,
	type IFinalTestNode,
	type ProviderOf
} from './helpers/asset-conversion-node';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { typed } from './helpers/channel-type-record';
import { adoptBoth, lockRun } from './helpers/conversion-lock';
import {
	agreeOnTerms,
	conversionPair,
	startConversion,
	type IConversionPair
} from './helpers/conversion-managers';
import {
	generateFinalGeneration,
	type FinalGeneration
} from './helpers/final-generation';
import { plainUpdates } from './helpers/final-plain-wire';
import { walletSigner, type Side } from './helpers/final-update-pair';

/** The asset type's parameters, as the conversion's rule reads them. */
const ASSET_DUST = 354;
const ASSET_HTLCS = 83;
/** The default every manager here runs with. */
const DEFAULT_HTLCS = 483;
const FIT_TEXT =
	'Asset conversion requires channel parameters that fit the asset type';

interface IWire {
	from: 0 | 1;
	type: number;
	payload: Buffer;
}

type Root = ReturnType<typeof bip32RootFromSeed>;

interface ILivePair {
	nodes: [IFinalTestNode, IFinalTestNode];
	stores: [SqliteStorage, SqliteStorage];
	roots: [Root, Root];
	nodeIds: [string, string];
	sent: IWire[];
	/** Rewrite what the peer reads of a message. */
	rewrite?: (m: IWire) => Buffer;
	/** Deliver every message sent so far, in order, until the link is idle. */
	pump(): Promise<void>;
	close(): void;
}

/**
 * Two nodes of `generation` over their own fresh stores, which stay open
 * after the nodes close. The opener (side 0) funds from one P2WPKH coin;
 * the acceptor contributes nothing. `init` changes side i's init as its
 * peer reads it.
 */
function livePair(
	generation: FinalGeneration,
	options: {
		init?: (flags: FeatureFlags, i: 0 | 1) => void;
		withoutAssets?: boolean;
	} = {}
): ILivePair {
	const dir = mkdtempSync(join(tmpdir(), 'convertible-plain-'));
	const key = Buffer.alloc(32, 7);
	const script = payments.p2wpkh({ pubkey: getPublicKey(key) }).output!;
	const coin = new Transaction();
	coin.addInput(Buffer.alloc(32, 9), 0);
	coin.addOutput(script, 500_000);
	const sent: IWire[] = [];
	const wallets = [0, 1].map((i) => {
		const fresh = generateFinalGeneration(generation);
		return {
			mnemonic: fresh.mnemonic,
			db: SqliteStorage.createFinalWallet(join(dir, i + '.db'), fresh.binding)
		};
	});
	const provider =
		(i: 0 | 1): ProviderOf =>
		(chain, backend): IFundingProvider => {
			chain.seed(coin);
			// The node reads a v2 input's coin through listUnspent.
			Object.assign(backend, {
				async listUnspent(hash: string): Promise<unknown[]> {
					return chain
						.history(hash)
						.flatMap(({ txid, height }) =>
							chain
								.transaction(txid)!
								.outs.flatMap((out, outputIndex) =>
									electrumScriptHash(out.script) === hash &&
									chain.output(txid, outputIndex)
										? [{ txid, outputIndex, height, valueSat: out.value }]
										: []
								)
						);
				}
			});
			const unexpected = async (): Promise<never> => {
				throw Error('Unexpected funding call');
			};
			const coinInput = {
				prevTx: coin.toBuffer(),
				prevOutputIndex: 0,
				value: 500_000n,
				sequence: 0xfffffffd,
				signWitness: (): Buffer[] => {
					throw Error('The final opening signs through its store');
				}
			};
			return {
				buildFundingTransaction: unexpected,
				broadcastTransaction: async (hex): Promise<string> =>
					backend.broadcastTransaction(hex),
				resolveFinalOpeningInputs:
					async (): Promise<FinalFundingWitnessSigner> =>
						i === 0
							? walletSigner(key, 0, [])
							: (_tx, indices): Buffer[][] => {
									expect(indices).to.deep.equal([]);
									return [];
							  },
				supportsFixedOutputFees: (): boolean => true,
				sponsorCoinsReady: (): number => 1_000_000,
				...(i === 0 && {
					selectDualFundingInputs: async (): Promise<{
						inputs: (typeof coinInput)[];
						changeScript: Buffer;
					}> => ({ inputs: [coinInput], changeScript: script })
				})
			};
		};
	const nodes = ([0, 1] as const).map((i) => {
		const n = finalTestNode(generation, {
			wallet: wallets[i],
			provider: provider(i),
			withoutAssets: options.withoutAssets
		});
		n.node.on('message:outbound', (_peer, type, payload) =>
			sent.push({ from: i, type, payload })
		);
		return n;
	}) as [IFinalTestNode, IFinalTestNode];
	for (const i of [0, 1] as const) {
		const flags = FeatureFlags.fromBuffer(
			nodes[i].node.getLocalFeatures().toBuffer()
		);
		options.init?.(flags, i);
		announce(nodes[1 - i].node, flags);
	}
	let delivered = 0;
	const pair: ILivePair = {
		nodes,
		stores: [wallets[0].db, wallets[1].db],
		roots: wallets.map((w) =>
			bip32RootFromSeed(mnemonicToSeedSync(w.mnemonic))
		) as [Root, Root],
		nodeIds: [nodes[0].node.getNodeId(), nodes[1].node.getNodeId()],
		sent,
		async pump(): Promise<void> {
			for (let idle = 0; idle < 3; ) {
				if (delivered === sent.length) {
					idle++;
					await new Promise<void>((done) => setImmediate(done));
					continue;
				}
				idle = 0;
				const m = sent[delivered++];
				nodes[1 - m.from].node.handlePeerMessage(
					nodes[m.from].node.getNodeId(),
					m.type,
					pair.rewrite?.(m) ?? m.payload
				);
			}
		},
		close(): void {
			for (const n of nodes) n.close();
			for (const w of wallets) w.db.close();
			rmSync(dir, { recursive: true, force: true });
		}
	};
	return pair;
}

const AMOUNTS = {
	fundingSatoshis: 400_000n,
	fundingFeeratePerkw: 1000,
	commitmentFeeratePerkw: 1000
};

/** What each side announced in open_channel2 and accept_channel2. */
function announced(p: ILivePair): {
	id: string;
	open: { dust: number; htlcs: number };
	accept: { dust: number; htlcs: number };
} {
	const raw = (type: MessageType): Buffer => {
		const m = p.sent.find((w) => w.type === type);
		if (!m) throw new Error('fixture: no ' + MessageType[type]);
		return m.payload;
	};
	const open = decodeOpenChannel2Message(raw(MessageType.OPEN_CHANNEL2));
	const accept = decodeAcceptChannel2Message(raw(MessageType.ACCEPT_CHANNEL2));
	return {
		id: deriveV2ChannelId(
			open.revocationBasepoint,
			accept.revocationBasepoint
		).toString('hex'),
		open: {
			dust: Number(open.dustLimitSatoshis),
			htlcs: open.maxAcceptedHtlcs
		},
		accept: {
			dust: Number(accept.dustLimitSatoshis),
			htlcs: accept.maxAcceptedHtlcs
		}
	};
}

/** Side i's opening record as the conversion's rule reads it: [local, remote]. */
function recorded(
	p: ILivePair,
	i: 0 | 1,
	id: string
): { dust: [number, number]; htlcs: [number, number] } {
	const session = p.stores[i].loadFinalOpeningSession(id);
	if (!session?.updateLimits) throw new Error('fixture: no opening session');
	return {
		dust: [
			session.terms.localDustLimitSatoshis,
			session.terms.remoteDustLimitSatoshis
		],
		htlcs: [
			session.updateLimits.local.maxAcceptedHtlcs,
			session.updateLimits.remote.maxAcceptedHtlcs
		]
	};
}

const signedBothWays = (p: ILivePair): boolean =>
	[0, 1].every((i) =>
		p.sent.some((m) => m.from === i && m.type === MessageType.TX_SIGNATURES)
	);

/** No side wrote a channel config: both managers run with the defaults. */
function noConfigWritten(p: ILivePair): void {
	for (const n of p.nodes)
		expect(
			(
				n.node.getChannelManager() as unknown as {
					config: { localConfig?: unknown };
				}
			).config.localConfig
		).to.equal(undefined);
}

/**
 * The stores of `p` under the conversion pair's managers: the reestablish,
 * the funding at depth and channel_ready. The managers are taken down
 * after, so the stores are driven again by the next pair.
 */
async function readyOver(
	s: Scratch,
	p: ILivePair,
	id: string
): Promise<IConversionPair> {
	for (const n of p.nodes) n.node.destroy();
	const pair = await conversionPair(s, 'plain', {
		existing: { id, stores: p.stores, roots: p.roots, nodeIds: p.nodeIds }
	});
	expect([pair.ready(0), pair.ready(1)], 'ready').to.deep.equal([true, true]);
	return pair;
}

function takeDown(pair: IConversionPair): void {
	for (const [i, m] of pair.managers.entries()) {
		m.handlePeerDisconnected(pair.nodeIds[1 - i]);
		m.stopAssetOpenings();
		m.removeAllListeners();
	}
}

/** The peer's view of side i's init without the recovery asset splice (bits 460 and 461). */
const withoutRecovery =
	(side: 0 | 1) =>
	(flags: FeatureFlags, i: 0 | 1): void => {
		if (i !== side) return;
		flags.clearBit(Feature.OPTION_ASSET_SPLICE_RECOVERY);
		flags.clearBit(Feature.OPTION_ASSET_SPLICE_RECOVERY + 1);
	};

describe('A plain final channel between peers that negotiate asset conversion (#2359)', function () {
	this.timeout(240000);
	const s = scratch('convertible-plain-');
	afterEach(() => s.release());
	function pair(
		generation: FinalGeneration,
		options: Parameters<typeof livePair>[1] = {}
	): ILivePair {
		const p = livePair(generation, options);
		s.closing(() => p.close());
		return p;
	}

	it('opens with the asset type parameters at both sides with no config written, and converts to an asset', async () => {
		const p = pair(6);
		noConfigWritten(p);
		p.nodes[0].node.openChannelV2(p.nodeIds[1], {
			finalTaproot: true,
			...AMOUNTS
		});
		await p.pump();
		const { id, open, accept } = announced(p);
		expect(open, 'open_channel2').to.deep.equal({
			dust: ASSET_DUST,
			htlcs: ASSET_HTLCS
		});
		expect(accept, 'accept_channel2').to.deep.equal({
			dust: ASSET_DUST,
			htlcs: ASSET_HTLCS
		});
		expect(signedBothWays(p), 'tx_signatures both ways').to.equal(true);
		for (const i of [0, 1] as const)
			expect(recorded(p, i, id), 'side ' + i + ' record').to.deep.equal({
				dust: [ASSET_DUST, ASSET_DUST],
				htlcs: [ASSET_HTLCS, ASSET_HTLCS]
			});
		expect([...p.nodes[0].errors, ...p.nodes[1].errors]).to.deep.equal([]);
		takeDown(await readyOver(s, p, id));
		// The acceptor contributed nothing, and an adoption needs each side
		// at its reserve: a payment moves 8000 sat to it first.
		const pay = plainUpdates(
			p.stores,
			p.roots.map((root) => ({ root })) as unknown as Side[],
			id
		);
		pay.add();
		pay.fulfill();
		const existing = {
			id,
			stores: p.stores,
			roots: p.roots,
			nodeIds: p.nodeIds
		};
		const run = await lockRun(s, 'plain', { existing });
		await adoptBoth(run);
		for (const i of [0, 1] as const) {
			expect(
				typed(p.stores[i]).loadFinalChannelType(id)!.type,
				'side ' + i + ' type'
			).to.equal('asset');
			// The parameters are the channel's: the conversion keeps them.
			expect(recorded(p, i, id).htlcs).to.deep.equal([
				ASSET_HTLCS,
				ASSET_HTLCS
			]);
		}
	});

	for (const side of [0, 1] as const)
		it(
			'keeps the defaults at the side whose peer does not negotiate the conversion, the ' +
				(side === 1 ? 'opener' : 'acceptor'),
			async () => {
				const p = pair(6, { init: withoutRecovery(side) });
				p.nodes[0].node.openChannelV2(p.nodeIds[1], {
					finalTaproot: true,
					...AMOUNTS
				});
				await p.pump();
				const { id, open, accept } = announced(p);
				// Side `side`'s init does not negotiate the conversion, so its peer keeps the defaults.
				const peer = side === 1 ? open : accept;
				const own = side === 1 ? accept : open;
				expect(peer, 'the peer of side ' + side).to.deep.equal({
					dust: ASSET_DUST,
					htlcs: DEFAULT_HTLCS
				});
				expect(own, 'side ' + side).to.deep.equal({
					dust: ASSET_DUST,
					htlcs: ASSET_HTLCS
				});
				expect(signedBothWays(p), 'tx_signatures both ways').to.equal(true);
				expect(recorded(p, 0, id).htlcs).to.deep.equal(
					[open.htlcs, accept.htlcs],
					'opener record'
				);
			}
		);

	it('keeps the defaults at both sides of a wallet without asset channels', async () => {
		const p = pair(2, { withoutAssets: true });
		expect(
			p.nodes.map((n) =>
				n.node.getLocalFeatures().hasFeature(Feature.OPTION_ASSET_CONVERSION)
			)
		).to.deep.equal([false, false]);
		p.nodes[0].node.openChannelV2(p.nodeIds[1], {
			finalTaproot: true,
			...AMOUNTS
		});
		await p.pump();
		const { id, open, accept } = announced(p);
		expect([open.htlcs, accept.htlcs]).to.deep.equal([
			DEFAULT_HTLCS,
			DEFAULT_HTLCS
		]);
		expect(signedBothWays(p), 'tx_signatures both ways').to.equal(true);
		for (const i of [0, 1] as const)
			expect(recorded(p, i, id).htlcs).to.deep.equal([
				DEFAULT_HTLCS,
				DEFAULT_HTLCS
			]);
	});

	it('fits a written config to the asset type at both sides: a dust limit above it comes down, a count below it is kept', async () => {
		const p = pair(6);
		for (const n of p.nodes)
			(
				n.node.getChannelManager() as unknown as {
					config: { localConfig?: IChannelConfig };
				}
			).config.localConfig = {
				...DEFAULT_CHANNEL_CONFIG,
				dustLimitSatoshis: 546n,
				maxAcceptedHtlcs: 40
			};
		p.nodes[0].node.openChannelV2(p.nodeIds[1], {
			finalTaproot: true,
			...AMOUNTS
		});
		await p.pump();
		const { id, open, accept } = announced(p);
		expect([open, accept]).to.deep.equal([
			{ dust: ASSET_DUST, htlcs: 40 },
			{ dust: ASSET_DUST, htlcs: 40 }
		]);
		expect(signedBothWays(p), 'tx_signatures both ways').to.equal(true);
		for (const i of [0, 1] as const)
			expect(recorded(p, i, id), 'side ' + i + ' record').to.deep.equal({
				dust: [ASSET_DUST, ASSET_DUST],
				htlcs: [40, 40]
			});
	});

	it('keeps the defaults on a channel that is not final Taproot between peers that negotiate the conversion', async () => {
		const p = pair(6);
		p.nodes[0].node.openChannelV2(p.nodeIds[1], AMOUNTS);
		await p.pump();
		const { open, accept } = announced(p);
		expect([open.htlcs, accept.htlcs]).to.deep.equal([
			DEFAULT_HTLCS,
			DEFAULT_HTLCS
		]);
	});

	it('does not refuse a peer that announces 483 although both negotiate the conversion: the channel opens and cannot convert', async () => {
		const p = pair(6);
		p.rewrite = (m): Buffer =>
			m.type === MessageType.ACCEPT_CHANNEL2
				? encodeAcceptChannel2Message({
						...decodeAcceptChannel2Message(m.payload),
						maxAcceptedHtlcs: DEFAULT_HTLCS
				  })
				: m.payload;
		p.nodes[0].node.openChannelV2(p.nodeIds[1], {
			finalTaproot: true,
			...AMOUNTS
		});
		await p.pump();
		const { id } = announced(p);
		expect(signedBothWays(p), 'tx_signatures both ways').to.equal(true);
		expect(p.nodes[0].errors).to.deep.equal([]);
		expect(recorded(p, 0, id).htlcs).to.deep.equal([
			ASSET_HTLCS,
			DEFAULT_HTLCS
		]);
		const ready = await readyOver(s, p, id);
		agreeOnTerms(ready);
		let refusal = '';
		await startConversion(ready.managers[0], ready.channelId, {
			reference: Buffer.alloc(8, 0x4f)
		}).catch((e: Error) => (refusal = e.message));
		expect(refusal).to.equal(FIT_TEXT);
	});
});
