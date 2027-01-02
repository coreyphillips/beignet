/**
 * CLI error types and BOLT failure code descriptions.
 */

import { CodedError } from '../utils/errors';

export enum BeignetErrorCode {
	// Wallet
	WALLET_CREATE_FAILED = 'WALLET_CREATE_FAILED',
	ADDRESS_FAILED = 'ADDRESS_FAILED',
	SEND_FAILED = 'SEND_FAILED',
	/** What the wallet has free does not pay for it, and with the coins that it keeps for claims on the chain it would. */
	SPONSOR_COINS_RESERVED = 'SPONSOR_COINS_RESERVED',
	REFRESH_FAILED = 'REFRESH_FAILED',
	/** Transaction cannot be fee-bumped (unknown, confirmed, or not RBF/CPFP-able). */
	NOT_BOOSTABLE = 'NOT_BOOSTABLE',
	/** Consolidation needs at least two spendable UTXOs. */
	NOTHING_TO_CONSOLIDATE = 'NOTHING_TO_CONSOLIDATE',
	/** Another instance already holds the data-dir lock. */
	INSTANCE_ALREADY_RUNNING = 'INSTANCE_ALREADY_RUNNING',
	// A wallet that can hold assets: its upgrade, the way back and its start.
	// Each refusal has changed nothing. `details.channelIds` are the channels
	// that it is about, where it is about some.
	/** No database of this wallet is there. */
	NO_WALLET = 'NO_WALLET',
	/** Another program has the wallet's database or its signer file open. */
	WALLET_IN_USE = 'WALLET_IN_USE',
	/** A row that coins hang on does not read, so the wallet stays as it is. */
	WALLET_ROW_UNREADABLE = 'WALLET_ROW_UNREADABLE',
	/** An asset channel of the older kind is open, or its close is not settled. */
	OLD_ASSET_CHANNEL = 'OLD_ASSET_CHANNEL',
	/** The way back waits until no final or asset channel holds coins. */
	FINAL_CHANNEL_OPEN = 'FINAL_CHANNEL_OPEN',
	/**
	 * The wallet was moved, or restored from a copy, and a final channel is
	 * open. It starts with the person's word that no other copy of it runs:
	 * `onlyCopy`, or `beignet start --only-copy`, once.
	 */
	WALLET_MOVED = 'WALLET_MOVED',
	/** The database is from before a channel was opened that its signer file knows. */
	WALLET_OUTDATED = 'WALLET_OUTDATED',
	/** The signer file is missing or damaged while a final channel is open. */
	SIGNER_MISSING = 'SIGNER_MISSING',
	/** A restore waits for the wallet's next start. */
	RESTORE_PENDING = 'RESTORE_PENDING',
	/** A recovery mode is set, which such a wallet does not run with. */
	RECOVERY_MODE_ON = 'RECOVERY_MODE_ON',
	/** Guardians keep this wallet's state, which such a wallet does not run with. */
	GUARDIANS_ON = 'GUARDIANS_ON',

	// Payments
	PAYMENT_FAILED = 'PAYMENT_FAILED',
	PAYMENT_TIMEOUT = 'PAYMENT_TIMEOUT',
	INVOICE_EXPIRED = 'INVOICE_EXPIRED',
	NO_ROUTE = 'NO_ROUTE',
	/** No route fits under the caller's cltvLimit; nothing was sent (#751). */
	CLTV_EXCEEDS_MAX = 'CLTV_EXCEEDS_MAX',
	/**
	 * Every route costs more than the caller's fee cap (maxFeeSats or
	 * maxFeeMsat); nothing was sent. The same request meets the same cap, so
	 * it is permanent, like CLTV_EXCEEDS_MAX (#1001).
	 */
	FEE_EXCEEDS_MAX = 'FEE_EXCEEDS_MAX',
	PAY_ALL_REVIEW_EXPIRED = 'PAY_ALL_REVIEW_EXPIRED',
	PAY_ALL_REMAINDER = 'PAY_ALL_REMAINDER',
	PAY_ALL_BUDGET_MISMATCH = 'PAY_ALL_BUDGET_MISMATCH',
	/** The node has no chain tip yet, so a height-relative bound cannot be set. */
	CHAIN_NOT_SYNCED = 'CHAIN_NOT_SYNCED',
	/** User-supplied BOLT 11 string failed to parse. */
	INVALID_INVOICE = 'INVALID_INVOICE',
	/** User-supplied BOLT 12 offer string failed to parse. */
	INVALID_OFFER = 'INVALID_OFFER',
	/** A hold settle or cancel left parts parked (refused by a channel, or already under way). */
	HOLD_RESOLUTION_PENDING = 'HOLD_RESOLUTION_PENDING',

