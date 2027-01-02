import { Transaction } from 'bitcoinjs-lib';
import type { BIP32Interface } from 'bip32';
import { getPublicKey, isValidPublicKey } from '../crypto/ecdh';
import { generateNonce } from '../crypto/musig';
import { hmacSha256, sha256 } from '../crypto/provider';
import {
	createTaprootFundingScript,
	taprootKeySpendSighash
} from '../script/funding-taproot';
import {
	aggregateCommitmentSig,
	partialSignCommitment,
	startCommitmentSigningSession,
	verifyPartialCommitmentSig
} from '../channel/commitment-musig';
import { ASSET_OUTPUT_SATS } from '../channel/asset-close-agreement';
import { isValidShutdownScript } from '../channel/validation';
import type { IFinalFundingReference } from '../channel/final-splice-candidate';
import {
	decodeShutdownMessage,
	encodeShutdownMessage,
	type IShutdownMessage
} from '../message/channel-close';
import type { FinalOpeningAuthority } from './final-opening-authority';
import {
	FinalCloseProtocolError,
	matchFinalSimpleCloseSpend,
	type IFinalSimpleCloseState
} from './final-simple-close';
import { channelTypeRecordsOf } from './final-channel-type';
import { finalChannelKeys, finalNetworkOf } from './final-wallet-network';
import {
	rememberedAssetUpdate,
	spliceBoundDigest
} from './asset-update-history';
import type { SqliteStorage } from './sqlite-storage';

/** What a close of an asset channel pays out, from this device's records. */
export interface IAssetCloseFunding {
	funding: IFinalFundingReference;
	fundingRoot: string;
	minimumDepth: number;
	/** Internal byte order. */
	hash: Buffer;
	value: number;
	script: Buffer;
	stateNumber: string;
	priorDigest?: string;
	localBalanceMsat: bigint;
	remoteBalanceMsat: bigint;
	/** Whether each side has units: this one, and the peer. */
	units: readonly [boolean, boolean];
	isInitiator: boolean;
	htlcs: number;
	/** An update round is under way, or either side's layout of one stands. */
	updating: boolean;
	/** A splice of the channel is not settled into one funding. */
	splicing: boolean;
}

export function assetCloseFunding(
	store: SqliteStorage,
	id: string,
	/** Also once this side has asked for an exit. */
	exiting = false
): IAssetCloseFunding | undefined {
	const opening = store.loadFinalDaemonOpening(id);
	if (
		!store.canRecoverAssetSplice ||
		!opening?.readyExchanged ||
		!opening.funding ||
		(opening.exitToBroadcast && !exiting)
	)
		return undefined;
	const record = channelTypeRecordsOf(store, id).at(-1);
	if (record ? record.type !== 'asset' : !opening.session.assetEvidence)
		return undefined;
	const info = store.loadAssetSpliceFundingInfo(id);
	const active = info.active?.candidate;
	const funding: IFinalFundingReference = active?.funding ?? {
		fundingTxHex: opening.candidate.fundingTxHex,
		fundingOutputIndex: opening.candidate.fundingOutputIndex,
		localFundingPubkey: opening.candidate.localFundingPubkey,
		remoteFundingPubkey: opening.candidate.remoteFundingPubkey,
		localFundingKeyIndex: opening.session.channelKeyIndex
	};
	const fundingRoot =
		active?.fundingRoot ?? opening.session.assetEvidence?.fundingRoot;
	if (!fundingRoot) return undefined;
	const tx = Transaction.fromHex(funding.fundingTxHex);
	const output = tx.outs[funding.fundingOutputIndex];
	const head = store.assetSpliceUpdateHead(id);
	const committed = head.committed;
	const live =
		committed?.members.find(
			(m) =>
				m.fundingTxid === tx.getId() &&
				m.outputIndex === funding.fundingOutputIndex
		)?.localRecovery ?? active?.localRecovery;
	const priorDigest = spliceBoundDigest(
		record && BigInt(record.stateNumber),
		committed
	);
	const leaves = live ?? opening.session.assetEvidence?.local;
	return {
		funding,
		fundingRoot,
		minimumDepth: info.active?.minimumDepth ?? 1,
		hash: tx.getHash(),
		value: output.value,
		script: output.script,
		stateNumber: committed?.height ?? info.active?.stateNumber ?? '0',
		...(priorDigest && { priorDigest }),
		localBalanceMsat: live
			? BigInt(live.localBalanceMsat)
			: BigInt(opening.candidate.localContributionSats) * 1000n,
		remoteBalanceMsat: live
			? BigInt(live.remoteBalanceMsat)
			: BigInt(opening.candidate.remoteContributionSats) * 1000n,
		units: [!!leaves?.toLocal, !!leaves?.toRemote],
		isInitiator: opening.candidate.isInitiator,
		htlcs: committed?.htlcs.length ?? 0,
		// A layout either side offered may still be acknowledged.
		updating:
			!!head.inProgress || !!rememberedAssetUpdate(store, id, head.nextNumber),
		splicing:
			!!info.pending.length || !!info.reconciliation || !!info.awaitingImport
	};
}

