import { AssetSpliceConstruction } from '../../../src/lightning/channel/asset-splice-construction';
import {
	assetSpliceLayoutDigest,
	verifyAssetSpliceCandidate,
	type IAssetSpliceLayout
} from '../../../src/lightning/channel/asset-splice-manifest';
import { getPublicKey } from '../../../src/lightning/crypto/ecdh';
import { encodeTxCompleteMessage } from '../../../src/lightning/message/interactive-tx';
import {
	encodeSpliceMessage,
	encodeSpliceAckMessage
} from '../../../src/lightning/message/splice';
import {
	setupAssetSpliceProofs,
	type AssetSpliceGeneration
} from './asset-splice-proof-release';
import { fixtureNetwork } from './final-network';

type Verified = ReturnType<typeof verifyAssetSpliceCandidate>;

const tag = (n: number) => Buffer.alloc(32, n);
export function localPromise(channelId: Buffer, i: number) {
	const nonce = (j: number) =>
		Buffer.concat([
			getPublicKey(tag(1 + i * 10 + j * 2)),
			getPublicKey(tag(2 + i * 10 + j * 2))
		]);
	return encodeTxCompleteMessage({
		channelId,
		commitNonces: { current: nonce(0), next: nonce(1) },
		fundingInputNonce: nonce(2)
	});
}
export function constructionFixture(
	dir: string,
	generation: AssetSpliceGeneration = 4
) {
	const f = setupAssetSpliceProofs(dir, undefined, generation),
		t = f.terms[0],
		channelId = Buffer.from(f.id, 'hex');
	const layout: IAssetSpliceLayout = {
		channelId,
		chainHash: fixtureNetwork().chainHash,
		attempt: tag(73),
		stateNumber: 0n,
		parent: t.parent,
		parentIndex: t.parentIndex,
		parentRoot: t.assetFundingRoots!.parent,
		parentKeys: [t.oldLocalKey, t.oldPeerKey],
		init: encodeSpliceMessage({
			channelId,
			fundingPubkey: t.newLocalKey,
			relativeSatoshis: t.localDelta,
			fundingFeeratePerkw: t.feerate,
			locktime: t.locktime,
			lockDepth: 3
		}),
		ack: encodeSpliceAckMessage({
			channelId,
			fundingPubkey: t.newPeerKey,
			relativeSatoshis: t.peerDelta,
			lockDepth: 3
		}),
		feeBudgets: [t.localFeeBudget, 0n],
		maxAcceptedHtlcs: [3, 3],
		commitmentRecordLimits: [
			[{ type: 65537n, maxBytes: 900 }],
			[{ type: 65537n, maxBytes: 900 }]
		],
		dust: t.dust,
		parentBalances: {
			issuances: [
				{
					assetId: tag(76).toString('hex'),
					funding: 20n,
					initiator: 11n,
					acceptor: 9n
				}
			],
			htlcs: []
		},
		movements: [],
		proposalDigests: [tag(77), tag(78)],
		inputs: f.inputs,
		outputs: f.outputs.map((o, i) => ({
			serialId: o.serialId,
			role: i === f.candidates[0].fundingIndex ? 'funding' : 'change',
			amountSats: o.amountSats,
			descriptorHash: tag(79 + i)
		}))
	};
	const tx = f.candidates[0].tx;
	/** Both sides' check of the candidate against `of`, this layout or another. */
	const verify = (of: IAssetSpliceLayout): Verified[] => {
		const digest = assetSpliceLayoutDigest(of);
		return [0, 1].map(
			(i): Verified =>
				verifyAssetSpliceCandidate(
					of,
					digest,
					i === 0,
					tx,
					{
						layoutDigest: digest,
						transaction: tx.toBuffer(),
						fundingRoot: t.assetFundingRoots!.candidate,
						proofDigest: tag(85),
						fundingProofs: Buffer.from('b0c1', 'hex')
					},
					[tag(86), tag(87)]
				)
		);
	};
	const verified = verify(layout);
	const payloads = [0, 1].map((i) => localPromise(channelId, i));
	const open = (i: number) =>
		new AssetSpliceConstruction(
			layout,
			verified[i],
			payloads[i],
			f.devices[i].store
		);
	return { f, tx, layout, verify, verified, payloads, open };
}