	// Channels
	CHANNEL_NOT_FOUND = 'CHANNEL_NOT_FOUND',
	CLOSE_FAILED = 'CLOSE_FAILED',
	FORCE_CLOSE_FAILED = 'FORCE_CLOSE_FAILED',
	/**
	 * The peer has proven, in channel_reestablish, that it holds the
	 * revocation for this channel's stored commitment (issues #905 and #915),
	 * so no force close of it may be broadcast: not an automatic one, and not
	 * the operator's acknowledged one either, because acceptStaleStateRisk
	 * accepts a risk and this is a certainty. 409, not 400: nothing in the
	 * request changes the answer.
	 */
	FORCE_CLOSE_REVOKED = 'FORCE_CLOSE_REVOKED',
	ZERO_CONF_FAILED = 'ZERO_CONF_FAILED',

	// Peers
	PEER_NOT_CONNECTED = 'PEER_NOT_CONNECTED',
	CONNECT_TIMEOUT = 'CONNECT_TIMEOUT',
	// JIT receive (issue #671): the LSP declined the intent, quoted above the
	// wallet's ceiling, or answered with no intercept scid. A policy refusal
	// the caller can act on (ask for less, raise the ceiling), never a fault.
	JIT_REFUSED = 'JIT_REFUSED',
	/** A swap past CREATED/HELD cannot be cancelled; it resolves on chain. */
	SWAP_NOT_CANCELLABLE = 'SWAP_NOT_CANCELLABLE',
	// The LSP never answered the intent inside the ack window.
	JIT_TIMEOUT = 'JIT_TIMEOUT',
	/**
	 * A receive that named no peer walked the ranked primaries (issue #1922)
	 * and none took it: each was unreachable, timed out, declined, or was not
	 * reached inside the budget. The message names every one's reason.
	 * Transient as a whole, since a down or slow primary is the usual cause.
	 */
	NO_PRIMARY_AVAILABLE = 'NO_PRIMARY_AVAILABLE',
	CONNECT_FAILED = 'CONNECT_FAILED',

	// Channels
	INSUFFICIENT_BALANCE = 'INSUFFICIENT_BALANCE',
	DUPLICATE_PAYMENT = 'DUPLICATE_PAYMENT',
	CHANNEL_NOT_READY = 'CHANNEL_NOT_READY',
	OPEN_FAILED = 'OPEN_FAILED',
	/** The node has no funding provider able to serve this open or splice. */
	FUNDING_PROVIDER_REQUIRED = 'FUNDING_PROVIDER_REQUIRED',
	/**
	 * This node would refuse a brand-new channel right now (issue #906's
	 * fence), so it will not promise one to a counterparty. Transient: the
	 * fence lifts with the first chain tip, or when a capsule restore
	 * settles.
	 */
	NEW_CHANNELS_REFUSED = 'NEW_CHANNELS_REFUSED',
	/** The fee estimator has no sample to go by; retry shortly. */
	FEE_ESTIMATE_NOT_READY = 'FEE_ESTIMATE_NOT_READY',
	/** option_splice/option_quiesce is missing on one side of the pair. */
	SPLICING_NOT_NEGOTIATED = 'SPLICING_NOT_NEGOTIATED',
	/** The channel would splice, but is busy with a state that ends on its own. */
	SPLICE_BUSY = 'SPLICE_BUSY',
	/** The channel exists but would not start the splice (state, peer, size). */
	SPLICE_REFUSED = 'SPLICE_REFUSED',
	/** The engine would not cancel the channel's released asset conversion (#2151 Step 6c1). */
	CONVERSION_CANCEL_REFUSED = 'CONVERSION_CANCEL_REFUSED',
	/** The engine would not bump the channel's released asset conversion (#2151 Step 6d). */
	CONVERSION_BUMP_REFUSED = 'CONVERSION_BUMP_REFUSED',
	/** The engine would not start converting the channel (#2151 E1). */
	CONVERSION_START_REFUSED = 'CONVERSION_START_REFUSED',