/**
 * The sats that the agreed close `tx` pays under this side's units. Each side
 * gets its balance, the acceptor at least the smallest output for its units,
 * and the opener pays the fee (`checkAssetCloseDescription`). Which outputs are
 * whose, the wallet host knows.
 */
export function assetCloseUnitSats(
	store: SqliteStorage,
	id: string,
	tx: Transaction,
	/** The scripts of the two bitcoin outputs: this side's, and the peer's. */
	...scripts: readonly [Buffer, Buffer]
): number {
	const held = assetCloseFunding(store, id, true);
	if (!held?.units[0]) return 0;
	const paid = scripts.map(
		(script) => tx.outs.find((out) => out.script.equals(script))?.value ?? 0
	);
	const acceptor = held.isInitiator ? 1 : 0;
	const balance = held.isInitiator
		? held.remoteBalanceMsat
		: held.localBalanceMsat;
	const carried = held.units[acceptor]
		? Math.max(
				Number(balance / 1000n) - paid[acceptor],
				Number(ASSET_OUTPUT_SATS)
		  )
		: 0;
	return held.isInitiator
		? tx.outs.reduce((sum, out) => sum + out.value, 0) -
				paid[0] -
				paid[1] -
				carried
		: carried;
}

/**
 * The unsigned close both hosts retained. A later agreement replaces it
 * until this side signs, and never after.
 */
export interface IAssetCloseAgreed {
	attempt: string;
	finalDigest: string;
	transaction: string;
	stateNumber: string;
	priorDigest?: string;
}

const offerSlot = (id: string): string => 'asset-close-offer/' + id;
const answerSlot = (id: string): string => 'asset-close-answer/' + id;

/** The peer's `shutdown` of an asset channel, or a throw when it is invalid. */
export function readPeerAssetShutdown(
	id: string,
	message: Buffer
): IShutdownMessage & { shutdownNonce: Buffer } {
	const peer = decodeShutdownMessage(message);
	const shutdownNonce = peer.shutdownNonce;
	if (
		peer.channelId.toString('hex') !== id ||
		!isValidShutdownScript(peer.scriptPubkey, true, false) ||
		shutdownNonce?.length !== 66 ||
		!isValidPublicKey(shutdownNonce.subarray(0, 33)) ||
		!isValidPublicKey(shutdownNonce.subarray(33))
	)
		throw new FinalCloseProtocolError('Invalid peer asset shutdown');
	return { ...peer, shutdownNonce };
}

/** Whether this device may already have signed the agreed close. */
export function assetCloseSigning(
	authority: FinalOpeningAuthority,
	id: string
): boolean {
	return authority.claimed(offerSlot(id)) || authority.claimed(answerSlot(id));
}

/**
 * The durable steps of an asset channel's cooperative close (#2226), each
 * inside one wallet commit. Both `shutdown`s are fixed once recorded. The
 * opener signs under a nonce bound to the transaction, the acceptor under
 * its `shutdown` nonce, and each device claims one transaction for good, so
 * neither nonce can answer two challenges.
 */
export class AssetCloseSteps {
	private readonly key: Buffer;
	constructor(
		private readonly id: string,
		private readonly parent: IAssetCloseFunding,
		private readonly authority: FinalOpeningAuthority,
		private readonly context: Buffer,
		root: BIP32Interface,
		private readonly close: IFinalSimpleCloseState
	) {
		const { funding } = parent;
		this.key = finalChannelKeys(
			finalNetworkOf(authority),
			root,
			funding.localFundingKeyIndex
		).fundingPrivkey;
		if (
			getPublicKey(this.key).toString('hex') !== funding.localFundingPubkey ||
			!createTaprootFundingScript(
				Buffer.from(funding.localFundingPubkey, 'hex'),
				Buffer.from(funding.remoteFundingPubkey, 'hex'),
				undefined,
				Buffer.from(parent.fundingRoot, 'hex')
			).p2trOutput.equals(parent.script)
		)
			throw new Error('Asset close keys differ from the channel funding');
	}

	private nonce(purpose: string, msg?: Buffer): Uint8Array {
		return generateNonce({
			publicKey: getPublicKey(this.key),
			secretKey: this.key,
			msg,
			sessionId: hmacSha256(
				this.context,
				Buffer.from('asset-cooperative-close/' + purpose)
			),
			extraInput: Buffer.from('asset-cooperative-close-v1')
		});
	}

