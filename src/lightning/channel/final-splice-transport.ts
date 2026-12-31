import { Transaction } from 'bitcoinjs-lib';
import { encodeStfuMessage } from '../message/stfu';
import { MessageType as M } from '../message/types';
import {
	decodeTxAbortMessage,
	decodeTxAddInputMessage,
	encodeTxAbortMessage,
	decodeTxSignaturesMessage
} from '../message/interactive-tx';
import { decodeCommitmentSignedMessage } from '../message/channel-commitment';
import {
	decodeChannelReestablishMessage,
	type IChannelReestablishMessage
} from '../message/channel-reestablish';
import type { IFundingProvider } from '../node/types';
import type { IFinalSpliceAttempt } from './final-splice-state';
import { lastSpliceWire } from './final-splice-transcript';
import {
	spentSpliceInputs,
	SpliceInputsUnread,
	SpliceWaits,
	type ISpliceWait
} from './splice-look';
import type {
	IFinalOpeningRuntime,
	IFinalOpeningMessage
} from './final-opening-runtime';
import type {
	FinalSplicePlan,
	ISpliceSignatureRequest
} from './final-splice-session';
import type { IFinalFundingReference } from './final-splice-candidate';
import type { FinalFundingWitnessSigner } from '../storage/final-opening-funding';
import type { IChannelManagerConfig } from './channel-manager';

/** What the peer reads of a splice that has ended here, and of one that a close ends. */
export const SPLICE_ENDED = 'Splice has ended';
const CLOSING = 'Channel is closing';

export class FinalSpliceTransport {
	constructor(
		private readonly runtime: IFinalOpeningRuntime,
		private readonly wallet: () => Pick<
			IFundingProvider,
			'releaseInputPledges' | 'resolveFinalSpliceInputs'
		> | null,
		private readonly verify: NonNullable<
			IChannelManagerConfig['verifyRemoteFundingInput']
		>,
		private readonly fetchPrevious:
			| ((txid: string) => Promise<Buffer>)
			| undefined,
		private readonly send: (peer: string, type: M, payload: Buffer) => void,
		private readonly watch: (
			id: string,
			funding: IFinalFundingReference
		) => void,
		private readonly broadcast: (raw: Buffer) => void,
		private readonly adopted: (id: string, txid: string) => void,
		private readonly atDepth: (id: string, txid: string) => boolean,
		private readonly aborted: (id: string, reason: string) => void
	) {}
	// A fresh object distinguishes depth returning while an earlier prevout lookup was in flight.
	private readonly fundingEvidence = new Map<string, object>();
	/** Splices whose next step needs their funding's depth or the server's answer. */
	private readonly paused = new Set<string>();
	/** The depth evidence with which this connection has asked the server. */
	private readonly looked = new Map<string, object>();
	private readonly waits = new SpliceWaits();
	/** Channels whose peer has not answered yet that we take no part in a splice of its. */
	private readonly refused = new Set<string>();