	// Budget
	SPENDING_LIMIT_EXCEEDED = 'SPENDING_LIMIT_EXCEEDED',
	SERVICE_DRAINING = 'SERVICE_DRAINING',
	IDEMPOTENCY_CONFLICT = 'IDEMPOTENCY_CONFLICT',

	// Node
	NODE_DESTROYED = 'NODE_DESTROYED',
	INVALID_PARAMS = 'INVALID_PARAMS',
	NOT_FOUND = 'NOT_FOUND',
	BODY_TOO_LARGE = 'BODY_TOO_LARGE',
	MNEMONIC_REQUIRES_AUTH = 'MNEMONIC_REQUIRES_AUTH',
	UNAUTHORIZED = 'UNAUTHORIZED',
	RATE_LIMITED = 'RATE_LIMITED',
	// Browser guards (issue #1005), enforced only while no credential is
	// configured: a web page can reach a loopback daemon with a body it did
	// not label application/json, with a foreign Origin, or through a DNS
	// name that rebinds to 127.0.0.1. Each refusal names what to fix.
	/** A request body whose Content-Type is not application/json (415). */
	UNSUPPORTED_MEDIA_TYPE = 'UNSUPPORTED_MEDIA_TYPE',
	/** An Origin or Sec-Fetch-Site header from a page this daemon does not serve (403). */
	CROSS_SITE_REQUEST_REFUSED = 'CROSS_SITE_REQUEST_REFUSED',
	/** A Host header that is not the loopback name the daemon is bound on (421). */
	HOST_NOT_ALLOWED = 'HOST_NOT_ALLOWED',
	/** A request body that is not valid JSON. */
	INVALID_JSON = 'INVALID_JSON',
	/** A fault the daemon will not describe; the message is scrubbed. */
	INTERNAL_ERROR = 'INTERNAL_ERROR',
	/** A credential without the scope the route needs (403). */
	FORBIDDEN = 'FORBIDDEN',
	/** A resource with nothing recorded yet, such as fee samples (404). */
	NO_DATA = 'NO_DATA',

	// On-chain wallet
	DESCRIPTOR_EXPORT_FAILED = 'DESCRIPTOR_EXPORT_FAILED',
	PSBT_BUILD_FAILED = 'PSBT_BUILD_FAILED',
	PSBT_IMPORT_FAILED = 'PSBT_IMPORT_FAILED',
	PSBT_COMBINE_FAILED = 'PSBT_COMBINE_FAILED',
	FEE_ESTIMATE_FAILED = 'FEE_ESTIMATE_FAILED',

	// Channels and payments
	/** A cooperative close the channel cannot offer as asked. */
	CLOSE_UNAVAILABLE = 'CLOSE_UNAVAILABLE',
	/** The channel would close, but is busy with a state that ends on its own. */
	CLOSE_BUSY = 'CLOSE_BUSY',
	/** A first-hop peer the route names has no channel with this node. */
	NO_CHANNEL_TO_HOP = 'NO_CHANNEL_TO_HOP',
	/** A commitment feerate the channel would not take. */
	UPDATE_FEE_FAILED = 'UPDATE_FEE_FAILED',
	/** Unknown channel, wrong state, or nothing recorded to rebroadcast. */
	REBROADCAST_FAILED = 'REBROADCAST_FAILED',
	/**
	 * The export of this node's cached signature over the peer's commitment
	 * was refused (issue #2248, d): a taproot channel, or nothing sent.
	 */
	EARLIER_SIGNATURE_EXPORT_REFUSED = 'EARLIER_SIGNATURE_EXPORT_REFUSED',
	/**
	 * The import of the peer's signature over our commitment on the funding
	 * a held splice spent was refused, with the check that failed (issue
	 * #2248, d). Nothing was written.
	 */
	EARLIER_SIGNATURE_IMPORT_REFUSED = 'EARLIER_SIGNATURE_IMPORT_REFUSED',

