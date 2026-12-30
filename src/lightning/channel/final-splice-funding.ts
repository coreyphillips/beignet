import { Transaction } from 'bitcoinjs-lib';
import { ecc } from '../../utils/ecc';
import {
	createTaprootFundingScript,
	taprootKeySpendSighash
} from '../script/funding-taproot';
import { getPublicKey, isValidPublicKey } from '../crypto/ecdh';
import { generateNonce } from '../crypto/musig';
import { sha256 } from '../crypto/provider';
import { validateFundingWitness } from '../interactive-tx/funding-witness';
import {
	decodeTxSignaturesMessage,
	encodeTxSignaturesMessage
} from '../message/interactive-tx';
import { validateFinalSpliceExits } from './final-splice-exits';
import {
	loadAssetSpliceExitProofs,
	recordAssetSpliceFundingPhase,
	type IAssetSpliceReleaseContext
} from '../storage/asset-splice-exit-proofs';
import {
	currentAssetSeedHeight,
	spliceBoundDigest
} from '../storage/asset-update-history';
import {
	finalSpliceWalletFamily,
	spliceParentReleaseKey,
	type FinalOpeningAuthority
} from '../storage/final-opening-authority';
import type { FinalFundingWitnessSigner } from '../storage/final-opening-funding';
import {
	aggregateCommitmentSig,
	partialSignCommitment,
	startCommitmentSigningSession,
	verifyPartialCommitmentSig
} from './commitment-musig';
import type {
	IFinalSpliceCandidate,
	IFinalSpliceTerms
} from './final-splice-candidate';
import { finalSpliceFeeError } from './final-splice-candidate';
import { MAX_STANDARD_TX_WEIGHT } from '../interactive-tx/validation';

/** #2151 Step 4c1: the conversion signer's texts. */
export const CONVERSION_FUNDING_TEXTS = {
	signedBefore: 'Asset conversion candidate was signed before'
} as const;

/**
 * The parent's and the candidate's funding roots: an asset splice's pair,
 * else a conversion's one root (#2151 Step 4c1), as the candidate builder
 * reads them.
 */
function fundingRoots(terms: IFinalSpliceTerms): {
	parentRoot?: Buffer;
	candidateRoot?: Buffer;
} {
	return {
		parentRoot:
			terms.assetFundingRoots?.parent ?? terms.conversionRoots?.parent,
		candidateRoot:
			terms.assetFundingRoots?.candidate ?? terms.conversionRoots?.candidate
	};
}

/** A conversion's roots: no asset splice pair and exactly one 32-byte root. */
function validConversionRoots(terms: IFinalSpliceTerms): boolean {
	const v = terms.conversionRoots;
	if (v === undefined) return true;
	const root32 = (r: unknown): boolean =>
		r === undefined || (Buffer.isBuffer(r) && r.length === 32);
	return (
		terms.assetFundingRoots === undefined &&
		!!v &&
		typeof v === 'object' &&
		(v.parent === undefined) !== (v.candidate === undefined) &&
		root32(v.parent) &&
		root32(v.candidate)
	);
}

function nonceHandle(
	c: IFinalSpliceCandidate,
	key: Buffer,
	authority: FinalOpeningAuthority
): Uint8Array {
	const pub = getPublicKey(key);
	return generateNonce({
		publicKey: pub,
		secretKey: key,
		msg: c.digest,
		sessionId: authority.nonceContext(
			sha256(
				Buffer.concat([
					Buffer.from('final-splice/shared-input/v1'),
					pub,
					c.digest
				])
			)
		),
		extraInput: Buffer.from('beignet-splice-shared-input')
	});
}

export function finalSpliceSharedNonce(
	c: IFinalSpliceCandidate,
	key: Buffer,
	authority: FinalOpeningAuthority
): Buffer {
	return Buffer.from(nonceHandle(c, key, authority));
}