	/** Record a local start or the peer's `shutdown`; returns our `shutdown` once it may go. */
	shutdown(req: {
		script: Buffer;
		start?: boolean;
		message?: Buffer;
	}): Buffer | undefined {
		const { close } = this;
		if (req.message) {
			const { shutdownNonce } = readPeerAssetShutdown(this.id, req.message);
			if (shutdownNonce.equals(Buffer.from(this.nonce('shutdown'))))
				throw new FinalCloseProtocolError('Invalid peer asset shutdown');
			const hex = req.message.toString('hex');
			if (close.peerShutdown && close.peerShutdown !== hex)
				throw new FinalCloseProtocolError(
					'Peer changed an outstanding asset shutdown'
				);
			close.peerShutdown = hex;
		}
		if (req.start) {
			if (!isValidShutdownScript(req.script, true, false))
				throw new Error('Invalid local asset close destination');
			const hex = req.script.toString('hex');
			const chosen =
				close.requestedScript ??
				(close.localShutdown &&
					decodeShutdownMessage(
						Buffer.from(close.localShutdown, 'hex')
					).scriptPubkey.toString('hex'));
			if (chosen && chosen !== hex)
				throw new Error('Local shutdown destination already chosen');
			close.requestedScript = hex;
		}
		if (
			!close.localShutdown &&
			(close.requestedScript || close.peerShutdown) &&
			!this.parent.updating
		) {
			const scriptPubkey = close.requestedScript
				? Buffer.from(close.requestedScript, 'hex')
				: req.script;
			if (!isValidShutdownScript(scriptPubkey, true, false))
				throw new Error('Invalid local asset close destination');
			close.localShutdown = encodeShutdownMessage({
				channelId: Buffer.from(this.id, 'hex'),
				scriptPubkey,
				shutdownNonce: Buffer.from(this.nonce('shutdown'))
			}).toString('hex');
		}
		return close.localShutdown
			? Buffer.from(close.localShutdown, 'hex')
			: undefined;
	}

	/** Fix the close this side's host retained, before its acknowledgement. */
	agree(agreed: IAssetCloseAgreed): void {
		const held = this.close.asset?.agreed;
		if (
			assetCloseSigning(this.authority, this.id) &&
			held?.finalDigest !== agreed.finalDigest
		)
			throw new Error('Asset close was already signed');
		this.close.asset = { agreed };
		this.session(agreed);
	}

	private agreed(finalDigest?: Buffer): IAssetCloseAgreed {
		const agreed = this.close.asset?.agreed;
		if (
			!agreed ||
			(finalDigest && agreed.finalDigest !== finalDigest.toString('hex'))
		)
			throw new FinalCloseProtocolError('Unmatched asset close signature');
		return agreed;
	}

	private session(agreed: IAssetCloseAgreed): {
		tx: Transaction;
		sighash: Buffer;
		peer: Buffer;
		start(
			ours: Uint8Array,
			theirs: Buffer
		): ReturnType<typeof startCommitmentSigningSession>;
	} {
		const { parent, close } = this;
		const tx = Transaction.fromHex(agreed.transaction);
		if (
			!close.localShutdown ||
			!close.peerShutdown ||
			parent.updating ||
			parent.splicing ||
			parent.htlcs ||
			agreed.stateNumber !== parent.stateNumber ||
			agreed.priorDigest !== parent.priorDigest ||
			tx.ins.length !== 1 ||
			!tx.ins[0].hash.equals(parent.hash) ||
			tx.ins[0].index !== parent.funding.fundingOutputIndex
		)
			throw new Error('Asset close no longer matches the settled channel');
		const peer = Buffer.from(parent.funding.remoteFundingPubkey, 'hex');
		const sighash = taprootKeySpendSighash(
			tx,
			0,
			[parent.script],
			[parent.value]
		);
		return {
			tx,
			sighash,
			peer,
			start: (ours, theirs) =>
				startCommitmentSigningSession(
					sighash,
					getPublicKey(this.key),
					peer,
					ours,
					theirs,
					Buffer.from(parent.fundingRoot, 'hex')
				)
		};
	}

	private peerShutdownNonce(): Buffer {
		return decodeShutdownMessage(Buffer.from(this.close.peerShutdown!, 'hex'))
			.shutdownNonce!;
	}

	/** Claim the one challenge of a slot, then sign it or return the saved share. */
	private sign(slot: string, challenge: Buffer, share: () => Buffer): Buffer {
		const transcript = challenge.toString('hex');
		const saved = this.authority.claim(slot, transcript);
		if (saved) return saved;
		const result = share();
		this.authority.finish(slot, transcript, result);
		return result;
	}