	fundingDepth(id: string, confirmed: boolean): void {
		if (confirmed) {
			if (!this.fundingEvidence.has(id)) this.fundingEvidence.set(id, {});
		} else this.fundingEvidence.delete(id);
	}
	/** Whether a step of its own may take the splice on (`resume`). */
	resumes(id: string): boolean {
		return this.paused.has(id) && this.fundingEvidence.has(id);
	}
	/**
	 * Whether that step is the connection's first look at the inputs. After it
	 * only a block asks again, whatever the peer repeats.
	 */
	looksFirst(id: string): boolean {
		return (
			this.resumes(id) && this.looked.get(id) !== this.fundingEvidence.get(id)
		);
	}
	/** What a splice that this side or the peer has signed for release waits for. */
	waitsFor(id: string): ISpliceWait | undefined {
		return this.waits.get(id);
	}
	forget(id: string): void {
		this.fundingEvidence.delete(id);
		this.paused.delete(id);
		this.refused.delete(id);
		this.settled(id);
	}
	/** The splice has both signatures, or is given up: nothing waits for it. */
	private settled(id: string): void {
		this.looked.delete(id);
		this.waits.end(id);
	}
	disconnected(id: string): void {
		this.looked.delete(id);
		this.refused.delete(id);
	}
	requiresDepth(id: string, type: M): boolean {
		if (type === M.TX_ABORT) return false;
		const a = this.latest(id);
		// A peer may already have broadcast the child after we released our witnesses.
		// Its matching witnesses can still be received and assembled to recover the funding watch.
		return !!a && a.aborted === undefined && !a.adopted && this.unsigned(a);
	}
	/** Whether the peer's stfu starts a splice, since none is under way. */
	startsSplice(id: string, type: M): boolean {
		if (type !== M.STFU) return false;
		const a = this.latest(id);
		return !a || !!a.adopted || a.aborted !== undefined;
	}
	private session(id: string) {
		return this.runtime.storage.finalSpliceSession(id, this.runtime.root);
	}
	private latest(id: string) {
		return this.runtime.storage.loadFinalSpliceAttempts(id).slice(-1)[0];
	}
	private sendFor(id: string, m: IFinalOpeningMessage) {
		this.send(
			this.runtime.storage.loadFinalOpeningSession(id)!.peer,
			m.type,
			m.payload
		);
	}
	start(id: string, plan: FinalSplicePlan): void {
		if (!this.fundingEvidence.has(id))
			throw new Error('Starting a splice requires live funding depth');
		if (this.refused.has(id))
			throw new Error('Previous splice abort is incomplete');
		const session = this.session(id);
		session.begin(true, plan);
		const first = session.next();
		if (first?.wire) this.sendFor(id, first.wire);
	}
	handles(id: string, type: M, payload: Buffer): boolean {
		const storage = this.runtime.storage;
		if (
			!storage.canUpdateFinalCommitments ||
			(storage.canSpliceDualFundedAssets &&
				storage.loadFinalChannelKind(id) === 'asset')
		)
			return false;
		if (
			[
				M.STFU,
				M.SPLICE,
				M.SPLICE_ACK,
				M.SPLICE_LOCKED,
				M.TX_INIT_RBF,
				M.TX_ACK_RBF
			].includes(type)
		)
			return true;
		const a = this.latest(id);
		if (!a) return false;
		if (a.aborted !== undefined)
			return (
				type === M.TX_ABORT ||
				(type === M.COMMITMENT_SIGNED && this.signedLate(a, payload))
			);
		if (
			type === M.TX_ABORT &&
			a.funded &&
			!a.adopted &&
			(a.rbf === 'refused' || a.rbf === 'finished')
		)
			return true;
		if (type === M.COMMITMENT_SIGNED || type === M.TX_SIGNATURES) {
			if (!a.funded && !a.adopted) return true;
			const old = lastSpliceWire(a, false, type);
			if (old?.payload === payload.toString('hex')) return true;
			if (type === M.TX_SIGNATURES && a.candidate)
				return decodeTxSignaturesMessage(payload, {
					taproot: true
				}).txid.equals(
					Transaction.fromHex(a.candidate.funding.fundingTxHex).getHash()
				);
			return false;
		}
		return (
			!a.funded &&
			!a.adopted &&
			((type >= M.TX_ADD_INPUT && type <= M.TX_COMPLETE) || type === M.TX_ABORT)
		);
	}
	/**
	 * Whether a peer's commitment_signed is for the splice `a`, which this side
	 * gave up. A peer that stopped just before it signed has not heard of that.
	 */
	private signedLate(
		a: Pick<IFinalSpliceAttempt, 'messages'>,
		payload: Buffer
	): boolean {
		const ours = lastSpliceWire(a, true, M.COMMITMENT_SIGNED);
		if (!ours) return false;
		const txid = (raw: Buffer): Buffer | undefined =>
			decodeCommitmentSignedMessage(raw).fundingTxid;
		try {
			return !!txid(payload)?.equals(txid(Buffer.from(ours.payload, 'hex'))!);
		} catch {
			// Malformed: whoever takes it next says so.
			return false;
		}
	}
	/**
	 * Whether the peer waits for a splice that has ended here, or that this side
	 * has not signed. As it asks for our commitment_signed it has signed nothing
	 * for release, and it gives the splice up at our own channel_reestablish,
	 * which names none.
	 */
	keptByPeer(id: string, reestablish: Buffer): boolean {
		const a = this.latest(id);
		if (
			!a ||
			(a.aborted === undefined &&
				(!this.unsigned(a) || !!lastSpliceWire(a, true, M.COMMITMENT_SIGNED)))
		)
			return false;
		try {
			const msg = decodeChannelReestablishMessage(reestablish, {
				finalTaproot: true
			});
			return !!msg.nextFundingTxid && msg.nextFundingRetransmitFlags === 1;
		} catch {
			return false;
		}
	}
	/** The splice of `keptByPeer` ends here as well. */
	async endKept(id: string): Promise<void> {
		if (!this.latestAborted(id))
			await this.retire(
				id,
				'Splice was not signed before the connection was lost',
				'none'
			);
	}
	/**
	 * The peer closes the channel, which it cannot take back: a splice that
	 * neither side has signed for release ends. The peer is told only if it has
	 * stopped its updates for it, and its answer is not awaited, since no other
	 * splice begins.
	 */
	async endForClose(id: string): Promise<void> {
		const a = this.latest(id);
		if (
			!a ||
			a.aborted !== undefined ||
			!this.unsigned(a) ||
			this.signedByPeer(a)
		)
			return;
		await this.retire(
			id,
			CLOSING,
			lastSpliceWire(a, false, M.STFU) ? 'echo' : 'none'
		);
	}
	/** The peer waits for an answer to a splice that this side takes no part in. */
	private refuse(id: string, reason: string): void {
		this.refused.add(id);
		this.sendAbort(id, reason);
	}
	/** Whether the peer's tx_abort is its answer to that. */
	answered(id: string): boolean {
		return this.refused.delete(id);
	}
	sendAbort(id: string, reason: string): void {
		this.sendFor(id, {
			type: M.TX_ABORT,
			payload: encodeTxAbortMessage({
				channelId: Buffer.from(id, 'hex'),
				data: Buffer.from(reason)
			})
		});
	}
	private async resolve(
		id: string,
		request: ISpliceSignatureRequest,
		current: () => boolean
	): Promise<FinalFundingWitnessSigner> {
		const spent = await spentSpliceInputs(
			request.candidate,
			this.verify,
			() => {
				if (!current()) throw new Error('Splice went on without this answer');
			},
			this.signedByPeer(this.latest(id))
		);
		const wallet = this.wallet();
		if (!wallet?.resolveFinalSpliceInputs)
			throw new Error('Missing original splice wallet input verifier');
		// With a coin that is spent the splice can never confirm. It is signed all
		// the same: the peer cannot take its signature back, and only a splice that
		// both have signed lets the channel go on.
		return wallet.resolveFinalSpliceInputs(
			spent.length ? { ...request, spent } : request
		);
	}
	/**
	 * Take the splice as far as it goes, and ask the server about its inputs only
	 * where `look` says so: that takes a while. No channel_reestablish waits for
	 * it, and the peer's next messages for the channel do.
	 */
	private async drive(
		id: string,
		current: () => boolean,
		look = false
	): Promise<void> {
		const session = this.session(id);
		const a = this.latest(id);
		this.paused.delete(id);
		if (!a || a.aborted !== undefined || a.adopted || !current()) return;
		const funded = a.funded;
		const txid = funded && Transaction.fromHex(funded).getId();
		const depth = () => (txid && this.atDepth(id, txid) ? txid : undefined);
		const next = (signer?: FinalFundingWitnessSigner) => {
			if (this.unsigned(a) && !this.fundingEvidence.has(id)) {
				this.paused.add(id);
				return;
			}
			return session.next(signer, depth());
		};
		let result = next();
		while (result && current()) {
			if (result.verify) {
				const before = this.fundingEvidence.get(id);
				if (!before || !look) {
					this.paused.add(id);
					return;
				}
				this.looked.set(id, before);
				let signer: FinalFundingWitnessSigner;
				try {
					signer = await this.resolve(id, result.verify, current);
				} catch (error) {
					if (!current()) return;
					if (this.fundingEvidence.get(id) !== before) continue;
					throw error;
				}
				if (!current()) return;
				if (this.fundingEvidence.get(id) !== before) continue;
				result = next(signer);
				continue;
			}
			if (result.wire) this.sendFor(id, result.wire);
			if (result.watch) this.watch(id, result.watch);
			if (result.broadcast) {
				this.broadcast(result.broadcast);
				const assembledTxid = Transaction.fromBuffer(result.broadcast).getId();
				// A peer may already have confirmed the child before we recover its witness message.
				if (current() && this.atDepth(id, assembledTxid))
					this.depth(id, assembledTxid, true);
			}
			if (result.adopted) this.adopted(id, result.adopted);
			if (!current()) return;
			result = next();
		}
		const now = this.latest(id);
		if (now.funded) this.settled(id);
		else if (!this.unsigned(now)) this.waits.note(id, 'peer');
	}
	/** The step that asks the server, and signs for release on its answer. */
	async resume(id: string, current: () => boolean): Promise<void> {
		try {
			await this.drive(id, current, true);
		} catch (error) {
			if (current()) await this.failed(id, error, true);
		}
	}
	/**
	 * The peer cannot take back its signature for release, so a splice that has
	 * it stays, whatever fails here. Any other ends, unless this side has signed.
	 */
	private async failed(
		id: string,
		error: unknown,
		look = false
	): Promise<void> {
		// Re-read the durable witness record after asynchronous wallet and chain checks.
		const a = this.latest(id);
		if (!a || !this.unsigned(a) || a.adopted || a.aborted !== undefined)
			throw error;
		if (!this.signedByPeer(a)) {
			await this.retire(id, 'Refused splice negotiation', 'send');
			return;
		}
		const reason = error instanceof Error ? error.message : String(error);
		if (look) {
			// The next block or connection asks again.
			this.paused.add(id);
			this.waits.note(
				id,
				error instanceof SpliceInputsUnread ? 'server' : 'wallet'
			);
			if (!this.waits.tells(id, reason)) return;
		}
		// Told as an error of its own: some that a message causes close a channel.
		throw new Error(reason);
	}
	private signedByPeer(a: Pick<IFinalSpliceAttempt, 'messages'>): boolean {
		return !!lastSpliceWire(a, false, M.TX_SIGNATURES);
	}
	private unsigned(
		a: Pick<IFinalSpliceAttempt, 'messages' | 'funded'>
	): boolean {
		return !a.funded && !lastSpliceWire(a, true, M.TX_SIGNATURES);
	}
	private async release(id: string): Promise<void> {
		const a = this.latest(id);
		if (!a || a.aborted === undefined || a.inputsReleased) return;
		const inputs = a.intent.inputs.map((i) => ({
			txid: Transaction.fromHex(i.prevTxHex).getId(),
			vout: i.vout
		}));
		if (inputs.length) {
			const wallet = this.wallet();
			if (!wallet?.releaseInputPledges)
				throw new Error(
					'Original wallet is unavailable to release splice inputs'
				);
			await wallet.releaseInputPledges(inputs);
		}
		this.session(id).releasedInputs();
	}
	private async retire(
		id: string,
		reason: string,
		wire: 'send' | 'echo' | 'none'
	): Promise<void> {
		const response = this.session(id).abort(reason, wire === 'send');
		this.paused.delete(id);
		this.settled(id);
		if (wire !== 'none') this.sendFor(id, response);
		await this.release(id);
		this.aborted(id, reason);
	}
	async receive(
		id: string,
		msg: IFinalOpeningMessage,
		live: boolean,
		current: () => boolean
	): Promise<void> {
		const session = this.session(id);
		let prior = this.latest(id);
		if (msg.type === M.TX_ABORT && prior?.aborted !== undefined) {
			decodeTxAbortMessage(msg.payload);
			session.acknowledgeAbort();
			await this.release(id);
			return;
		}
		if (msg.type === M.COMMITMENT_SIGNED && prior?.aborted !== undefined) {
			// Otherwise our tx_abort is on its way already.
			if (!prior.awaitingAbortEcho) this.refuse(id, SPLICE_ENDED);
			return;
		}
		if (msg.type === M.TX_ABORT && prior && this.unsigned(prior)) {
			decodeTxAbortMessage(msg.payload);
			await this.retire(id, 'Peer aborted splice', 'echo');
			return;
		}
		if (
			msg.type === M.STFU &&
			prior?.intent.initiator &&
			prior.aborted === undefined &&
			!prior.adopted &&
			!lastSpliceWire(prior, false, M.STFU) &&
			lastSpliceWire(prior, true, M.STFU) &&
			msg.payload.length === 33 &&
			msg.payload[32] === 1 &&
			!this.runtime.storage.loadFinalOpening(id)!.isInitiator
		) {
			await this.retire(
				id,
				'Original channel opener won simultaneous quiescence',
				'none'
			);
			session.begin(false, {
				localDelta: '0',
				feeBudget: '0',
				feerate: 1,
				locktime: 0,
				inputs: [],
				outputs: []
			});
			session.continueCrossedQuiescence();
			prior = this.latest(id);
		}
		if (
			msg.type === M.STFU &&
			prior?.funded &&
			!prior.adopted &&
			msg.payload.length === 33 &&
			msg.payload[32] === 1
		) {
			if (!this.runtime.storage.loadFinalCommitmentSnapshot(id)?.quiescent)
				throw new Error('Splice replacement requires a quiescent channel');
			session.replacement('quiescent');
			this.sendFor(id, {
				type: M.STFU,
				payload: encodeStfuMessage({
					channelId: Buffer.from(id, 'hex'),
					initiator: false
				})
			});
			return;
		}
		if (
			msg.type === M.TX_ABORT &&
			prior?.funded &&
			!prior.adopted &&
			(prior.rbf === 'refused' || prior.rbf === 'finished')
		) {
			session.replacement('finished');
			return;
		}
		if (
			msg.type === M.TX_INIT_RBF ||
			msg.type === M.TX_ACK_RBF ||
			(msg.type === M.SPLICE &&
				prior?.funded &&
				!prior.adopted &&
				prior.rbf === 'quiescent')
		) {
			if (prior?.rbf === 'quiescent') session.replacement('refused');
			this.sendAbort(id, 'Splice fee replacement is unavailable');
			return;
		}
		if (this.startsSplice(id, msg.type)) {
			if (!live || msg.payload.length !== 33 || msg.payload[32] !== 1)
				throw new Error('New splice requires a live, quiescent channel');
			if (this.runtime.storage.finalSimpleCloseStarted(id)) {
				this.refuse(id, CLOSING);
				return;
			}
			session.begin(false, {
				localDelta: '0',
				feeBudget: '0',
				feerate: 1,
				locktime: 0,
				inputs: [],
				outputs: []
			});
		}
		if (
			prior?.adopted &&
			[M.TX_SIGNATURES, M.COMMITMENT_SIGNED].includes(msg.type) &&
			lastSpliceWire(prior, false, msg.type)?.payload ===
				msg.payload.toString('hex')
		)
			return;
		try {
			let previous: Buffer | undefined;
			if (msg.type === M.TX_ADD_INPUT) {
				const input = decodeTxAddInputMessage(msg.payload, { taproot: true });
				if (input.prevTxOut) {
					if (!this.fetchPrevious)
						throw new Error('Cannot resolve a compact splice input');
					previous = await this.fetchPrevious(
						Buffer.from(input.prevTxOut.txid).reverse().toString('hex')
					);
					if (!current()) return;
					if (previous.length > 65535)
						throw new Error(
							'Resolved splice prevout exceeds transaction budget'
						);
				}
			}
			session.receive(msg, previous);
			await this.drive(id, current);
		} catch (error) {
			if (current()) await this.failed(id, error);
		}
	}
	reconnectFields(id: string): Partial<IChannelReestablishMessage> {
		const a = this.latest(id);
		if (!a || a.aborted !== undefined || a.adopted) return {};
		const fields: Partial<IChannelReestablishMessage> = {};
		if (a.localLock && a.funded && this.atDepth(id, a.localLock))
			fields.myCurrentFundingLocked = {
				txid: Transaction.fromHex(a.funded).getHash(),
				retransmitFlags: 0
			};
		const raw = lastSpliceWire(a, true, M.COMMITMENT_SIGNED);
		if (!a.funded && raw) {
			const signature = decodeCommitmentSignedMessage(
				Buffer.from(raw.payload, 'hex')
			);
			fields.nextFundingTxid = signature.fundingTxid;
			fields.nextFundingRetransmitFlags = lastSpliceWire(
				a,
				false,
				M.COMMITMENT_SIGNED
			)
				? 0
				: 1;
			if (fields.nextFundingRetransmitFlags)
				fields.currentCommitNonce = this.session(id).currentNonce();
		}
		return fields;
	}
	/**
	 * The txid `validateReconnect` compares a peer's next_funding_txid with:
	 * the latest attempt's candidate, else our commitment_signed's funding
	 * txid, else the session's agreed one (#2151 Step 4c1, section 11.2).
	 */
	reconnectTxid(id: string): Buffer | undefined {
		const a = this.latest(id);
		if (!a) return undefined;
		const ours = lastSpliceWire(a, true, M.COMMITMENT_SIGNED);
		return (
			(a.candidate
				? Transaction.fromHex(a.candidate.funding.fundingTxHex).getHash()
				: ours
				? decodeCommitmentSignedMessage(Buffer.from(ours.payload, 'hex'))
						.fundingTxid
				: this.session(id).agreedFundingTxid()) ?? undefined
		);
	}
	/** Whether the latest attempt is aborted, so every next_funding_txid is refused (section 11.2). */
	latestAborted(id: string): boolean {
		const a = this.latest(id);
		return !!a && a.aborted !== undefined;
	}
	validateReconnect(id: string, msg: IChannelReestablishMessage): void {
		if (!msg.nextFundingTxid) return;
		const a = this.latest(id);
		if (!a || a.aborted !== undefined)
			throw new Error('Peer retained an unknown splice candidate');
		const txid = this.reconnectTxid(id);
		if (
			!txid?.equals(msg.nextFundingTxid) ||
			(msg.nextFundingRetransmitFlags ?? 0) > 1
		)
			throw new Error('Different splice candidate on reconnect');
		if (msg.nextFundingRetransmitFlags) {
			if (
				!this.session(id)
					.currentNonce(false)
					?.equals(msg.currentCommitNonce ?? Buffer.alloc(0))
			)
				throw new Error('Peer changed in-flight splice verification nonce');
		}
	}
	async reestablished(
		id: string,
		msg: IChannelReestablishMessage,
		current: () => boolean
	): Promise<void> {
		const a = this.latest(id);
		if (!a) return;
		if (a.aborted !== undefined) {
			this.session(id).acknowledgeAbort();
			await this.release(id);
			return;
		}
		if (
			a.funded &&
			!a.adopted &&
			(a.rbf === 'quiescent' || a.rbf === 'refused')
		)
			this.session(id).replacement('finished');
		const resend = (type: M) => {
			const w = lastSpliceWire(a, true, type);
			if (w) this.sendFor(id, { type, payload: Buffer.from(w.payload, 'hex') });
		};
		if (msg.nextFundingTxid) {
			if (msg.nextFundingRetransmitFlags) {
				resend(M.COMMITMENT_SIGNED);
			}
			resend(M.TX_SIGNATURES);
		} else if (this.unsigned(a)) {
			await this.retire(
				id,
				'Peer discarded unsigned splice on reconnect',
				'none'
			);
			return;
		} else if (!a.funded) resend(M.TX_SIGNATURES);
		if (a.localLock && this.atDepth(id, a.localLock)) resend(M.SPLICE_LOCKED);
		await this.drive(id, current);
	}
	depth(id: string, txid: string, connected: boolean): void {
		const a = this.latest(id);
		if (
			!a?.funded ||
			a.adopted ||
			Transaction.fromHex(a.funded).getId() !== txid
		)
			return;
		const wire = this.session(id).lock(txid);
		if (connected) {
			const saved = lastSpliceWire(a, true, M.SPLICE_LOCKED);
			if (wire) this.sendFor(id, wire);
			else if (saved)
				this.sendFor(id, {
					type: M.SPLICE_LOCKED,
					payload: Buffer.from(saved.payload, 'hex')
				});
		}
		const result = this.session(id).next(undefined, txid);
		if (result?.adopted) this.adopted(id, result.adopted);
	}
}