export function verifyFinalSpliceContribution(
	c: IFinalSpliceCandidate,
	terms: IFinalSpliceTerms,
	id: Buffer,
	wire: Buffer,
	own: boolean,
	localNonce: Buffer,
	peerNonce: Buffer
): { witnesses: Buffer[][]; share: Buffer } {
	const msg = decodeTxSignaturesMessage(wire, { taproot: true });
	const data = msg.sharedInputPartialSignatureWithNonce;
	const nonce = own ? localNonce : peerNonce;
	const indices = own ? c.localInputs : c.peerInputs;
	if (
		!data ||
		data.length !== 98 ||
		!data.subarray(32).equals(nonce) ||
		msg.sharedInputSignature ||
		!msg.channelId.equals(id) ||
		!msg.txid.equals(c.tx.getHash()) ||
		msg.witnesses.length !== indices.length ||
		!encodeTxSignaturesMessage(msg).equals(wire)
	)
		throw new Error('Invalid final splice funding witnesses');
	const session = startCommitmentSigningSession(
		c.digest,
		terms.oldLocalKey,
		terms.oldPeerKey,
		localNonce,
		peerNonce,
		fundingRoots(terms).parentRoot
	);
	const share = data.subarray(0, 32);
	if (
		!verifyPartialCommitmentSig(
			session,
			share,
			own ? terms.oldLocalKey : terms.oldPeerKey,
			nonce
		)
	)
		throw new Error('Invalid shared input partial signature');
	const prevouts = { scripts: c.scripts, values: c.values.map(BigInt) };
	for (const [pos, index] of indices.entries()) {
		const stack = msg.witnesses[pos];
		if (
			!stack.length ||
			stack.length > 2 ||
			stack.some((item) => item.length > 73)
		)
			throw new Error('Invalid splice wallet witness');
		const error = validateFundingWitness(c.tx, index, stack, prevouts);
		if (error) throw new Error(error);
	}
	return { witnesses: msg.witnesses, share };
}

/**
 * Reserve the local verification nonce before producing either a wallet
 * witness or the shared partial. A conversion passes `reserve`, which
 * writes its reservation before the device binds the inputs (#2308), so
 * every input a conversion binds is named by its own record.
 */