	private fix(tx: Transaction): void {
		const { parent, close } = this;
		close.locked = true;
		close.funding = {
			txid: parent.hash.toString('hex'),
			index: parent.funding.fundingOutputIndex,
			script: parent.script.toString('hex'),
			value: parent.value
		};
		if (parent.isInitiator) close.localProposalTxids = [tx.getId()];
	}

	/** The opener's partial signature and its nonce, 98 bytes. */
	offer(): Buffer {
		if (!this.parent.isInitiator)
			throw new Error('Only the channel opener offers an asset close');
		if (this.close.localProposal)
			return Buffer.from(this.close.localProposal, 'hex');
		const s = this.session(this.agreed());
		const theirs = this.peerShutdownNonce();
		const handle = this.nonce('offer', s.sighash);
		const proposal = this.sign(
			offerSlot(this.id),
			sha256(Buffer.concat([s.sighash, theirs])),
			() =>
				Buffer.concat([
					partialSignCommitment(s.start(handle, theirs), this.key, handle),
					Buffer.from(handle)
				])
		);
		this.fix(s.tx);
		this.close.localProposal = proposal.toString('hex');
		return proposal;
	}

	private finish(tx: Transaction, signature: Buffer): string {
		tx.setWitness(0, [signature]);
		return tx.toHex();
	}

	private verified(hex: string): Buffer {
		const raw = Buffer.from(hex, 'hex');
		if (!matchFinalSimpleCloseSpend(this.close, raw))
			throw new FinalCloseProtocolError('Invalid asset close signature');
		return raw;
	}

	/** The acceptor's answer to the opener's 98 bytes, and the signed close. */
	answer(
		finalDigest: Buffer,
		proposal: Buffer
	): { reply: Buffer; transaction: Buffer } {
		const { close } = this;
		const agreed = this.agreed(finalDigest);
		if (this.parent.isInitiator || proposal.length !== 98)
			throw new FinalCloseProtocolError('Unexpected asset close signature');
		if (close.localReply && close.peerTransaction) {
			if (close.peerProposal !== proposal.toString('hex'))
				throw new FinalCloseProtocolError('Peer changed its close signature');
			return {
				reply: Buffer.from(close.localReply, 'hex'),
				transaction: Buffer.from(close.peerTransaction, 'hex')
			};
		}
		const s = this.session(agreed);
		const share = proposal.subarray(0, 32),
			theirs = proposal.subarray(32);
		const handle = this.nonce('shutdown');
		if (
			!decodeShutdownMessage(
				Buffer.from(close.localShutdown!, 'hex')
			).shutdownNonce?.equals(Buffer.from(handle))
		)
			throw new Error(
				'This close was begun before the wallet was moved: force close the channel'
			);
		if (
			!isValidPublicKey(theirs.subarray(0, 33)) ||
			!isValidPublicKey(theirs.subarray(33)) ||
			theirs.equals(Buffer.from(handle))
		)
			throw new FinalCloseProtocolError('Invalid asset close nonce');
		const session = s.start(handle, theirs);
		if (!verifyPartialCommitmentSig(session, share, s.peer, theirs))
			throw new FinalCloseProtocolError('Invalid asset close signature');
		const reply = this.sign(
			answerSlot(this.id),
			sha256(Buffer.concat([s.sighash, theirs])),
			() => partialSignCommitment(session, this.key, handle)
		);
		this.fix(s.tx);
		close.peerProposal = proposal.toString('hex');
		close.localReply = reply.toString('hex');
		close.peerTransaction = this.finish(
			s.tx,
			aggregateCommitmentSig(session, reply, share)
		);
		return { reply, transaction: this.verified(close.peerTransaction) };
	}

	/** The opener's signed close, from the acceptor's 32-byte answer. */
	complete(finalDigest: Buffer, reply: Buffer): Buffer {
		const { close } = this;
		const agreed = this.agreed(finalDigest);
		if (!close.localProposal || reply.length !== 32)
			throw new FinalCloseProtocolError('Unexpected asset close answer');
		if (close.localTransaction)
			return Buffer.from(close.localTransaction, 'hex');
		const s = this.session(agreed);
		const proposal = Buffer.from(close.localProposal, 'hex');
		const theirs = this.peerShutdownNonce();
		const session = s.start(proposal.subarray(32), theirs);
		if (!verifyPartialCommitmentSig(session, reply, s.peer, theirs))
			throw new FinalCloseProtocolError('Invalid asset close signature');
		close.peerReply = reply.toString('hex');
		close.localTransaction = this.finish(
			s.tx,
			aggregateCommitmentSig(session, proposal.subarray(0, 32), reply)
		);
		return this.verified(close.localTransaction);
	}
}