	// On-chain sweep
	SWEEP_UNAVAILABLE = 'SWEEP_UNAVAILABLE',
	SWEEP_INPUT_UNAVAILABLE = 'SWEEP_INPUT_UNAVAILABLE',
	SWEEP_INPUT_RESERVED = 'SWEEP_INPUT_RESERVED',
	SWEEP_QUOTE_EXPIRED = 'SWEEP_QUOTE_EXPIRED',
	SWEEP_NOT_PREPARED = 'SWEEP_NOT_PREPARED',
	SWEEP_ALREADY_SUBMITTED = 'SWEEP_ALREADY_SUBMITTED',
	SWEEP_PENDING = 'SWEEP_PENDING',
	SWEEP_NOT_PERSISTED = 'SWEEP_NOT_PERSISTED',
	SWEEP_JOURNAL_INVALID = 'SWEEP_JOURNAL_INVALID',
	SWEEP_JOURNAL_CONFLICT = 'SWEEP_JOURNAL_CONFLICT',
	SWEEP_JOURNAL_FULL = 'SWEEP_JOURNAL_FULL',
	/** A requestId already used for a different sweep. */
	REQUEST_ID_CONFLICT = 'REQUEST_ID_CONFLICT',

	// Automatic and FFOR receive
	RECEIVE_UNAVAILABLE = 'RECEIVE_UNAVAILABLE',
	RECEIVE_PENDING = 'RECEIVE_PENDING',
	RECEIVE_BUSY = 'RECEIVE_BUSY',
	AMOUNT_TOO_SMALL = 'AMOUNT_TOO_SMALL',
	INVALID_REVIEW = 'INVALID_REVIEW',
	QUOTE_EXPIRED = 'QUOTE_EXPIRED',
	FEE_CHANGED = 'FEE_CHANGED',
	/** A durable invoice write did not land. */
	DURABILITY_FAILED = 'DURABILITY_FAILED',
	/** An FFOR epoch, invoice, credit or provisioning the engine refused. */
	FFOR_REFUSED = 'FFOR_REFUSED',

	// L402 fetch: an L402Error's code under an L402_ prefix, and the fetch's
	// own refusals
	L402_PRICE_ABOVE_CAP = 'L402_PRICE_ABOVE_CAP',
	L402_AMOUNTLESS_INVOICE = 'L402_AMOUNTLESS_INVOICE',
	L402_HASH_COMMITMENT_MISMATCH = 'L402_HASH_COMMITMENT_MISMATCH',
	L402_UNVERIFIABLE_MACAROON = 'L402_UNVERIFIABLE_MACAROON',
	L402_UNUSABLE_MACAROON = 'L402_UNUSABLE_MACAROON',
	L402_INVALID_INVOICE = 'L402_INVALID_INVOICE',
	L402_NO_PAYER = 'L402_NO_PAYER',
	L402_CROSS_ORIGIN_CHALLENGE = 'L402_CROSS_ORIGIN_CHALLENGE',
	L402_PREIMAGE_MISMATCH = 'L402_PREIMAGE_MISMATCH',
	L402_FETCH_FAILED = 'L402_FETCH_FAILED',
	RESPONSE_TOO_LARGE = 'RESPONSE_TOO_LARGE',
	PRIVATE_NETWORK_REFUSED = 'PRIVATE_NETWORK_REFUSED',