function prepareFinalSpliceFunding(
	c: IFinalSpliceCandidate,
	terms: IFinalSpliceTerms,
	id: Buffer,
	key: Buffer,
	localNonce: Buffer,
	peerNonce: Buffer,
	authority: FinalOpeningAuthority,
	exits: Parameters<typeof validateFinalSpliceExits>[0],
	proofContext?: IAssetSpliceReleaseContext,
	reserve?: (localOutpoints: string[]) => void
) {
	const handle = nonceHandle(c, key, authority);
	if (
		!getPublicKey(key).equals(terms.oldLocalKey) ||
		!Buffer.from(handle).equals(localNonce) ||
		peerNonce.length !== 66 ||
		!isValidPublicKey(peerNonce.subarray(0, 33)) ||
		!isValidPublicKey(peerNonce.subarray(33)) ||
		localNonce.equals(peerNonce)
	)
		throw new Error('Unverified shared funding nonce or key');
	// Verify the supplied terms again at the one-use signer boundary.
	const parent = terms.parent.outs[terms.parentIndex];
	const shared = c.tx.ins[c.sharedIndex];
	const roots = terms.assetFundingRoots;
	const { parentRoot, candidateRoot } = fundingRoots(terms);
	if (
		!parent ||
		!shared ||
		!shared.hash.equals(terms.parent.getHash()) ||
		shared.index !== terms.parentIndex ||
		c.values[c.sharedIndex] !== parent.value ||
		!c.scripts[c.sharedIndex]?.equals(parent.script) ||
		(roots !== undefined &&
			(!Buffer.isBuffer(roots?.parent) ||
				roots.parent.length !== 32 ||
				!Buffer.isBuffer(roots.candidate) ||
				roots.candidate.length !== 32)) ||
		!validConversionRoots(terms) ||
		!createTaprootFundingScript(
			terms.oldLocalKey,
			terms.oldPeerKey,
			undefined,
			parentRoot
		).p2trOutput.equals(parent.script) ||
		!createTaprootFundingScript(
			terms.newLocalKey,
			terms.newPeerKey,
			undefined,
			candidateRoot
		).p2trOutput.equals(c.tx.outs[c.fundingIndex].script) ||
		!taprootKeySpendSighash(c.tx, c.sharedIndex, c.scripts, c.values).equals(
			c.digest
		)
	)
		throw new Error(
			'Splice keys, roots or digest disagree with the funding transaction'
		);
	validateFinalSpliceExits(exits, c, terms);
	if (Boolean(proofContext) !== Boolean(roots))
		throw new Error('Asset funding requires retained proof-backed exits');
	const localWalletInputs = c.localInputs.map(
		(i) =>
			Buffer.from(c.tx.ins[i].hash).reverse().toString('hex') +
			':' +
			c.tx.ins[i].index
	);
	let receipt: ReturnType<typeof loadAssetSpliceExitProofs> | undefined;
	let evidenceHash: Buffer | undefined;
	const assertCurrentAssetState = () => {
		if (!proofContext || !receipt) return;
		const channel = id.toString('hex'),
			head = proofContext.store.assetSpliceUpdateHead(channel);
		// A receipt at an asset record's seed of 0 has no digest, as at an
		// opening's state 0 (#2151 Step 5c2b2, decision 1).
		if (
			head.inProgress ||
			(head.committed?.height ?? '0') !== receipt.stateNumber ||
			spliceBoundDigest(
				currentAssetSeedHeight(proofContext.store, channel),
				head.committed
			) !== receipt.priorDigest
		)
			throw new Error(
				'Asset funding requires the current irrevocable update state'
			);
		if (head.committed) {
			const elected =
				proofContext.store.loadAdoptedAssetSpliceReceipt(channel)?.candidate
					.funding ?? proofContext.store.loadFinalOpening(channel);
			if (
				!elected ||
				Transaction.fromHex(elected.fundingTxHex).getId() !==
					receipt.parent.fundingTxid ||
				elected.fundingOutputIndex !== receipt.parent.outputIndex
			)
				throw new Error('Updated splice parent is no longer elected');
		}
	};

	if (proofContext && roots) {
		const { store, finalDigest, stateNumber, parentRemote, candidateRemote } =
			proofContext;
		store.assertAssetSpliceAuthority(authority);
		if (authority.exitRequest(id.toString('hex')))
			throw new Error('Cannot release asset funding after a unilateral close');
		receipt = loadAssetSpliceExitProofs(
			store,
			id.toString('hex'),
			finalDigest.toString('hex')
		);
		assertCurrentAssetState();
		if (String(stateNumber) !== receipt.stateNumber)
			throw new Error('Asset proof state differs from commitment state');
		for (const [name, funding, index, remote] of [
			['parent', terms.parent, terms.parentIndex, parentRemote],
			['candidate', c.tx, c.fundingIndex, candidateRemote]
		] as const) {
			const saved = receipt[name];
			if (
				saved.fundingTxid !== funding.getId() ||
				saved.outputIndex !== index ||
				saved.fundingRoot !== roots[name].toString('hex') ||
				saved.localCommitment !== exits[name].signed.toHex() ||
				saved.remoteCommitment !== remote.toHex()
			)
				throw new Error(
					'Asset funding disagrees with retained commitment or proof generation'
				);
		}
		evidenceHash = recordAssetSpliceFundingPhase(
			store,
			receipt,
			undefined,
			localWalletInputs
		);
	}
	const txid = c.tx.getId();
	const retained = sha256(exits.candidate.signed.toBuffer()).toString('hex');
	authority.claim(
		'splice/enforceable-exit/' + id.toString('hex') + '/' + txid,
		retained
	);
	const slot = 'splice/shared-nonce/' + localNonce.toString('hex');
	const transcript = sha256(
		Buffer.concat([
			id,
			c.digest,
			localNonce,
			peerNonce,
			Buffer.from(retained, 'hex'),
			...(roots
				? [
						terms.oldLocalKey,
						terms.oldPeerKey,
						roots.parent,
						roots.candidate,
						evidenceHash!
				  ]
				: terms.conversionRoots
				? [
						// Tagged, so it never equals an asset splice transcript.
						Buffer.from('final-splice/conversion-root/v1'),
						terms.oldLocalKey,
						terms.oldPeerKey,
						(parentRoot ?? candidateRoot)!
				  ]
				: [])
		])
	).toString('hex');
	let signed = authority.claim(slot, transcript);
	// The slot already held a result: the two splice wrappers ignore it, the
	// conversion wrapper refuses (#2151 Step 4c1, section 3).
	const signedBefore = !!signed;
	if (!signed) {
		reserve?.([...localWalletInputs]);
		authority.bindFundingInputs(
			localWalletInputs,
			finalSpliceWalletFamily(
				id,
				terms.parent.getHash(),
				c.tx.ins[c.sharedIndex].hash,
				terms.parentIndex
			),
			spliceParentReleaseKey(
				id.toString('hex'),
				terms.parent.getId(),
				terms.parentIndex
			)
		);
	}
	// Asset wallets also approve a shared-input-only contribution and persist it
	// as a live funding generation before we release the shared signature.
	const request =
		!signed && (c.localInputs.length || proofContext)
			? {
					unsigned: Transaction.fromBuffer(c.tx.toBuffer()),
					indices: [...c.localInputs],
					prevouts: {
						scripts: c.scripts.map((v) => Buffer.from(v)),
						values: c.values.map(BigInt)
					}
			  }
			: undefined;
	return {
		request,
		signed: signedBefore,
		finish(witnesses: Buffer[][]): Buffer {
			assertCurrentAssetState();
			if (proofContext && authority.exitRequest(id.toString('hex')))
				throw new Error('Channel closed while authorizing asset funding');
			signed = authority.claim(slot, transcript);
			if (!signed) {
				const session = startCommitmentSigningSession(
					c.digest,
					terms.oldLocalKey,
					terms.oldPeerKey,
					handle,
					peerNonce,
					parentRoot
				);
				const partial = partialSignCommitment(session, key, handle);
				signed = encodeTxSignaturesMessage({
					channelId: id,
					txid: c.tx.getHash(),
					witnesses,
					sharedInputPartialSignatureWithNonce: Buffer.concat([
						partial,
						localNonce
					])
				});
			}
			verifyFinalSpliceContribution(
				c,
				terms,
				id,
				signed,
				true,
				localNonce,
				peerNonce
			);
			const packet = authority.finish(slot, transcript, signed);
			if (proofContext && receipt) {
				if (authority.exitRequest(id.toString('hex')))
					throw new Error('Channel closed while authorizing asset funding');
				recordAssetSpliceFundingPhase(proofContext.store, receipt, packet);
			}
			return packet;
		}
	};
}

