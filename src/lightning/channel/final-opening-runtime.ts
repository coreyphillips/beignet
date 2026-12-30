import type { BIP32Interface } from 'bip32';
import { Transaction } from 'bitcoinjs-lib';
import { MessageType } from '../message/types';
import type { SqliteStorage } from '../storage/sqlite-storage';
import type { IFinalOpeningCandidate } from '../storage/final-opening-candidate';
import type { FinalFundingWitnessSigner } from '../storage/final-opening-funding';
import {
	finalChannelKeys,
	finalNetworkOf,
	finalNodeKeys
} from '../storage/final-wallet-network';

export interface IFinalOpeningRuntime {
	dualFunding?: import('./asset-opening-provider').IAuxiliaryDualFunding;
	storage: SqliteStorage;
	root: BIP32Interface;
}

// Kept by host, not by node: a restarted node can share the host of a
// signature the node before it still awaits.
const hostSigning = new WeakMap<object, Map<string, Promise<void>>>();

/** Note a funding signature the opening's host has yet to answer. */
export function noteHostSigning(
	host: object,
	id: string,
	answer: Promise<unknown>
): void {
	const openings = hostSigning.get(host) ?? new Map<string, Promise<void>>();
	hostSigning.set(host, openings);
	const settled: Promise<void> = Promise.allSettled([
		openings.get(id),
		answer
	]).then(() => {
		if (openings.get(id) === settled) openings.delete(id);
	});
	openings.set(id, settled);
}

/** Resolves once the host has answered every funding signature of the opening. */
export async function hostSigningSettled(
	host: object,
	id: string
): Promise<void> {
	await hostSigning.get(host)?.get(id);
}

export interface IFinalOpeningMessage {
	signatureBatch?: Buffer[];
	batchError?: string;
	type: MessageType;
	payload: Buffer;
}
export interface IFinalOpeningResponse {
	messages: IFinalOpeningMessage[];
	fundingTx?: Buffer;
}

/** Interactive funding order uses raw input amounts, before change or fees. */
export function localSendsFirst(
	candidate: IFinalOpeningCandidate,
	node: Buffer,
	peer: string
): boolean {
	const tx = Transaction.fromHex(candidate.fundingTxHex);
	let balance = 0n;
	for (const [i, input] of candidate.inputs.entries()) {
		const value = BigInt(
			Transaction.fromHex(input.prevTxHex).outs[tx.ins[i].index].value
		);
		balance += input.isLocal ? value : -value;
	}
	return balance === 0n
		? Buffer.compare(node, Buffer.from(peer, 'hex')) < 0
		: balance < 0n;
}

/** Drive a remembered opening. Every returned wire message has already committed. */
export function resumeFinalOpening(
	runtime: IFinalOpeningRuntime,
	peer: string,
	id: string,
	message?: IFinalOpeningMessage,
	signWallet?: FinalFundingWitnessSigner
): IFinalOpeningResponse {
	const { storage, root } = runtime;
	const session = storage.loadFinalOpeningSession(id);
	if (!session || session.peer !== peer)
		throw new Error('Opening does not belong to this peer');
	const candidate = storage.loadFinalOpening(id)!;
	const localNonce = storage.loadFinalLocalTxComplete(id);
	const ourShare = storage.loadFinalPeerCommitment(id);
	const ourFunding = storage.loadFinalLocalTxSignatures(id);
	const theirFunding = storage.loadFinalPeerTxSignatures(id);
	const network = finalNetworkOf(storage);
	const localFirst = localSendsFirst(
		candidate,
		finalNodeKeys(network, root).nodePublicKey,
		peer
	);
	const messages: IFinalOpeningMessage[] = [];
	const original = storage.canSignFinalOpening;
	if (message) {
		switch (message.type) {
			case MessageType.TX_COMPLETE:
				storage.rememberFinalPeerTxComplete(id, message.payload);
				break;
			case MessageType.COMMITMENT_SIGNED:
				storage.acceptFinalPeerCommitment(
					id,
					session.terms,
					root,
					session.channelKeyIndex,
					message.payload
				);
				break;
			case MessageType.TX_SIGNATURES:
				if (localFirst && !ourFunding)
					throw new Error('Premature peer funding witnesses');
				storage.rememberFinalPeerTxSignatures(id, message.payload);
				break;
			default:
				throw new Error('Unexpected message for a remembered opening');
		}
	}
	let nonce = localNonce;
	if (!nonce && original) {
		const keys = finalChannelKeys(network, root, session.channelKeyIndex);
		nonce = storage.finalOpeningTxComplete(id, keys.fundingPrivkey);
	}
	if (nonce && (!message || !localNonce))
		messages.push({ type: MessageType.TX_COMPLETE, payload: nonce });
	const exit = storage.loadFinalOpeningExit(id);
	let share = ourShare;
	if (
		!share &&
		original &&
		nonce &&
		storage.loadFinalPeerTxComplete(id) &&
		(exit || candidate.inputs.some((i) => i.isLocal))
	) {
		share = storage.signFinalPeerCommitment(
			id,
			session.terms,
			root,
			session.channelKeyIndex
		);
	}
	if (share && (!message || !ourShare))
		messages.push({ type: MessageType.COMMITMENT_SIGNED, payload: share });
	let funding = ourFunding;
	if (
		!funding &&
		!session.assetEvidence &&
		original &&
		exit &&
		share &&
		(signWallet || !candidate.inputs.some((input) => input.isLocal)) &&
		(localFirst || storage.loadFinalPeerTxSignatures(id))
	) {
		funding = storage.finalOpeningTxSignatures(
			id,
			signWallet ??
				(() => {
					throw new Error('Unexpected local funding input');
				})
		);
	}
	if (funding && (!message || !ourFunding))
		messages.push({ type: MessageType.TX_SIGNATURES, payload: funding });
	const full = storage.loadFinalFundingTransaction(id);
	return full && (!message || !theirFunding || !ourFunding)
		? { messages, fundingTx: full }
		: { messages };
}