	// Recovery (docs/RECOVERY-PROTOCOL.md section 8)
	RECOVERY_UNAVAILABLE = 'RECOVERY_UNAVAILABLE',
	GUARDIAN_UNREACHABLE = 'GUARDIAN_UNREACHABLE',
	NODE_RESTORE_PENDING = 'NODE_RESTORE_PENDING',
	NODE_RESTART_REQUIRED = 'NODE_RESTART_REQUIRED',
	RESTORE_IN_PROGRESS = 'RESTORE_IN_PROGRESS',
	RESTORE_NOT_PENDING = 'RESTORE_NOT_PENDING',
	RESTORE_NO_QUORUM = 'RESTORE_NO_QUORUM',
	RESTORE_UNKNOWN_NAMESPACE = 'RESTORE_UNKNOWN_NAMESPACE',
	RESTORE_CONFLICT = 'RESTORE_CONFLICT',
	RESTORE_CAS_EXHAUSTED = 'RESTORE_CAS_EXHAUSTED',
	RESTORE_HEAD_UNVERIFIABLE = 'RESTORE_HEAD_UNVERIFIABLE',
	RESTORE_TARGET_UNSUPPORTED = 'RESTORE_TARGET_UNSUPPORTED',
	RESTORE_ROTATED = 'RESTORE_ROTATED',
	ROTATION_IN_PROGRESS = 'ROTATION_IN_PROGRESS',
	ROTATION_UNAVAILABLE = 'ROTATION_UNAVAILABLE',
	ROTATION_NO_QUORUM = 'ROTATION_NO_QUORUM',
	ROTATION_NOT_CATCHING_UP = 'ROTATION_NOT_CATCHING_UP',
	CAPSULE_RESTORE_UNSUPPORTED = 'CAPSULE_RESTORE_UNSUPPORTED',
	CAPSULE_RESTORE_NO_CANDIDATES = 'CAPSULE_RESTORE_NO_CANDIDATES',
	CAPSULE_RESTORE_TARGET_DIRTY = 'CAPSULE_RESTORE_TARGET_DIRTY',
	CAPSULE_RESTORE_FAILED = 'CAPSULE_RESTORE_FAILED',
	CAPSULE_RESTORE_GUARDIAN_BACKED = 'CAPSULE_RESTORE_GUARDIAN_BACKED',
	CAPSULE_RESTORE_QUORUM_NAMESPACE = 'CAPSULE_RESTORE_QUORUM_NAMESPACE',
	CAPSULE_RESTORE_INSTALL_FAILED = 'CAPSULE_RESTORE_INSTALL_FAILED',

	// Direct funding: DirectFundingErrorCode, carried through verbatim
	MALFORMED = 'MALFORMED',
	UNSUPPORTED_VERSION = 'UNSUPPORTED_VERSION',
	EXPIRED = 'EXPIRED',
	EXPIRY_TOO_DISTANT = 'EXPIRY_TOO_DISTANT',
	INVALID_SIGNATURE = 'INVALID_SIGNATURE',
	WRONG_SIGNER = 'WRONG_SIGNER',
	WRONG_CHAIN = 'WRONG_CHAIN',
	TOO_MANY_REQUESTS = 'TOO_MANY_REQUESTS',
	NOT_PERSISTED = 'NOT_PERSISTED',
	UNREACHABLE = 'UNREACHABLE',
	AMOUNT_REQUIRED = 'AMOUNT_REQUIRED',
	AMOUNT_MISMATCH = 'AMOUNT_MISMATCH',
	NO_SUITABLE_UTXO = 'NO_SUITABLE_UTXO',
	OFFER_DECLINED = 'OFFER_DECLINED',
	SIGN_REQUEST_REFUSED = 'SIGN_REQUEST_REFUSED',
	EXCHANGE_TIMEOUT = 'EXCHANGE_TIMEOUT',
	// Asset channels (issue #2093). All three refuse a start; none is an
	// answer to a request.
	/**
	 * The database holds asset channels and no attached extension supplies
	 * the provider that runs them. The node was not started and no channel
	 * row was changed: start it with that extension and it runs. A final
	 * wallet is refused the same way, also when a channel's records do not
	 * say whether it holds an asset, and while a payment is in flight in an
	 * asset channel beside an extension that does not declare payments
	 * (#2403).
	 */
	ASSET_PROVIDER_REQUIRED = 'ASSET_PROVIDER_REQUIRED',
	/** Two attached extensions both supply an asset channel provider. */
	ASSET_PROVIDER_CONFLICT = 'ASSET_PROVIDER_CONFLICT',
	/**
	 * The extension whose provider the node was being built with refused the
	 * node in bind(). A provider that was never given its node cannot run a
	 * channel, so the node was not started.
	 */
	ASSET_PROVIDER_FAILED = 'ASSET_PROVIDER_FAILED',
	/**
	 * A restore holds asset channels and the extension that supplies the
	 * node's asset channels did not say it can restore them. Nothing of the
	 * restore was installed.
	 */
	ASSET_RESTORE_REFUSED = 'ASSET_RESTORE_REFUSED',
	/**
	 * The payment has an HTLC on a channel a capsule restore left out, so
	 * this wallet cannot know what became of it. It may have been paid: it
	 * is not cancelled, and it stays PENDING with `unresolved` on its row.
	 */
	PAYMENT_UNRESOLVED = 'PAYMENT_UNRESOLVED',
	/**
	 * The wallet holds asset channels and was started in a guardian
	 * recovery mode (`async-remote` or `quorum`). Nothing was started and
	 * nothing reached a guardian: close the asset channels, or start
	 * without the guardian backup.
	 */
	ASSET_GUARDIAN_START_REFUSED = 'ASSET_GUARDIAN_START_REFUSED',
	// Host extensions (docs/EXTENSIONS.md).
	/**
	 * A refusal from an extension's route. The envelope carries the
	 * extension's id and its own code under `error.extension`, and the status
	 * is the one the extension chose.
	 */
	EXTENSION_ERROR = 'EXTENSION_ERROR',
	/** A route of an extension that is not running (503). */
	EXTENSION_UNAVAILABLE = 'EXTENSION_UNAVAILABLE'
}