export function signFinalSpliceFunding(
	c: IFinalSpliceCandidate,
	terms: IFinalSpliceTerms,
	id: Buffer,
	key: Buffer,
	localNonce: Buffer,
	peerNonce: Buffer,
	authority: FinalOpeningAuthority,
	exits: Parameters<typeof validateFinalSpliceExits>[0],
	signWallet: FinalFundingWitnessSigner,
	proofContext?: IAssetSpliceReleaseContext
): Buffer {
	const prepared = prepareFinalSpliceFunding(
		c,
		terms,
		id,
		key,
		localNonce,
		peerNonce,
		authority,
		exits,
		proofContext
	);
	const r = prepared.request;
	return prepared.finish(
		r ? signWallet(r.unsigned, r.indices, r.prevouts) : []
	);
}

/** The device reservation commits before invoking an asynchronous host wallet. */
export async function signAssetSpliceFunding(
	c: IFinalSpliceCandidate,
	terms: IFinalSpliceTerms,
	id: Buffer,
	key: Buffer,
	localNonce: Buffer,
	peerNonce: Buffer,
	authority: FinalOpeningAuthority,
	exits: Parameters<typeof validateFinalSpliceExits>[0],
	signWallet: (
		...args: Parameters<FinalFundingWitnessSigner>
	) => Promise<Buffer[][]>,
	proofContext: IAssetSpliceReleaseContext
): Promise<Buffer> {
	const prepared = prepareFinalSpliceFunding(
		c,
		terms,
		id,
		key,
		localNonce,
		peerNonce,
		authority,
		exits,
		proofContext
	);
	const r = prepared.request;
	return prepared.finish(
		r ? await signWallet(r.unsigned, r.indices, r.prevouts) : []
	);
}