/**
 * Every code a BeignetError can carry, as the string the daemon answers with.
 * A closed union, so a switch over `code` can be exhaustive, and comparing
 * against either the enum member or its string compiles.
 */
export type BeignetErrorCodeValue = `${BeignetErrorCode}`;

const BEIGNET_ERROR_CODES: ReadonlySet<string> = new Set(
	Object.values(BeignetErrorCode)
);

/** Whether a value is one of BeignetErrorCode's strings. */
export function isBeignetErrorCode(
	code: unknown
): code is BeignetErrorCodeValue {
	return typeof code === 'string' && BEIGNET_ERROR_CODES.has(code);
}

export class BeignetError extends CodedError<BeignetErrorCodeValue> {
	failureCode?: number;
	/**
	 * The payment the error is about, hex. Set on PAYMENT_TIMEOUT, and on the
	 * daemon's DUPLICATE_PAYMENT for a keyed offer retry: an offer or keysend
	 * caller never saw the hash, and needs it to look the payment up before
	 * deciding to pay again (issue #1094).
	 */
	paymentHash?: string;
	/**
	 * What the refusal is about, for a caller that shows it. Set only where
	 * the code documents it: ASSET_RESTORE_REFUSED and ASSET_PROVIDER_REQUIRED
	 * of a capsule restore carry `assetChannels`, the asset channels the
	 * restore holds. ASSET_PROVIDER_REQUIRED of a start carries `channelIds`,
	 * the stored asset channels, and `unreadable`, `{ channelId, reason }` for
	 * each final channel whose records do not read, when there is one. The
	 * refusals of a wallet that can hold assets carry `channelIds` too.
	 */
	details?: Record<string, unknown>;

	constructor(
		code: BeignetErrorCodeValue,
		message: string,
		failureCode?: number
	) {
		super(code, message);
		this.name = 'BeignetError';
		this.failureCode = failureCode;
	}

	toJSON(): {
		code: string;
		message: string;
		failureCode?: number;
		paymentHash?: string;
		details?: Record<string, unknown>;
	} {
		const json: {
			code: string;
			message: string;
			failureCode?: number;
			paymentHash?: string;
			details?: Record<string, unknown>;
		} = {
			code: this.code,
			message: this.message
		};
		if (this.failureCode !== undefined) json.failureCode = this.failureCode;
		if (this.paymentHash !== undefined) json.paymentHash = this.paymentHash;
		if (this.details !== undefined) json.details = this.details;
		return json;
	}
}

/**
 * Check if a BeignetError is retryable.
 * Returns false for permanent failures (BOLT 4 PERM flag, invalid params, etc.).
 * Returns true for transient failures (timeout, no route, peer disconnected).
 */
export function isRetryableError(err: BeignetError): boolean {
	// Permanent error codes — never retry
	const permanentCodes: Set<string> = new Set([
		BeignetErrorCode.INVALID_PARAMS,
		BeignetErrorCode.INVALID_INVOICE,
		BeignetErrorCode.INVALID_OFFER,
		BeignetErrorCode.NODE_DESTROYED,
		BeignetErrorCode.INVOICE_EXPIRED,
		BeignetErrorCode.DUPLICATE_PAYMENT,
		BeignetErrorCode.UNAUTHORIZED,
		BeignetErrorCode.BODY_TOO_LARGE,
		BeignetErrorCode.MNEMONIC_REQUIRES_AUTH,
		// The browser guards refuse the request's shape, which a retry repeats.
		BeignetErrorCode.UNSUPPORTED_MEDIA_TYPE,
		BeignetErrorCode.CROSS_SITE_REQUEST_REFUSED,
		BeignetErrorCode.HOST_NOT_ALLOWED,
		BeignetErrorCode.SPENDING_LIMIT_EXCEEDED,
		BeignetErrorCode.SERVICE_DRAINING,
		// A node with no funding provider will not grow one on a retry.
		BeignetErrorCode.FUNDING_PROVIDER_REQUIRED,
		// The caller's own CLTV bound refused every route; the same request
		// meets the same bound.
		BeignetErrorCode.CLTV_EXCEEDS_MAX,
		// The caller's own fee cap refused every route, before anything was
		// sent. Answered 409, never a retryable 5xx: as PAYMENT_FAILED it
		// made payInvoiceWithRetry and daemon clients retry a deterministic
		// refusal with backoff (#1001).
		BeignetErrorCode.FEE_EXCEEDS_MAX,
		BeignetErrorCode.PAY_ALL_REVIEW_EXPIRED,
		BeignetErrorCode.PAY_ALL_REMAINDER,
		BeignetErrorCode.PAY_ALL_BUDGET_MISMATCH
	]);
	if (permanentCodes.has(err.code)) return false;

	// BOLT 4 PERM flag (0x4000) — permanent failure
	if (err.failureCode !== undefined && err.failureCode & 0x4000) return false;

	// Retryable error codes. Every code the daemon answers with a 502/503/504
	// must be in here: those statuses tell a caller to try again, and a
	// permanent failure that reads as retryable is worse than no code at all.
	// A test walks the status map and fails if the two ever disagree.
	const retryableCodes: Set<string> = new Set([
		BeignetErrorCode.PAYMENT_TIMEOUT,
		BeignetErrorCode.PEER_NOT_CONNECTED,
		BeignetErrorCode.NO_ROUTE,
		// The estimator's seed lands within milliseconds of construction.
		BeignetErrorCode.FEE_ESTIMATE_NOT_READY,
		// The tip arrives with the first header.
		BeignetErrorCode.CHAIN_NOT_SYNCED,
		// The new-channel fence lifts with the first header too, or when the
		// capsule restore it is holding for settles.
		BeignetErrorCode.NEW_CHANNELS_REFUSED,
		// A splice held off by an unacknowledged abort, a peer-owned quiescence
		// session or settling HTLCs: the same request works once that ends.
		BeignetErrorCode.SPLICE_BUSY,
		// A close held off by an asset conversion that is not over yet.
		BeignetErrorCode.CLOSE_BUSY,
		// Parked parts a disconnected channel refused go through once it
		// reestablishes, and a set already settling reaches its end state.
		BeignetErrorCode.HOLD_RESOLUTION_PENDING,
		// A peer that is down or slow now can be up on the next attempt. These
		// only read as permanent before because they fell through the default.
		BeignetErrorCode.CONNECT_FAILED,
		BeignetErrorCode.CONNECT_TIMEOUT,
		BeignetErrorCode.JIT_TIMEOUT,
		// Every primary was down, slow or declining at once; the next walk
		// finds a different world.
		BeignetErrorCode.NO_PRIMARY_AVAILABLE,
		// Reaching an upstream (the fee source, an L402 target, a guardian
		// quorum) failed; the next attempt reaches a different world.
		BeignetErrorCode.FEE_ESTIMATE_FAILED,
		BeignetErrorCode.L402_FETCH_FAILED,
		BeignetErrorCode.RESTORE_HEAD_UNVERIFIABLE,
		BeignetErrorCode.RECOVERY_UNAVAILABLE,
		// A node-hosted guardian that did not answer a resolve probe (#699).
		BeignetErrorCode.GUARDIAN_UNREACHABLE,
		BeignetErrorCode.ROTATION_NO_QUORUM,
		BeignetErrorCode.ROTATION_NOT_CATCHING_UP,
		// Recovery holds that resolve on their own or on a restart.
		BeignetErrorCode.NODE_RESTORE_PENDING,
		BeignetErrorCode.NODE_RESTART_REQUIRED,
		BeignetErrorCode.RESTORE_NO_QUORUM,
		BeignetErrorCode.RESTORE_CAS_EXHAUSTED,
		// Direct funding (issue #613): no lane could carry a frame, the receiver
		// never finished the exchange, or a storage write did not land. All three
		// are refused BEFORE the witness leaves, so nothing was spent and the next
		// attempt reaches a different world.
		BeignetErrorCode.UNREACHABLE,
		BeignetErrorCode.EXCHANGE_TIMEOUT,
		BeignetErrorCode.NOT_PERSISTED,
		// A sweep's input reservation that did not reach storage, refused so
		// the same request can run again.
		BeignetErrorCode.SWEEP_NOT_PERSISTED,
		// An extension that is still attaching, or that a restart brings back.
		BeignetErrorCode.EXTENSION_UNAVAILABLE
	]);
	if (retryableCodes.has(err.code)) return true;

	// PAYMENT_FAILED without PERM failureCode is retryable
	if (err.code === BeignetErrorCode.PAYMENT_FAILED) return true;

	// Default: not retryable for unknown codes
	return false;
}