/**
 * A conversion's funding signature (#2151 Step 4c1, section 3): the signer's
 * claims and nonce slot with no proof context, then the reservation, then
 * the wallet input lock (since #2308 after the reservation, so the
 * conversion's end can release exactly what it bound), then the host's
 * witnesses for the local wallet inputs (always asked, also with no input),
 * checked with the shared partial before the packet is returned. A slot that
 * already held a result is refused before anything is reserved, bound or
 * asked.
 */
export async function signConversionSpliceFunding(
	c: IFinalSpliceCandidate,
	terms: IFinalSpliceTerms,
	id: Buffer,
	key: Buffer,
	localNonce: Buffer,
	peerNonce: Buffer,
	authority: FinalOpeningAuthority,
	exits: Parameters<typeof validateFinalSpliceExits>[0],
	reserve: (localOutpoints: string[]) => void,
	sign: (...args: Parameters<FinalFundingWitnessSigner>) => Promise<Buffer[][]>
): Promise<Buffer> {
	if (!terms.conversionRoots || terms.assetFundingRoots)
		throw new Error('Asset conversion funding requires one conversion root');
	const prepared = prepareFinalSpliceFunding(
		c,
		terms,
		id,
		key,
		localNonce,
		peerNonce,
		authority,
		exits,
		undefined,
		reserve
	);
	if (prepared.signed) throw new Error(CONVERSION_FUNDING_TEXTS.signedBefore);
	const witnesses = await sign(
		Transaction.fromBuffer(c.tx.toBuffer()),
		[...c.localInputs],
		{
			scripts: c.scripts.map((v) => Buffer.from(v)),
			values: c.values.map(BigInt)
		}
	);
	return prepared.finish(witnesses);
}

export function assembleFinalSplice(
	c: IFinalSpliceCandidate,
	terms: IFinalSpliceTerms,
	id: Buffer,
	localNonce: Buffer,
	peerNonce: Buffer,
	ours: Buffer,
	theirs: Buffer
): Transaction {
	const a = verifyFinalSpliceContribution(
		c,
		terms,
		id,
		ours,
		true,
		localNonce,
		peerNonce
	);
	const b = verifyFinalSpliceContribution(
		c,
		terms,
		id,
		theirs,
		false,
		localNonce,
		peerNonce
	);
	const session = startCommitmentSigningSession(
		c.digest,
		terms.oldLocalKey,
		terms.oldPeerKey,
		localNonce,
		peerNonce,
		fundingRoots(terms).parentRoot
	);
	const aggregate = aggregateCommitmentSig(session, a.share, b.share);
	if (
		!ecc.verifySchnorr(
			c.digest,
			c.scripts[c.sharedIndex].subarray(2),
			aggregate
		)
	)
		throw new Error('Invalid shared funding signature');
	const tx = c.tx.clone();
	tx.setWitness(c.sharedIndex, [aggregate]);
	for (const [indices, witnesses] of [
		[c.localInputs, a.witnesses],
		[c.peerInputs, b.witnesses]
	] as const)
		for (const [pos, index] of indices.entries())
			tx.setWitness(index, witnesses[pos]);
	const fee =
		c.values.reduce((sum, v) => sum + BigInt(v), 0n) -
		tx.outs.reduce((sum, v) => sum + BigInt(v.value), 0n);
	if (
		tx.weight() > MAX_STANDARD_TX_WEIGHT ||
		finalSpliceFeeError(fee, tx.weight(), terms, tx.ins.length === 1)
	)
		throw new Error('Insufficient fee for signed splice');
	return tx;
}