/**
 * Check if a BeignetError is a permanent (non-retryable) failure.
 * Inverse of isRetryableError — returns true for errors the agent should give up on.
 */
export function isPermanentFailure(err: BeignetError): boolean {
	return !isRetryableError(err);
}

/**
 * BOLT 4 failure codes (base values, without flag bits) → human-readable names.
 * Numbers are the spec failure codes; flag bits (PERM 0x4000 / NODE 0x2000 /
 * BADONION 0x8000 / UPDATE 0x1000) are stripped and reported separately by
 * describeFailureCode().
 */
const FAILURE_DESCRIPTIONS: Record<number, string> = {
	0x8000: 'BadOnion flag',
	0x4000: 'Perm flag (permanent failure)',
	0x2000: 'Node flag (node failure)',
	0x1000: 'Update flag (channel update enclosed)',
	1: 'invalid_realm',
	2: 'node_failure',
	3: 'required_node_feature_missing',
	4: 'invalid_onion_version',
	5: 'invalid_onion_hmac',
	6: 'invalid_onion_key',
	7: 'temporary_channel_failure',
	8: 'permanent_channel_failure',
	9: 'required_channel_feature_missing',
	10: 'unknown_next_peer',
	11: 'amount_below_minimum',
	12: 'fee_insufficient',
	13: 'incorrect_cltv_expiry',
	14: 'expiry_too_soon',
	15: 'incorrect_or_unknown_payment_details',
	18: 'final_incorrect_cltv_expiry',
	19: 'final_incorrect_htlc_amount',
	20: 'channel_disabled',
	21: 'expiry_too_far',
	23: 'mpp_timeout'
};

export function describeFailureCode(code: number): string {
	// Direct lookup first (handles both base codes and standalone flags)
	const direct = FAILURE_DESCRIPTIONS[code];
	if (direct) return direct;

	// Decompose composite BOLT 4 failure codes by stripping flag bits
	const PERM = 0x4000;
	const NODE = 0x2000;
	const UPDATE = 0x1000;

	const flags: string[] = [];
	let baseCode = code;

	if (baseCode & PERM) {
		flags.push('PERM');
		baseCode &= ~PERM;
	}
	if (baseCode & NODE) {
		flags.push('NODE');
		baseCode &= ~NODE;
	}
	if (baseCode & UPDATE) {
		flags.push('UPDATE');
		baseCode &= ~UPDATE;
	}

	if (flags.length > 0) {
		const baseName = FAILURE_DESCRIPTIONS[baseCode];
		if (baseName) {
			return `${flags.join('|')}|${baseName}`;
		}
	}

	return `unknown_failure (${code})`;
}
