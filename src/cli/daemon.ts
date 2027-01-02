/**
 * HTTP daemon: lightweight http.createServer() on 127.0.0.1.
 * Routes HTTP endpoints to BeignetNode methods.
 * Uniform JSON envelope: { ok: true, result } or { ok: false, error: { code, message } }.
 */

import { validateIrohConfig } from './iroh-config';
import { validatePorchConfig } from './porch-config';
import { validateElectrumTlsConfig } from './electrum-tls-config';
import {
	normalizeIrohEndpointId,
	validateIrohRelayUrl
} from '../lightning/transport/iroh';
import * as http from 'http';
import * as net from 'net';
import * as https from 'https';
import * as fs from 'fs';
import { createHash } from 'crypto';
import { Console } from 'console';
import type { BeignetNodeOptions } from './beignet-node';
import { ChannelErrorCode } from '../lightning/channel/channel-actions';
import type { IEarlierSignatureOperatorValues } from '../lightning/channel/earlier-signature';
import {
	BeignetNode,
	jitReceiveRefusal,
	leaseRatesRefusal,
	parseRecoveryMode,
	spliceRefusalError
} from './beignet-node';
import {
	GUARDIAN_RECORD_LIMIT_FLOOR_BYTES,
	parseGuardianEntry
} from '../lightning/recovery';
import type { ILogger } from '../logger';
import { createConsoleLogger } from '../logger';
import type { BeignetErrorCodeValue } from './errors';
import { BeignetError } from './errors';
import { L402Error } from '../lightning/l402';
import type {
	ApiResponse,
	BeignetNodeEvents,
	PaymentInfo,
	RouteHop,
	SpliceResult
} from './types';
import { getOpenApiSpec } from './openapi';
import { resolveBackupDestination } from './backup-destination';
import { backupMacPath } from './backup-mac';
import { SIGNER_SUFFIX } from '../lightning/storage/final-opening-authority';
import { configPath, pidPath } from './config';
import type { IWebhookStorage } from './webhooks';
import {
	WEBHOOK_SECRETS_STORAGE_KEY,
	WebhookManager,
	webhookMetrics,
	webhookTargetRefusal
} from './webhooks';
import type { RateLimitOptions } from './http-rate-limiter';
import { HttpRateLimiter, clientKeyForRequest } from './http-rate-limiter';
import { encodeBip21 } from '../utils/transaction';
import { unpatchedNodeWarning } from '../utils/node-version';
import type {
	ApiKeyDefinition,
	ApiScope,
	AuthSuccess,
	StoredKeyOverride
} from './auth';
import {
	ApiKeyAuthenticator,
	AUTH_KEY_OVERRIDES_STORAGE_KEY,
	getRouteScopes,
	scopesAllowRoute
} from './auth';
import type { HandledRouteKey } from './routes';
import type {
	IBeignetExtension,
	IExtensionRefusal,
	IExtensionRoute
} from './extension';
import {
	EXTENSION_API,
	extensionRefusal,
	extensionRouteKey,
	validateExtensions,
	withExtensionOperations
} from './extension';
import { dispatchTable, routeKeysWhere } from './routes';

/** The daemon keeps its keys, webhooks and queue in SQLite, so it takes no storage. */
export interface DaemonOptions extends Omit<BeignetNodeOptions, 'storage'> {
	daemonPort?: number;
	daemonHost?: string;
	/** Legacy single bearer token. Still honored, with implicit admin scope. */
	apiToken?: string;
	/** Named API keys with permission scopes (readonly/invoice/admin). */
	apiKeys?: ApiKeyDefinition[];
	cors?: boolean | string;
	/** Optional rate limiting configuration. Disabled by default. */
	rateLimit?: RateLimitOptions;
	/** Path to TLS certificate file (PEM). Enables HTTPS when set with tlsKey. */
	tlsCert?: string;
	/** Path to TLS private key file (PEM). Required when tlsCert is set. */
	tlsKey?: string;
	/** Relay per-HTLC events (htlc:forwarded/fulfilled/failed) over SSE and
	 *  webhooks. Off by default: routing nodes generate one event per HTLC. */
	htlcEvents?: boolean;
	/** Serve GET /metrics without authentication (balances, channel and peer
	 *  counts). Off by default: metrics disclose finances to anyone who can
	 *  reach the port. */
	metricsPublic?: boolean;
	/** Escape hatch for deliberately insecure setups: allows a non-loopback
	 *  bind without authentication and wildcard CORS without authentication,
	 *  both refused at startup otherwise. */
	insecure?: boolean;
}

const MAX_BODY_BYTES = 1_048_576; // 1 MB
const MIN_EXPOSED_CREDENTIAL_LENGTH = 16;
// Open GET /events streams, per credential and in all, and the backlog a
// stream may hold before it is dropped.
const SSE_MAX_CLIENTS_PER_KEY = 16;
const SSE_MAX_CLIENTS = 64;
const SSE_MAX_BUFFERED_BYTES = 1_048_576;
// Long-poll waits each hold a socket, a timer and node listeners until they
// settle, so a credential may park only so many, for so long.
const WAIT_ROUTES = routeKeysWhere((route) => route.wait === true);
const WAIT_MAX_PER_KEY = 16;
const WAIT_MAX_TIMEOUT_MS = 10 * 60 * 1000;
// The most payments one GET /payments call returns, and what it returns
// without a limit: every call is a page, never the whole history.
export const PAYMENTS_PAGE_MAX = 1000;
// Sockets the HTTP server holds at once, SSE streams and waits included. Past
// it a new connection is closed on accept, so a flood of idle sockets cannot
// take the descriptors the node's peers and database need.
export const HTTP_MAX_CONNECTIONS = 256;
// A request's headers are a few hundred bytes and its body at most
// MAX_BODY_BYTES; these bound how long a client may take to send them. The
// response side is unbounded, which SSE and the long-poll waits rely on.
export const HTTP_HEADERS_TIMEOUT_MS = 30_000;
export const HTTP_REQUEST_TIMEOUT_MS = 120_000;
export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const IDEMPOTENCY_CLEANUP_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
// The CachedResponse entries that carry a paymentHash, and the keyed payments
// still in flight, kept across restarts (#1132, #1153): a retry that missed
// its marker would pay again under a fresh hash.
const PAYMENT_TIMEOUT_MARKERS_STORAGE_KEY = 'daemon:payment-timeout-markers:v1';

interface CachedResponse {
	response: unknown;
	bodyHash: string;
	expiresAt: number;
	/**
	 * Set instead of a response for a keyed POST /offer/pay or POST /keysend
	 * that timed out, or was still in flight when the daemon stopped: the
	 * payment the key started, whose outcome answers each retry (#1094,
	 * #1133, #1153).
	 */
	paymentHash?: string;
}

// Every request header a browser client may send. A preflight is answered
// from this list, so a header missing here (X-Idempotency-Key was, #769)
// makes the browser refuse to send the request at all; the two CORS sites
// below (the general handler and the SSE writeHead) must agree.
const CORS_ALLOW_HEADERS = 'Content-Type, Authorization, X-Idempotency-Key';

const IDEMPOTENT_ROUTES = routeKeysWhere((route) => route.idempotent === true);

function success<T>(result: T): ApiResponse<T> {
	return { ok: true, result };
}

function failure(
	code: BeignetErrorCodeValue,
	message: string
): ApiResponse<never> {
	return { ok: false, error: { code, message } };
}

/**
 * A splice request as one of the daemon's two envelopes. The engine answers a
 * refusal in band, and wrapping that in success() produced a third shape:
 * 200 ok:true around ok:false, the only daemon answer where a failure is
 * indistinguishable from a success to a client that reads the envelope and
 * stops there (issue #618). The refusal is thrown, not returned: the
 * idempotency cache keeps returned envelopes, and replaying a transient
 * SPLICE_BUSY for 24 hours would stop a keyed retry from ever running.
 */
function spliceOrRefuse(result: SpliceResult): ApiResponse<SpliceResult> {
	const refusal = spliceRefusalError(result);
	if (refusal) throw refusal;
	return success(result);
}

/** 403 message: which scopes the route accepts (admin always qualifies). */
function insufficientScopeMessage(
	auth: AuthSuccess,
	routeScopes: readonly ApiScope[]
): string {
	const accepted = [...routeScopes, 'admin'].join(', ');
	const who = auth.keyName === null ? 'API key' : `API key "${auth.keyName}"`;
	return `${who} lacks the required scope (accepted: ${accepted})`;
}

export async function parseBody(
	req: http.IncomingMessage,
	maxBytes: number = MAX_BODY_BYTES
): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let overLimit = false;
		req.on('data', (chunk: Buffer) => {
			if (overLimit) return;
			totalBytes += chunk.length;
			if (totalBytes > maxBytes) {
				// The rest is read and dropped rather than the socket destroyed,
				// which reset the connection before the 413 could be written.
				// Closing right after the answer does the same to a client
				// still sending: the reset discards the 413 it has not read.
				overLimit = true;
				chunks.length = 0;
				reject(
					new BeignetError(
						'BODY_TOO_LARGE',
						`Request body exceeds ${maxBytes} bytes`
					)
				);
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => {
			if (overLimit) return;
			if (chunks.length === 0) {
				resolve({});
				return;
			}
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString()));
			} catch {
				// A truncated payment body must be a parse error, not an empty
				// body that answers "bolt11 required" and collides every
				// malformed request onto one idempotency bodyHash.
				reject(
					new BeignetError('INVALID_JSON', 'Request body is not valid JSON')
				);
			}
		});
		req.on('error', () => {
			// The client went away mid-body; no one is left to read the answer.
			reject(
				new BeignetError(
					'BODY_TOO_LARGE',
					`Request body exceeds ${maxBytes} bytes`
				)
			);
		});
	});
}

// Routes exempt from authentication. GET /metrics is not one: it reports
// balances, so it is auth-gated unless metricsPublic opts out.
export const AUTH_EXEMPT_ROUTES = routeKeysWhere(
	(route) => route.scopes === 'exempt'
);

/**
 * Logged once at boot when no credential is configured (issue #1005). The
 * daemon keeps running: a loopback bind with no token is the documented
 * pre-1005 default, and every install created by `beignet init` since then
 * carries a token, so this line only reaches configs written by hand or by
 * an older release.
 */
export const AUTH_OFF_WARNING =
	'authentication is off: any local process can drive this daemon; run beignet init or set apiToken';

// ── Browser guards (issue #1005) ──
// A web page can reach a loopback daemon: fetch() in no-cors mode sends a
// POST with a text/plain body and no preflight, an <img> or <form> carries
// a cross-site request, and a DNS name that rebinds to 127.0.0.1 lets the
// page read the answers. With a credential configured none of that works
// (a browser cannot attach a bearer token cross-site), so the guards run
// only while authentication is off, where they are the only defence.

/**
 * True when the Content-Type names application/json, with or without media
 * type parameters ("application/json; charset=utf-8"), any case. A missing
 * header is not JSON: a Blob body from fetch() sends none.
 */
export function isJsonContentType(header: string | undefined): boolean {
	if (header === undefined) return false;
	const mediaType = header.split(';', 1)[0].trim().toLowerCase();
	return mediaType === 'application/json';
}

/** True for a bind address that means every interface (0.0.0.0, ::, [::]). */
export function isWildcardBindHost(host: string): boolean {
	const bare =
		host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
	return bare === '0.0.0.0' || /^[0:]+$/.test(bare);
}

/** True for a literal loopback bind: the localhost name, ::1 or 127.0.0.0/8. */
export function isLoopbackBindHost(host: string): boolean {
	const bare =
		host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
	return (
		bare === 'localhost' ||
		bare === '::1' ||
		(net.isIPv4(bare) && bare.startsWith('127.'))
	);
}

/**
 * The host name a Host header carries, lower-cased, without its port and
 * without IPv6 brackets; null when the value is not a host name with an
 * optional port at all ("a b", "[::1", "a:b:c").
 */
export function hostNameOfHeader(header: string): string | null {
	const value = header.trim();
	if (value.startsWith('[')) {
		const end = value.indexOf(']');
		if (end === -1) return null;
		const rest = value.slice(end + 1);
		if (rest !== '' && !/^:\d{1,5}$/.test(rest)) return null;
		const name = value.slice(1, end);
		return net.isIPv6(name) ? name.toLowerCase() : null;
	}
	const match = /^([A-Za-z0-9._-]+)(?::(\d{1,5}))?$/.exec(value);
	return match ? match[1].toLowerCase() : null;
}

/**
 * Whether a Host header may reach a daemon bound on `bindHost` while no
 * credential is configured. Loopback names always may (localhost, ::1,
 * 127.0.0.0/8), and so may the bound address itself when it is concrete.
 * A missing Host (HTTP/1.0) counts as allowed only for a loopback bind.
 * Any other name is a DNS name that resolved to this machine from a page
 * the operator never meant to serve.
 */
export function isAllowedHostHeader(
	header: string | undefined,
	bindHost: string
): boolean {
	if (header === undefined) return isLoopbackBindHost(bindHost);
	const name = hostNameOfHeader(header);
	if (name === null) return false;
	if (isLoopbackBindHost(name)) return true;
	if (isWildcardBindHost(bindHost)) return false;
	const bound =
		bindHost.startsWith('[') && bindHost.endsWith(']')
			? bindHost.slice(1, -1)
			: bindHost;
	return name === bound.toLowerCase();
}

/** Routes a restore-pending daemon still serves. */
const RESTORE_PENDING_ROUTES = routeKeysWhere(
	(route) => route.allowedDuringRestore === true
);

/**
 * Routes a daemon still serves after a Tier 2 capsule restore replaced its
 * database: the node underneath is gone until a restart builds one on the
 * restored state.
 */
const RESTART_REQUIRED_ROUTES = routeKeysWhere(
	(route) => route.allowedWhileRestartRequired === true
);

/** HTTP status for a failure envelope; unmapped codes are server faults. */
const STATUS_BY_ERROR_CODE: Partial<Record<BeignetErrorCodeValue, number>> = {
	INVALID_PARAMS: 400,
	INVALID_JSON: 400,
	INVALID_INVOICE: 400,
	INVALID_OFFER: 400,
	UNAUTHORIZED: 401,
	FORBIDDEN: 403,
	MNEMONIC_REQUIRES_AUTH: 403,
	NOT_FOUND: 404,
	IDEMPOTENCY_CONFLICT: 409,
	BODY_TOO_LARGE: 413,
	RATE_LIMITED: 429,
	// Browser guards (issue #1005): the request's own shape is refused, so
	// none of these is a node fault and none changes on a retry. 421 is
	// Misdirected Request, the status for a Host the server does not serve.
	UNSUPPORTED_MEDIA_TYPE: 415,
	CROSS_SITE_REQUEST_REFUSED: 403,
	HOST_NOT_ALLOWED: 421,
	// L402 refusals are decisions about the caller's request, not node faults.
	// They must not read as 5xx, which is the class agents retry on: retrying
	// a refused challenge just fetches a new invoice and refuses that too.
	L402_PRICE_ABOVE_CAP: 402,
	L402_AMOUNTLESS_INVOICE: 402,
	L402_HASH_COMMITMENT_MISMATCH: 402,
	L402_UNVERIFIABLE_MACAROON: 402,
	L402_UNUSABLE_MACAROON: 402,
	L402_CROSS_ORIGIN_CHALLENGE: 402,
	L402_INVALID_INVOICE: 400,
	L402_NO_PAYER: 400,
	// L402_PREIMAGE_MISMATCH stays a 500: our own payer returned a preimage
	// that does not open the invoice's hash.
	// The caller's response-size cap and the private-target guard are caller
	// decisions too, and a network failure reaching the TARGET is upstream
	// trouble, not a node fault: none of them may read as a retryable 500.
	RESPONSE_TOO_LARGE: 413,
	PRIVATE_NETWORK_REFUSED: 403,
	L402_FETCH_FAILED: 502,
	// Unknown channel / wrong state / nothing recorded to rebroadcast are all
	// problems with the caller's request, not node faults: never a 5xx.
	REBROADCAST_FAILED: 400,
	// Issue #2248, d: the channel's own state or the file refuses; nothing
	// was written, and the same request is refused until that changes.
	EARLIER_SIGNATURE_EXPORT_REFUSED: 409,
	EARLIER_SIGNATURE_IMPORT_REFUSED: 409,
	// A channel whose peer has shown it holds the revocation for the stored
	// commitment (issues #905 and #915): the node's state conflicts with
	// the request and no parameter changes the answer, so 409, not 400.
	FORCE_CLOSE_REVOKED: 409,
	// Recovery Protocol surface (docs/RECOVERY-PROTOCOL.md section 8).
	// 503s are genuinely retryable (a quorum that answers later changes the
	// answer); 409s are state conflicts the caller must react to; the rest
	// are caller or configuration problems, never node faults.
	NODE_RESTORE_PENDING: 503,
	RESTORE_IN_PROGRESS: 409,
	RESTORE_NOT_PENDING: 409,
	RESTORE_NO_QUORUM: 503,
	RESTORE_CAS_EXHAUSTED: 503,
	RESTORE_UNKNOWN_NAMESPACE: 404,
	RESTORE_CONFLICT: 409,
	RESTORE_HEAD_UNVERIFIABLE: 502,
	// The set retired this namespace (wire 5.11) and the restore could not
	// follow the rotation to a set that answers restore-required: a state
	// conflict the caller reacts to (restart to decide against the incoming
	// set), not a fault of this node.
	RESTORE_ROTATED: 409,
	// A node-hosted guardian that did not answer a resolve probe (issue
	// #699): the upstream, not this node, so 502 and retryable.
	GUARDIAN_UNREACHABLE: 502,
	// Guardian-set rotation (issue #701): a running or impossible rotation is
	// a state conflict; a set that will not answer or catch up is retryable.
	ROTATION_IN_PROGRESS: 409,
	ROTATION_UNAVAILABLE: 409,
	ROTATION_NO_QUORUM: 503,
	ROTATION_NOT_CATCHING_UP: 503,
	RESTORE_TARGET_UNSUPPORTED: 400,
	NODE_RESTART_REQUIRED: 503,
	CAPSULE_RESTORE_UNSUPPORTED: 409,
	CAPSULE_RESTORE_NO_CANDIDATES: 404,
	CAPSULE_RESTORE_TARGET_DIRTY: 409,
	CAPSULE_RESTORE_FAILED: 409,
	CAPSULE_RESTORE_GUARDIAN_BACKED: 409,
	CAPSULE_RESTORE_QUORUM_NAMESPACE: 409,
	CAPSULE_RESTORE_INSTALL_FAILED: 500,
	// Domain failures from BeignetErrorCode (issue #471). Every one of these
	// used to fall through to the 500 default, so a failed peer dial read as a
	// node fault, which is the class an agent retries. Same vocabulary as the
	// blocks above: 502/504 when the trouble is upstream of us (the peer, the
	// network), 409 when the node's own state conflicts with the request, 503
	// when waiting genuinely changes the answer.
	CONNECT_FAILED: 502,
	CONNECT_TIMEOUT: 504,
	// JIT receive (issue #671): a refusal is the LSP's or the wallet's own
	// policy, answered with the reason so the user can act on it; a silent
	// LSP is upstream trouble, retryable.
	JIT_REFUSED: 400,
	// Our own fence, not the LSP's policy: waiting genuinely changes it.
	NEW_CHANNELS_REFUSED: 503,
	// No ranked primary took a steered receive: down, slow or declining
	// peers, so a later walk can end differently.
	NO_PRIMARY_AVAILABLE: 503,
	SWAP_NOT_CANCELLABLE: 409,
	JIT_TIMEOUT: 504,
	PAYMENT_FAILED: 502,
	PAYMENT_TIMEOUT: 504,
	NO_ROUTE: 502,
	FEE_ESTIMATE_FAILED: 502,
	// An open that failed is not a dial that can be repeated: the caller has to
	// decide what to change, so it must not read as a retryable 5xx.
	OPEN_FAILED: 409,
	PEER_NOT_CONNECTED: 409,
	// sendToRoute's name for the same condition: the route's first hop is a
	// peer this node has no channel with.
	NO_CHANNEL_TO_HOP: 409,
	INSUFFICIENT_BALANCE: 409,
	CHANNEL_NOT_READY: 409,
	DUPLICATE_PAYMENT: 409,
	NOT_BOOSTABLE: 409,
	NOTHING_TO_CONSOLIDATE: 409,
	// What is free does not pay for it, and the coins kept for claims would.
	SPONSOR_COINS_RESERVED: 409,
	NODE_DESTROYED: 409,
	FUNDING_PROVIDER_REQUIRED: 409,
	// A splice the node would not start: the channel is in the wrong state, the
	// pair never negotiated splicing, or the amount does not fit what the
	// channel can spare. None is a node fault and none changes on a retry.
	SPLICE_REFUSED: 409,
	SPLICING_NOT_NEGOTIATED: 409,
	// A conversion cancel the engine refused (#2151 Step 6c1): the
	// conversion's state, or the host's answer. A conflict with the
	// channel's state, as a refused splice is.
	CONVERSION_CANCEL_REFUSED: 409,
	// A conversion bump the engine refused (#2151 Step 6d): the
	// conversion's state, the side's role, or the host's answer, as the
	// cancel's.
	CONVERSION_BUMP_REFUSED: 409,
	// A conversion start the engine refused (#2151 E1): a gate, the
	// channel's state, the host's terms or an end before they were sent,
	// as the cancel's.
	CONVERSION_START_REFUSED: 409,
	// Its transient sibling (issue #633): the splice was held off by a state
	// that ends on its own, so waiting genuinely changes the answer.
	SPLICE_BUSY: 503,
	// The same for a cooperative close (#2454).
	CLOSE_BUSY: 503,
	// A commitment feerate the channel would not take: its state, the opener
	// rule, an FFOR epoch's frozen feerate, the bounds or the reserve.
	UPDATE_FEE_FAILED: 409,
	CHANNEL_NOT_FOUND: 404,
	// A hold settle or cancel that left parts parked (issue #823): the hold is
	// live, not absent, and a reestablish or the settle already under way
	// changes the answer.
	HOLD_RESOLUTION_PENDING: 503,
	// FFOR (issue #729): a refused epoch, invoice, credit or provisioning is
	// the caller's request against the engine's rules, never a server fault.
	FFOR_REFUSED: 400,
	// Automatic receive refuses invalid input or a reservation whose state
	// needs review. Preserve these messages for the invoice form.
	AMOUNT_TOO_SMALL: 400,
	INVALID_REVIEW: 400,
	QUOTE_EXPIRED: 409,
	CLOSE_UNAVAILABLE: 409,
	SWEEP_INPUT_UNAVAILABLE: 409,
	SWEEP_QUOTE_EXPIRED: 409,
	SWEEP_NOT_PREPARED: 409,
	SWEEP_ALREADY_SUBMITTED: 409,
	SWEEP_PENDING: 409,
	SWEEP_INPUT_RESERVED: 409,
	REQUEST_ID_CONFLICT: 409,
	SWEEP_UNAVAILABLE: 409,
	SWEEP_NOT_PERSISTED: 503,
	// The journal is unreadable, disagrees with a restored database, or holds
	// its 1000 records, none of which it ever prunes: a retry meets the same
	// journal, so none of them may read as a retryable 503.
	SWEEP_JOURNAL_INVALID: 409,
	SWEEP_JOURNAL_CONFLICT: 409,
	SWEEP_JOURNAL_FULL: 409,
	FEE_CHANGED: 409,
	RECEIVE_UNAVAILABLE: 409,
	RECEIVE_PENDING: 409,
	RECEIVE_BUSY: 409,
	// A failed durable invoice write is a server fault, not a caller refusal.
	DURABILITY_FAILED: 500,
	INVOICE_EXPIRED: 410,
	SPENDING_LIMIT_EXCEEDED: 403,
	// Draining is an operator decision, not a wait: isPermanentFailure agrees,
	// so it must not answer a retryable 5xx.
	SERVICE_DRAINING: 409,
	FEE_ESTIMATE_NOT_READY: 503,
	// The caller's own fee ceiling, a recovery answer that needs a reachable
	// quorum, and a resource with nothing recorded yet: none is a node fault.
	FEE_EXCEEDS_MAX: 409,
	PAY_ALL_REVIEW_EXPIRED: 409,
	PAY_ALL_REMAINDER: 409,
	PAY_ALL_BUDGET_MISMATCH: 409,
	CLTV_EXCEEDS_MAX: 409,
	CHAIN_NOT_SYNCED: 503,
	RECOVERY_UNAVAILABLE: 503,
	NO_DATA: 404,
	// Direct funding (issue #613). The dashboard's decoder validates nothing
	// beyond a character-class check and surfaces error.message in a toast, so
	// these are user-facing copy as well as codes. Every one of them is raised
	// BEFORE the witness leaves the device: the send call cannot reject after
	// that, so no status here ever describes a coin that may be spent.
	MALFORMED: 400,
	UNSUPPORTED_VERSION: 400,
	EXPIRY_TOO_DISTANT: 400,
	INVALID_SIGNATURE: 400,
	WRONG_SIGNER: 400,
	WRONG_CHAIN: 400,
	AMOUNT_REQUIRED: 400,
	AMOUNT_MISMATCH: 400,
	EXPIRED: 410,
	TOO_MANY_REQUESTS: 429,
	// A refusal to fund, and a transport failure. The app falls back to a plain
	// address payment on either, so telling them apart is the caller's whole
	// reason for reading the code rather than the message.
	NO_SUITABLE_UTXO: 409,
	OFFER_DECLINED: 409,
	SIGN_REQUEST_REFUSED: 409,
	UNREACHABLE: 502,
	EXCHANGE_TIMEOUT: 504,
	// A storage write that did not land. Retryable on purpose: the request was
	// refused precisely so it could be, and the next attempt reaches a
	// different world.
	NOT_PERSISTED: 503,
	// Host extensions (docs/EXTENSIONS.md). An extension's refusal carries
	// its own status, and this is the one it gets when it names none.
	EXTENSION_ERROR: 400,
	EXTENSION_UNAVAILABLE: 503,
	// Asset channels (issue #2093). Refusals to start a node: they end a
	// boot, and reach HTTP only from a route that rebuilds the node. 409,
	// not 503: the same request meets the same refusal until the operator
	// changes which extensions the daemon is started with.
	ASSET_PROVIDER_REQUIRED: 409,
	ASSET_PROVIDER_CONFLICT: 409,
	ASSET_PROVIDER_FAILED: 409,
	ASSET_RESTORE_REFUSED: 409,
	PAYMENT_UNRESOLVED: 409,
	ASSET_GUARDIAN_START_REFUSED: 409,
	// The same of a wallet that can hold assets, and of its upgrade.
	NO_WALLET: 409,
	WALLET_IN_USE: 409,
	WALLET_ROW_UNREADABLE: 409,
	OLD_ASSET_CHANNEL: 409,
	FINAL_CHANNEL_OPEN: 409,
	WALLET_MOVED: 409,
	WALLET_OUTDATED: 409,
	SIGNER_MISSING: 409,
	RESTORE_PENDING: 409,
	RECOVERY_MODE_ON: 409,
	GUARDIANS_ON: 409
	// Left unmapped on purpose, so they keep the 500 default:
	// WALLET_CREATE_FAILED, ADDRESS_FAILED, REFRESH_FAILED and
	// DESCRIPTOR_EXPORT_FAILED are node faults, and SEND_FAILED, CLOSE_FAILED,
	// FORCE_CLOSE_FAILED, ZERO_CONF_FAILED and the PSBT_* trio are grab-bags
	// whose producers span caller state and genuine faults; each needs
	// splitting before it can carry one honest status (issue #474). The
	// caller-state half of the two close codes is split off at the source
	// rather than here: closeChannel/forceCloseChannel now refuse a malformed
	// id as INVALID_PARAMS and an unknown channel as CHANNEL_NOT_FOUND, so what
	// still reaches CLOSE_FAILED/FORCE_CLOSE_FAILED is a channel that exists
	// and would not close.
	// INSTANCE_ALREADY_RUNNING is a startup refusal and never reaches HTTP.
};

export function statusForErrorCode(code: string): number {
	return STATUS_BY_ERROR_CODE[code as BeignetErrorCodeValue] ?? 500;
}

/**
 * The status for a failure, which needs more than the code alone. A payment
 * that failed with the BOLT 4 PERM flag is permanent whatever its code says,
 * and PAYMENT_FAILED's own 502 would tell the caller to retry something the
 * payee refuses every time. isRetryableError reads the same flag, so the
 * status and the library predicate cannot drift apart.
 */
export function statusForFailure(code: string, failureCode?: number): number {
	const status = statusForErrorCode(code);
	if (status >= 500 && failureCode !== undefined && failureCode & 0x4000) {
		return 409;
	}
	return status;
}

/** Same key, different body: refuse without touching the handler. */
function endIdempotencyConflict(res: http.ServerResponse): void {
	res.statusCode = 409;
	res.end(
		JSON.stringify(
			failure(
				'IDEMPOTENCY_CONFLICT',
				'Idempotency key already used with a different request body'
			)
		)
	);
}

/** End the response, mapping a failure envelope to its HTTP status. */
function endWithResult(res: http.ServerResponse, result: unknown): void {
	const failureLike = result as {
		ok?: boolean;
		error?: { code?: string; failureCode?: number };
	};
	if (failureLike?.ok === false && failureLike.error?.code) {
		res.statusCode = statusForFailure(
			failureLike.error.code,
			failureLike.error.failureCode
		);
	}
	res.end(JSON.stringify(result));
}

/** Absent keeps the node's default; anything else waits at most the ceiling. */
function clampWaitTimeout(timeoutMs: number | undefined): number | undefined {
	return timeoutMs === undefined
		? undefined
		: Math.min(timeoutMs, WAIT_MAX_TIMEOUT_MS);
}

/**
 * Read an optional integer query parameter, throwing INVALID_PARAMS on a
 * non-integer value instead of letting NaN silently change query semantics
 * (a NaN bound in SQLite matches nothing, which reads as an empty ledger
 * rather than an invalid query).
 */
export function parseIntParam(
	query: URLSearchParams,
	name: string,
	opts: { min?: number; max?: number } = {}
): number | undefined {
	const raw = query.get(name);
	if (raw === null || raw === '') return undefined;
	const value = Number(raw);
	if (!Number.isFinite(value) || !Number.isInteger(value)) {
		throw new BeignetError('INVALID_PARAMS', `${name} must be an integer`);
	}
	if (opts.min !== undefined && value < opts.min) {
		throw new BeignetError('INVALID_PARAMS', `${name} must be >= ${opts.min}`);
	}
	if (opts.max !== undefined && value > opts.max) {
		throw new BeignetError('INVALID_PARAMS', `${name} must be <= ${opts.max}`);
	}
	return value;
}

/**
 * Node events relayed to SSE clients and webhooks. Per-HTLC events are opt-in
 * via htlcEvents because routing nodes generate one event per HTLC.
 */
export function getRelayedEvents(
	htlcEvents?: boolean
): Array<keyof BeignetNodeEvents> {
	const events: Array<keyof BeignetNodeEvents> = [
		'payment:received',
		'payment:sent',
		'payment:itself',
		'payment:failed',
		'invoice:settled',
		// Hold invoice lifecycle (issue #746). Always on: per-part acceptance
		// totals and terminal transitions let consumers follow held payments
		// without polling. The htlcEvents gate applies to routing volume.
		'hold:accepted',
		'hold:settled',
		'hold:cancelled',
		// On-chain money movements, sourced from the wallet rather than the
		// lightning node. Without these an on-chain receive is invisible until
		// a client polls /transactions for the difference. Appearance events
		// are per direction; the confirmation is a transition and covers both.
		'transaction:received',
		'transaction:sent',
		'transaction:confirmed',
		'channel:opening',
		'channel:ready',
		'channel:pending-close',
		'channel:force-closing',
		'channel:closed',
		// The true terminal event of a close: every on-chain output
		// irrevocably swept, state becomes CLOSED. channel:closed only says a
		// commitment spend was classified; consumers tracking close resolution
		// need this one.
		'channel:resolved',
		// The splice lifecycle (issue #760): the lock that adopts the new
		// funding, an abort, a confirmed double spend of an input the splice
		// carried, and the revert that returns the channel to the old funding.
		// A client that started a splice otherwise sees its pending state
		// vanish with nothing to say which way it went.
		'splice:complete',
		'splice:aborted',
		'splice:conflicted',
		'splice:reverted',
		// An adopted zero-conf splice that can never confirm holds its channel,
		// and the chain showing the splice lifts it (issue #2248).
		'splice:funding-conflicted',
		'splice:funding-conflict-cleared',
		// A channel send (issue #1922): a client that executed a quote watches
		// its composite through RELEASED, BROADCAST and LOCKED, or learns why it
		// aborted.
		'channel-send:stage',
		'peer:connect',
		'peer:disconnect',
		// A peer's BOLT 1 warning, kept off node:error because nothing failed.
		// Often the only clue to a protocol disagreement with that peer.
		'peer:warning',
		// A forward the outgoing channel turned away. Always on, unlike the
		// other HTLC events: it used to arrive as a node:error, and it is how a
		// dashboard tells a turned-away forward from a failed send of its own.
		'htlc:forward-refused',
		// Every channel failure reason (peer rejection, funding build/broadcast
		// failure, disconnect mid-open) is reported as node:error. Without it on
		// this list a failed open is invisible to clients: the pending channel
		// just disappears and nothing ever says why.
		'node:error',
		'node:ready',
		// Recovery Protocol (docs/RECOVERY-PROTOCOL.md section 8). Always on:
		// low volume by construction (durability watermark advances, fences,
		// restore progress), and the umbrel dashboard's degraded-state badge
		// rides them.
		'recovery:durable',
		'recovery:fenced',
		'recovery:backfill-lost',
		'recovery:reestablish-held',
		'recovery:capsule-retrieved',
		'recovery:guardian_unreachable',
		'recovery:restore-progress',
		'recovery:restored',
		// Guardian hosting (issue #699): a set this node started serving, a
		// quota refusal, a session that violated framing.
		'guardian:set-registered',
		'guardian:quota-refused',
		'guardian:session-violation',
		// Guardian-set rotation (issue #701): progress, the switch, and a boot
		// that followed a retired set to the live one.
		'recovery:rotation-progress',
		'recovery:rotated',
		'recovery:rotation-followed',
		// JIT receive, LSP side (issue #669): the progress of a funding this
		// node fronts for a wallet, from the intent it accepted to the parts it
		// forwarded. Low volume (one intent, one funding, one forward per
		// receive) and the only way a dashboard can follow it without polling.
		'jit:intent',
		'jit:intent-superseded',
		'jit:intercepted',
		'jit:funding',
		'jit:forwarded',
		'jit:failed',
		// Direct funding, receiver side: an offer accepted (paired or not),
		// declined, failed, or completed with the funding out.
		'direct-funding:offer:accepted',
		'direct-funding:offer:declined',
		'direct-funding:offer:failed',
		'direct-funding:offer:completed',
		// FFOR offline receive (issue #729): the epoch's committed state
		// changes, a delegated settlement or its refusal on the settlement
		// peer, a peer contradicting an ACTIVE epoch (enforce on-chain), and
		// the witness and issuer roles' events.
		'ffor:state',
		'ffor:slot-resolved',
		'ffor:settled',
		'ffor:delegated-failed',
		'ffor:enforce',
		'ffor:witness-provisioned',
		'ffor:witness-recorded',
		'ffor:witness-released',
		'ffor:witness-refused',
		'ffor:witness-closed',
		'ffor:witness-expired',
		// A fetched witness record that failed verification on the receiver:
		// the one signal that a witness misbehaved.
		'ffor:witness-audit',
		'ffor:issuer-provisioned',
		'ffor:issuer-issued',
		'ffor:issuer-retired',
		// Reverse swap provider (issue #737): one swap's progress from the
		// terms it accepted to its settlement, refund, or the exposure a
		// dashboard must not miss (the Lightning side was cancelled while
		// this node's coins sat in a contract).
		'swap:created',
		'swap:held',
		'swap:funding',
		'swap:funded',
		'swap:claimed',
		'swap:settled',
		'swap:refund-broadcast',
		'swap:refunded',
		'swap:hold-cancelled',
		'swap:exposed',
		'swap:failed',
		// Submarine swap provider (issue #743): the client's funding seen and
		// confirmed, this node's payment out, the preimage learned, the claim
		// broadcast and confirmed, or the payment failed.
		'swap:funding-seen',
		'swap:funding-lost',
		'swap:paying',
		'swap:payment-unresolved',
		'swap:preimage',
		'swap:claim-broadcast',
		'swap:claim-confirmed',
		'swap:payment-failed',
		'swap:cancelled'
	];
	if (htlcEvents === true) {
		events.push('htlc:forwarded', 'htlc:fulfilled', 'htlc:failed');
	}
	return events;
}

/**
 * One SSE frame. Both lines are contract: a consumer keys its handlers off the
 * `event:` name (the LFBW dashboard drops a frame that has none) and parses
 * `data:` as JSON.
 *
 * `?? {}` because node:ready is emitted with no payload at all, and
 * JSON.stringify(undefined) returns the value undefined, which interpolates as
 * the literal text `data: undefined`. That is not JSON, so a consumer parsing
 * the line gets an exception in place of the event. The webhook path never had
 * this: its payload is an object, and an undefined member is simply left out.
 */
export function formatSseFrame(eventName: string, data: unknown): string {
	return `event: ${eventName}\ndata: ${JSON.stringify(data ?? {})}\n\n`;
}

/**
 * The failure envelope for a refusal from an extension's route: the one
 * code EXTENSION_ERROR, with the extension's id and its own code beside it.
 * Details that do not serialize are left out instead of failing the answer.
 */
function extensionFailureJson(id: string, refusal: IExtensionRefusal): string {
	const envelope = (details?: unknown): string =>
		JSON.stringify({
			ok: false,
			error: {
				code: 'EXTENSION_ERROR',
				message: refusal.message,
				extension: {
					id,
					code: refusal.code,
					...(details !== undefined ? { details } : {})
				}
			}
		});
	try {
		return envelope(refusal.details);
	} catch {
		return envelope();
	}
}

/**
 * Whatever an extension's handler threw, carried to the route's catch apart
 * from what the daemon throws around it (a body it could not parse, an
 * extension that is not running). Only the extension's code can produce
 * one, so the catch classifies it by the extension's contract alone: a
 * refusal by shape is the caller's to read, and anything else is a fault,
 * a BeignetError included. The engine's own codes and messages are not the
 * extension's to answer with.
 */
class ExtensionHandlerThrow extends Error {
	readonly thrown: unknown;

	constructor(thrown: unknown) {
		super('An extension handler threw');
		this.name = 'ExtensionHandlerThrow';
		this.thrown = thrown;
	}
}

/** What a boot has taken so far, so a failed start can hand it all back. */
interface IStartedResources {
	node?: BeignetNode;
	release: Array<() => void>;
}

/** A running daemon: the HTTP server, the node, and the one way to stop both. */
export interface IStartedDaemon {
	server: http.Server;
	node: BeignetNode;
	/**
	 * Graceful teardown of everything the boot created: the payment queue's
	 * listeners, the node (falling back to destroy), the rate limiter, the
	 * idempotency sweep, open SSE connections and the HTTP server. Webhook
	 * registrations persist by contract and are NOT deleted. Repeat callers
	 * share the first call's in-flight promise; the POST /stop route and the
	 * CLI signal handler both use it.
	 */
	stop: (timeoutMs?: number) => Promise<void>;
	/**
	 * The diagnostic logger the daemon resolved (an injected one, else the
	 * console logger a logLevel configures), so the process that hosts the
	 * daemon can report through the same channel. Absent when neither is set.
	 */
	logger?: ILogger;
}

export async function startDaemon(
	opts: DaemonOptions
): Promise<IStartedDaemon> {
	// Anything taken after the node boots has to be handed back if the start
	// then fails. The error leaves the caller with no handle at all, so the
	// SQLite database, the single-instance lock, the Electrum poll, the backup
	// timer and the daemon's own sweep timers would outlive the failed start
	// with nothing able to reach them. `await` here rather than a bare return,
	// so a late rejection (server.listen answering EADDRINUSE) lands in this
	// catch too.
	const started: IStartedResources = { release: [] };
	try {
		return await bootDaemon(opts, started);
	} catch (e) {
		for (const release of started.release) {
			try {
				release();
			} catch {
				// Best effort: the start failure is the one worth reporting.
			}
		}
		if (started.node) {
			await started.node.destroy().catch(() => {
				// Best effort, as above.
			});
		}
		throw e;
	}
}

async function bootDaemon(
	opts: DaemonOptions,
	started: IStartedResources
): Promise<IStartedDaemon> {
	const port =
		opts.daemonPort !== undefined && opts.daemonPort !== null
			? opts.daemonPort
			: 2112;
	const host = opts.daemonHost || '127.0.0.1';
	if ((opts as BeignetNodeOptions).storage !== undefined) {
		throw new BeignetError(
			'INVALID_PARAMS',
			'The daemon runs on SQLite in dataDir and takes no storage'
		);
	}
	// Validates apiKeys (names/keys/scopes) up front; throws INVALID_PARAMS
	// on bad config before the node is created.
	const authenticator = new ApiKeyAuthenticator(opts.apiToken, opts.apiKeys);
	// Host extensions (docs/EXTENSIONS.md). The descriptions are static, so
	// the route table is built, and a clash with the node's own events
	// refused, before the node is created.
	const extensions: readonly IBeignetExtension[] = opts.extensions ?? [];
	validateExtensions(extensions);
	const extensionRoutes = new Map<
		string,
		{
			extension: IBeignetExtension;
			route: IExtensionRoute;
			scopes: readonly ApiScope[];
		}
	>();
	const nodeEventPrefixes = new Set(
		getRelayedEvents(true).map((name) => name.split(':')[0])
	);
	for (const extension of extensions) {
		// Its events are relayed as `<id>:<name>`, where a subscriber would
		// take them for the node's.
		if (nodeEventPrefixes.has(extension.id)) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`Extension id "${extension.id}" is the prefix of the node's own events`
			);
		}
		for (const route of extension.routes ?? []) {
			extensionRoutes.set(extensionRouteKey(extension.id, route), {
				extension,
				route,
				scopes: route.scopes ?? []
			});
		}
	}
	// Admin always qualifies; an extension route that lists no scope and a
	// route in neither table are admin only.
	const acceptedScopes = (key: string): readonly ApiScope[] =>
		extensionRoutes.get(key)?.scopes ?? getRouteScopes(key);
	const scopesAllow = (scopes: ReadonlySet<ApiScope>, key: string): boolean =>
		scopes.has('admin') ||
		acceptedScopes(key).some((scope) => scopes.has(scope));
	// Refuse plainly dangerous configurations before the node is created. A
	// wallet daemon reachable beyond loopback with no authentication hands
	// /send, /channel/forceclose and /mnemonic to the whole network segment;
	// wildcard CORS without authentication lets any page the operator visits
	// drive those same routes. `insecure: true` is the deliberate escape.
	// A literal loopback IP or the localhost name only: a HOSTNAME beginning
	// with "127." (e.g. 127.example.com) could resolve anywhere.
	const isLoopbackHost = isLoopbackBindHost(host);
	if (!isLoopbackHost && !authenticator.enabled && opts.insecure !== true) {
		throw new BeignetError(
			'INVALID_PARAMS',
			`Refusing to bind ${host} without authentication. Configure apiToken or apiKeys, or set insecure: true to accept the risk.`
		);
	}
	// Beyond loopback a guessable credential is the only lock, and the rate
	// limiter that would slow the guessing is off unless configured.
	const shortCredential = [
		opts.apiToken,
		...(opts.apiKeys ?? []).map((k) => k.key)
	].some(
		(secret) =>
			typeof secret === 'string' &&
			secret.length > 0 &&
			secret.length < MIN_EXPOSED_CREDENTIAL_LENGTH
	);
	if (!isLoopbackHost && shortCredential && opts.insecure !== true) {
		throw new BeignetError(
			'INVALID_PARAMS',
			`Refusing to bind ${host} with an apiToken or apiKeys secret shorter than ${MIN_EXPOSED_CREDENTIAL_LENGTH} characters. Use a longer random secret (openssl rand -hex 32), or set insecure: true to accept the risk.`
		);
	}
	if (opts.cors === true && !authenticator.enabled && opts.insecure !== true) {
		throw new BeignetError(
			'INVALID_PARAMS',
			'Refusing wildcard CORS without authentication. Configure apiToken or apiKeys, set an explicit cors origin, or set insecure: true to accept the risk.'
		);
	}
	// Config-only checks belong here, ahead of BeignetNode.create: a typo is
	// not worth booting a node for, and one that throws further down leaves the
	// caller no handle to destroy.
	try {
		validateIrohConfig(opts);
		validateElectrumTlsConfig(opts);
		validatePorchConfig(opts);
	} catch (err) {
		throw new BeignetError('INVALID_PARAMS', (err as Error).message);
	}
	if (opts.tlsCert && !opts.tlsKey) {
		throw new BeignetError(
			'INVALID_PARAMS',
			'tlsKey is required when tlsCert is provided'
		);
	}
	if (opts.tlsKey && !opts.tlsCert) {
		throw new BeignetError(
			'INVALID_PARAMS',
			'tlsCert is required when tlsKey is provided'
		);
	}
	// A typo here would silently fall back to socket-address keying, so a
	// non-IP entry is a config error, not something to skip over.
	for (const proxy of opts.rateLimit?.trustedProxies ?? []) {
		if (net.isIP(proxy.trim()) === 0) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`rateLimit.trustedProxies entry is not an IP address: ${proxy}`
			);
		}
	}
	// A zero, negative or non-numeric value would answer every request 429,
	// /health included.
	for (const field of ['maxRequests', 'windowMs', 'maxClients'] as const) {
		const value = opts.rateLimit?.[field];
		if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`rateLimit.${field} must be a positive integer, got ${String(value)}`
			);
		}
	}
	// Recovery Protocol configuration (docs/RECOVERY-PROTOCOL.md section 8).
	// The MODE follows the ignore-typos rule (unknown values fall back to
	// off, the safe direction), but everything that changes the quorum
	// arithmetic is validated hard: a silently dropped guardian or profile
	// would leave the operator believing in protection that is not there.
	const recoveryMode = parseRecoveryMode(opts.recoveryMode);
	if (
		opts.recoveryProfile !== undefined &&
		opts.recoveryProfile !== 'crash-v1'
	) {
		throw new BeignetError(
			'INVALID_PARAMS',
			`Unknown recovery profile "${opts.recoveryProfile}"; crash-v1 is ` +
				'the only accepted value (and the default)'
		);
	}
	if (
		opts.recoveryLeaseCheckIntervalMs !== undefined &&
		(!Number.isInteger(opts.recoveryLeaseCheckIntervalMs) ||
			opts.recoveryLeaseCheckIntervalMs < 0 ||
			opts.recoveryLeaseCheckIntervalMs > 2_147_483_647)
	) {
		// Node's timers turn NaN and anything past 2^31-1 ms into a 1 ms
		// delay, which would poll the guardian set continuously.
		throw new BeignetError(
			'INVALID_PARAMS',
			`Invalid recovery lease check interval "${String(
				opts.recoveryLeaseCheckIntervalMs
			)}"; BEIGNET_RECOVERY_LEASE_CHECK_MS must be an integer between 0 ` +
				'and 2147483647 (0 disables the check)'
		);
	}
	if (
		opts.recoveryReestablishHoldMs !== undefined &&
		(!Number.isInteger(opts.recoveryReestablishHoldMs) ||
			opts.recoveryReestablishHoldMs < 0 ||
			opts.recoveryReestablishHoldMs > 2_147_483_647)
	) {
		// Same trap as the lease check: past 2^31-1 ms a timer fires after 1 ms,
		// so an over-large hold would silently behave like no hold at all.
		throw new BeignetError(
			'INVALID_PARAMS',
			`Invalid recovery reestablish hold "${String(
				opts.recoveryReestablishHoldMs
			)}"; BEIGNET_RECOVERY_REESTABLISH_HOLD_MS must be an integer ` +
				'between 0 and 2147483647 (0 answers immediately)'
		);
	}
	// Automatic capsule application (issue #690). The flag is an unfenced
	// adoption of another device's channel state, so it is refused outside
	// the one mode it applies to rather than ignored: an operator who set it
	// under a guardian mode believed in an automation that does not exist
	// there (the guardian path fences, and restores through its own route).
	if (
		opts.recoveryAutoApply !== undefined &&
		typeof opts.recoveryAutoApply !== 'boolean'
	) {
		throw new BeignetError(
			'INVALID_PARAMS',
			'recoveryAutoApply must be a boolean (BEIGNET_RECOVERY_AUTO_APPLY ' +
				'is exact true or false)'
		);
	}
	if (opts.recoveryAutoApply === true && recoveryMode !== 'peer-storage') {
		throw new BeignetError(
			'INVALID_PARAMS',
			`Recovery auto-apply is configured but the recovery mode is ` +
				`"${opts.recoveryMode ?? 'off'}" (resolved: ${recoveryMode}); ` +
				'BEIGNET_RECOVERY_AUTO_APPLY applies to peer-storage mode only'
		);
	}
	for (const [name, value, env] of [
		[
			'recoveryAutoApplySettleMs',
			opts.recoveryAutoApplySettleMs,
			'BEIGNET_RECOVERY_AUTO_APPLY_SETTLE_MS'
		],
		[
			'recoveryAutoApplyMaxWaitMs',
			opts.recoveryAutoApplyMaxWaitMs,
			'BEIGNET_RECOVERY_AUTO_APPLY_MAX_WAIT_MS'
		]
	] as const) {
		if (
			value !== undefined &&
			(!Number.isInteger(value) || value < 0 || value > 2_147_483_647)
		) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`Invalid ${name} "${String(value)}"; ${env} must be an integer ` +
					'between 0 and 2147483647'
			);
		}
	}
	{
		const settle = opts.recoveryAutoApplySettleMs ?? 15_000;
		const ceiling = opts.recoveryAutoApplyMaxWaitMs ?? 120_000;
		const hold = opts.recoveryReestablishHoldMs ?? 600_000;
		if (ceiling < settle) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`Recovery auto-apply ceiling ${ceiling} ms is below its settle ` +
					`floor ${settle} ms; BEIGNET_RECOVERY_AUTO_APPLY_MAX_WAIT_MS ` +
					'must be at least BEIGNET_RECOVERY_AUTO_APPLY_SETTLE_MS'
			);
		}
		// The whole point of applying automatically is to beat the unknown
		// channel reestablish hold; a ceiling past it would let the peer
		// force-close the channel the capsule was about to resume.
		if (opts.recoveryAutoApply === true && hold > 0 && ceiling >= hold) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`Recovery auto-apply ceiling ${ceiling} ms does not fit inside ` +
					`the reestablish hold ${hold} ms; lower ` +
					'BEIGNET_RECOVERY_AUTO_APPLY_MAX_WAIT_MS or raise ' +
					'BEIGNET_RECOVERY_REESTABLISH_HOLD_MS'
			);
		}
	}
	const guardianEntries = opts.recoveryGuardians ?? [];
	if (recoveryMode === 'async-remote' || recoveryMode === 'quorum') {
		if (guardianEntries.length !== 3) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`Recovery mode ${recoveryMode} needs exactly 3 guardians ` +
					`(crash-v1 is 2-of-3); got ${guardianEntries.length}`
			);
		}
		for (const entry of guardianEntries) {
			try {
				parseGuardianEntry(entry);
			} catch (e) {
				throw new BeignetError(
					'INVALID_PARAMS',
					e instanceof Error ? e.message : String(e)
				);
			}
		}
	} else if (guardianEntries.length > 0) {
		throw new BeignetError(
			'INVALID_PARAMS',
			`Recovery guardians are configured but the recovery mode is ` +
				`"${opts.recoveryMode ?? 'off'}" (resolved: ${recoveryMode}); ` +
				'guardians need async-remote or quorum'
		);
	}
	// Guardian hosting (issue #699): a guardian nobody can dial is a
	// misconfiguration, so serving needs an inbound listener; the limits are
	// positive integers and the ciphertext cap stays under the protocol's.
	if (
		opts.guardianServe !== undefined &&
		typeof opts.guardianServe !== 'boolean'
	) {
		throw new BeignetError(
			'INVALID_PARAMS',
			'guardianServe must be a boolean (BEIGNET_GUARDIAN_SERVE is exactly true or false)'
		);
	}
	// Tor hybrid mode (issue #963): an exact boolean; the "needs torProxy"
	// pairing is refused by BeignetNode itself so library callers get it too.
	if (
		opts.torProxyOnionOnly !== undefined &&
		typeof opts.torProxyOnionOnly !== 'boolean'
	) {
		throw new BeignetError(
			'INVALID_PARAMS',
			'torProxyOnionOnly must be a boolean (BEIGNET_TOR_PROXY_ONION_ONLY is exactly true or false)'
		);
	}
	// FFOR roles (issue #729): exact booleans, and the issuer needs the
	// witness it is co-hosted with (spec section 9.7.1).
	for (const [name, v] of [
		['fforSettle.enabled', opts.fforSettle?.enabled],
		['fforWitness.enabled', opts.fforWitness?.enabled],
		['fforIssuer', opts.fforIssuer]
	] as const) {
		if (v !== undefined && typeof v !== 'boolean') {
			throw new BeignetError(
				'INVALID_PARAMS',
				`${name} must be a boolean (the BEIGNET_FFOR_* switches are exactly true or false)`
			);
		}
	}
	if (opts.fforIssuer === true && opts.fforWitness?.enabled !== true) {
		throw new BeignetError(
			'INVALID_PARAMS',
			'fforIssuer needs fforWitness: the issuer is co-hosted with the first receipt witness (BEIGNET_FFOR_WITNESS=true)'
		);
	}
	if (opts.guardianServe === true && !opts.listenPort) {
		throw new BeignetError(
			'INVALID_PARAMS',
			'guardianServe needs listenPort: a guardian is reached at this ' +
				"node's Lightning address (BEIGNET_LISTEN_PORT)"
		);
	}
	if (
		opts.guardianToken !== undefined &&
		typeof opts.guardianToken !== 'string'
	) {
		throw new BeignetError('INVALID_PARAMS', 'guardianToken must be a string');
	}
	// A hosted guardian below the record floor would be refused by every
	// node that configures it (issue #1954), so it is a configuration error.
	for (const [name, value, min, max] of [
		[
			'guardianMaxBytesPerSet',
			opts.guardianMaxBytesPerSet,
			1,
			Number.MAX_SAFE_INTEGER
		],
		['guardianMaxSets', opts.guardianMaxSets, 1, 65535],
		[
			'guardianMaxCiphertextBytes',
			opts.guardianMaxCiphertextBytes,
			GUARDIAN_RECORD_LIMIT_FLOOR_BYTES,
			16 * 1024 * 1024
		]
	] as Array<[string, number | undefined, number, number]>) {
		if (value === undefined) continue;
		if (!Number.isInteger(value) || value < min || value > max) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`${name} must be an integer between ${min} and ${max}`
			);
		}
	}
	// Zero is meaningful: only peers holding a channel get in.
	if (
		opts.maxInboundPeers !== undefined &&
		(!Number.isInteger(opts.maxInboundPeers) || opts.maxInboundPeers < 0)
	) {
		throw new BeignetError(
			'INVALID_PARAMS',
			'maxInboundPeers must be a non-negative integer (BEIGNET_MAX_INBOUND_PEERS)'
		);
	}
	// Routing fee defaults ride in channel_update as u32/u32/u16 (BOLT 7),
	// so a value the wire cannot hold refuses startup here, naming the env
	// var, before it can wrap into an advertised policy the operator never
	// wrote (issue #532 workstream 1B). integerEnv turns a partially numeric
	// env value into NaN, which these same checks refuse.
	if (
		opts.routingFeeBaseMsat !== undefined &&
		(!Number.isInteger(opts.routingFeeBaseMsat) ||
			opts.routingFeeBaseMsat < 0 ||
			opts.routingFeeBaseMsat > 0xffffffff)
	) {
		throw new BeignetError(
			'INVALID_PARAMS',
			`Invalid routing base fee "${String(opts.routingFeeBaseMsat)}"; ` +
				'BEIGNET_FEE_BASE_MSAT must be an integer between 0 and 4294967295'
		);
	}
	if (
		opts.routingFeePpm !== undefined &&
		(!Number.isInteger(opts.routingFeePpm) ||
			opts.routingFeePpm < 0 ||
			opts.routingFeePpm > 0xffffffff)
	) {
		throw new BeignetError(
			'INVALID_PARAMS',
			`Invalid routing proportional fee "${String(opts.routingFeePpm)}"; ` +
				'BEIGNET_FEE_PPM must be an integer between 0 and 4294967295'
		);
	}
	if (
		opts.routingCltvDelta !== undefined &&
		(!Number.isInteger(opts.routingCltvDelta) ||
			opts.routingCltvDelta < 1 ||
			opts.routingCltvDelta > 0xffff)
	) {
		// Floor 1, not 0: a zero delta leaves no window to claim a forwarded
		// HTLC on-chain after learning the preimage. BOLT 2/7 recommend 18.
		throw new BeignetError(
			'INVALID_PARAMS',
			`Invalid routing CLTV delta "${String(opts.routingCltvDelta)}"; ` +
				'BEIGNET_CLTV_DELTA must be an integer between 1 and 65535 ' +
				'(>= 18 recommended)'
		);
	}
	if (opts.leaseRates !== undefined) {
		// The rates end up inside the SIGNED will_fund record, whose tu32
		// encoder silently wraps an out-of-range channelFeeMaxBaseMsat, so a
		// malformed policy refuses startup rather than selling at numbers the
		// operator never wrote. leaseRatesEnv surfaces unparseable JSON as
		// NaN fields that fail this same check.
		const refusal = leaseRatesRefusal(opts.leaseRates);
		if (refusal !== null) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`Invalid lease rates; BEIGNET_LEASE_RATES ${refusal}`
			);
		}
	}
	if (opts.jitReceive !== undefined) {
		// One of these prices what this node charges to front a channel with
		// its own coins, the others cap what it will pay an LSP to do the same.
		// integerEnv surfaces a partly numeric env value as NaN, which this
		// check turns into a startup refusal naming the variable rather than a
		// fee policy nobody wrote.
		const refusal = jitReceiveRefusal(opts.jitReceive);
		if (refusal !== null) {
			throw new BeignetError(
				'INVALID_PARAMS',
				`Invalid JIT receive config; BEIGNET_JIT_* ${refusal}`
			);
		}
	}
	if (
		opts.dfMinAmountSat !== undefined &&
		(!Number.isInteger(opts.dfMinAmountSat) || opts.dfMinAmountSat < 0)
	) {
		// integerEnv surfaces a partly numeric value ('10m', '0.5') as NaN, and
		// this turns that into a startup refusal naming the variable rather than a
		// direct-funding minimum nobody wrote.
		throw new BeignetError(
			'INVALID_PARAMS',
			`Invalid direct funding minimum "${String(opts.dfMinAmountSat)}"; ` +
				'BEIGNET_DF_MIN_AMOUNT must be a whole number of satoshis, zero or greater'
		);
	}
	// Diagnostic logger: an injected opts.logger wins; otherwise a configured
	// logLevel creates a console logger on stderr (stdout stays reserved for
	// command output). With neither, the daemon stays silent as before.
	let logger: ILogger | undefined = opts.logger;
	if (!logger && opts.logLevel && opts.logLevel !== 'silent') {
		const stderrConsole = new Console({
			stdout: process.stderr,
			stderr: process.stderr
		});
		logger = createConsoleLogger(opts.logLevel, stderrConsole);
	}
	const node = await BeignetNode.create(logger ? { ...opts, logger } : opts);
	started.node = node;
	// Every store below reads node.getStorage() on each call rather than
	// keeping the handle: an in-process capsule resume closes the database
	// the node booted on and installs the restored one, and a write to the
	// closed handle throws (issue #978).
	// Durable auth-key state: persisted rotate/revoke overrides live in the
	// encrypted wallet_data table and are re-applied over the config-declared
	// keys on every start (so a restart no longer resurrects a revoked or
	// rotated-away secret). Attached before the server accepts requests.
	authenticator.attachOverrideStore({
		load: (): Record<string, StoredKeyOverride> | null => {
			try {
				const raw = node
					.getStorage()
					.loadWalletData(AUTH_KEY_OVERRIDES_STORAGE_KEY);
				if (raw === null) return null;
				const parsed = JSON.parse(raw);
				return typeof parsed === 'object' &&
					parsed !== null &&
					!Array.isArray(parsed)
					? (parsed as Record<string, StoredKeyOverride>)
					: null;
			} catch {
				return null;
			}
		},
		save: (overrides): void => {
			node
				.getStorage()
				.saveWalletData(
					AUTH_KEY_OVERRIDES_STORAGE_KEY,
					JSON.stringify(overrides)
				);
		}
	});
	const webhookStorage: IWebhookStorage = {
		saveWebhook: (id, url, events, secretHash, createdAt) =>
			node.getStorage().saveWebhook(id, url, events, secretHash, createdAt),
		deleteWebhook: (id) => node.getStorage().deleteWebhook(id),
		deleteAllWebhooks: () => node.getStorage().deleteAllWebhooks(),
		loadAllWebhooks: () => node.getStorage().loadAllWebhooks(),
		// With storage encryption off the secrets stay in memory, as the
		// writer lease keeps its key out of an unencrypted file.
		saveWebhookSecrets: (secrets) => {
			const storage = node.getStorage();
			if (!storage.secretsEncryptedAtRest()) return;
			storage.saveWalletData(
				WEBHOOK_SECRETS_STORAGE_KEY,
				JSON.stringify(secrets)
			);
		},
		loadWebhookSecrets: () => {
			const raw = node.getStorage().loadWalletData(WEBHOOK_SECRETS_STORAGE_KEY);
			return raw === null ? null : (JSON.parse(raw) as Record<string, string>);
		}
	};
	const webhookManager = new WebhookManager(webhookStorage);
	// The node's queue, the one this process runs over the payment_queue
	// table (issue #978): the routes under /queue and the node's own
	// enqueuePayment/listQueue/cancelQueuedPayment serve the same instance.
	// Building it here wires its start (once the node can pay, issue #967)
	// and its poke on every channel:usable; a boot that fails from here on
	// destroys the node, which stops the queue.
	const paymentQueue = node.getPaymentQueue();
	const rateLimiter = opts.rateLimit
		? new HttpRateLimiter(opts.rateLimit)
		: null;
	if (rateLimiter) started.release.push(() => rateLimiter.destroy());

	// Idempotency cache
	const idempotencyCache = new Map<string, CachedResponse>();
	// A marker lost here lets a retry pay twice, so a row that cannot be read
	// fails the boot rather than starting without it.
	const storedMarkers = node
		.getStorage()
		.loadWalletData(PAYMENT_TIMEOUT_MARKERS_STORAGE_KEY);
	if (storedMarkers !== null) {
		const markers = JSON.parse(storedMarkers) as Record<
			string,
			Omit<CachedResponse, 'response'>
		>;
		for (const [key, m] of Object.entries(markers)) {
			if (
				!/^[0-9a-f]{64}$/.test(m?.bodyHash) ||
				!Number.isFinite(m.expiresAt) ||
				!/^[0-9a-f]{64}$/.test(m.paymentHash ?? '')
			) {
				throw new Error(`Unreadable payment timeout marker for ${key}`);
			}
			idempotencyCache.set(key, {
				response: undefined,
				bodyHash: m.bodyHash,
				expiresAt: m.expiresAt,
				paymentHash: m.paymentHash
			});
		}
	}
	// A keyed /offer/pay or /keysend still in flight, stored with the timeout
	// markers from before its HTLC goes out until its handler settles (#1153):
	// a stop or crash before the route's timeout never reaches the catch that
	// writes the timeout marker. A restart loads it as one.
	const inFlightPaymentMarkers = new Map<
		string,
		Omit<CachedResponse, 'response'>
	>();
	/** False when the write failed, which it reports. */
	const saveTimeoutMarkers = (): boolean => {
		const markers: Record<
			string,
			Omit<CachedResponse, 'response'>
		> = Object.fromEntries(inFlightPaymentMarkers);
		for (const [
			key,
			{ bodyHash, expiresAt, paymentHash }
		] of idempotencyCache) {
			if (paymentHash !== undefined) {
				markers[key] = { bodyHash, expiresAt, paymentHash };
			}
		}
		try {
			node
				.getStorage()
				.saveWalletData(
					PAYMENT_TIMEOUT_MARKERS_STORAGE_KEY,
					JSON.stringify(markers)
				);
			return true;
		} catch (err) {
			// The marker in memory still answers retries until a restart.
			reportFault('Could not persist the payment timeout markers', err);
			return false;
		}
	};
	// #768: a key only reaches the cache once its handler has RETURNED, so two
	// requests carrying the same key that overlap both miss the cache and both
	// run the handler (two broadcasts on /send). This map reserves the key
	// BEFORE the handler is awaited: a same-body overlap waits on the first
	// handler's promise and answers with its result, a different-body overlap
	// gets the 409 without running anything. The entry is dropped when the
	// handler settles, after which the cache takes over as before (a returned
	// envelope is cached, a throw caches nothing but an /offer/pay or /keysend
	// timeout's payment hash).
	const idempotencyInFlight = new Map<
		string,
		{ bodyHash: string; promise: Promise<unknown> }
	>();
	/**
	 * The answer to a keyed /offer/pay or /keysend retry whose first attempt
	 * timed out (#1094): the completed payment once it settled, a 409 carrying
	 * its hash while it can still settle, and null once it cannot, when the
	 * key may pay again. 409 rather than the first 504, which would invite
	 * another retry.
	 */
	const timedOutPaymentReplay = (
		paymentHash: string
	): ApiResponse<PaymentInfo> | null => {
		const outcome = node.paymentOutcome(paymentHash);
		if (outcome === 'gone') return null;
		const paid = outcome === 'settled' ? node.getPayment(paymentHash) : null;
		if (paid?.status === 'COMPLETED') return success(paid);
		const err = new BeignetError(
			'DUPLICATE_PAYMENT',
			'The payment this idempotency key started is still in flight; ' +
				`nothing was paid again. GET /payment?paymentHash=${paymentHash} ` +
				'reports its outcome.'
		);
		err.paymentHash = paymentHash;
		return { ok: false, error: err.toJSON() };
	};
	const idempotencyCleanupTimer = setInterval(() => {
		const now = Date.now();
		let markerChanged = false;
		for (const [key, entry] of idempotencyCache) {
			if (now < entry.expiresAt) continue;
			// An HTLC can stay out for up to 2016 blocks, well past the TTL,
			// and dropping the marker then would let the key pay again.
			if (
				entry.paymentHash !== undefined &&
				node.paymentOutcome(entry.paymentHash) === 'live'
			) {
				entry.expiresAt = now + IDEMPOTENCY_TTL_MS;
				markerChanged = true;
				continue;
			}
			if (entry.paymentHash !== undefined) markerChanged = true;
			idempotencyCache.delete(key);
		}
		if (markerChanged) saveTimeoutMarkers();
	}, IDEMPOTENCY_CLEANUP_INTERVAL_MS);
	if (idempotencyCleanupTimer.unref) idempotencyCleanupTimer.unref();
	started.release.push(() => clearInterval(idempotencyCleanupTimer));

	type RouteHandler = (
		body: Record<string, unknown>,
		query: URLSearchParams,
		/** Set on a keyed request: called with the payment hash before the
		 *  HTLC goes out. */
		onPaymentHash?: (paymentHash: string) => void
	) => unknown;

	const handlers: Omit<
		Record<HandledRouteKey, RouteHandler>,
		'POST /channel/update-fee'
	> = {
		'GET /info': () => success(node.getInfo()),
		'GET /mnemonic': () => {
			if (!authenticator.enabled) {
				return failure(
					'MNEMONIC_REQUIRES_AUTH',
					'Configure apiToken or apiKeys to enable mnemonic access'
				);
			}
			return success({ mnemonic: node.getMnemonic() });
		},
		'GET /balance': () => success(node.getBalance()),
		'GET /peers': () => success(node.listPeers()),
		'GET /channels': () => success(node.listChannels()),
		'GET /payments': (_body, query) => {
			const filter: Record<string, unknown> = {};
			if (query.get('status')) filter.status = query.get('status');
			if (query.get('direction')) filter.direction = query.get('direction');
			const since = parseIntParam(query, 'since', { min: 0 });
			if (since !== undefined) filter.since = since;
			filter.limit =
				parseIntParam(query, 'limit', { min: 0, max: PAYMENTS_PAGE_MAX }) ||
				PAYMENTS_PAGE_MAX;
			const offset = parseIntParam(query, 'offset', { min: 0 });
			if (offset !== undefined) filter.offset = offset;
			if (query.get('metadataKey'))
				filter.metadataKey = query.get('metadataKey');
			if (query.get('metadataValue'))
				filter.metadataValue = query.get('metadataValue');
			return success(
				node.listPayments(
					// eslint-disable-next-line @typescript-eslint/no-explicit-any -- query params are unvalidated strings; listPayments tolerates unknown values
					filter as any
				)
			);
		},
		'GET /forwards': (_body, query) => {
			const filter: Record<string, unknown> = {};
			const since = parseIntParam(query, 'since', { min: 0 });
			if (since !== undefined) filter.since = since;
			const until = parseIntParam(query, 'until', { min: 0 });
			if (until !== undefined) filter.until = until;
			const limit = parseIntParam(query, 'limit', { min: 0 });
			if (limit !== undefined) filter.limit = limit;
			const offset = parseIntParam(query, 'offset', { min: 0 });
			if (offset !== undefined) filter.offset = offset;
			if (query.get('channelId')) filter.channelId = query.get('channelId');
			return success(
				node.listForwards(
					// eslint-disable-next-line @typescript-eslint/no-explicit-any -- query params are unvalidated strings; listForwards tolerates unknown values
					Object.keys(filter).length > 0 ? (filter as any) : undefined
				)
			);
		},
		'GET /forwards/summary': (_body, query) => {
			const since = parseIntParam(query, 'since', { min: 0 });
			return success(node.getForwardingSummary(since));
		},
		'GET /invoices': () => success(node.listInvoices()),
		'GET /invoice': (_body, query) => {
			const paymentHash = query.get('paymentHash');
			if (!paymentHash)
				return failure('INVALID_PARAMS', 'paymentHash required');
			const inv = node.getInvoice(paymentHash);
			if (!inv) return failure('NOT_FOUND', 'Invoice not found');
			return success(inv);
		},
		'GET /health': () => success(node.getHealth()),
		'GET /ready': () => success({ ready: node.isReady() }),
		'GET /readiness': () => success(node.getMainnetReadiness()),
		'GET /stats': (_body, query) => {
			const windowMs = parseIntParam(query, 'window', { min: 0 });
			return success(node.getStats(windowMs));
		},
		'GET /spend-limit': () => success(node.getDailySpendInfo()),
		'GET /liquidity': () => success(node.getLiquiditySnapshot()),
		'GET /watchtowers': () => success({ towers: node.listWatchtowers() }),
		'GET /extensions': () =>
			success({ api: EXTENSION_API, extensions: node.describeExtensions() }),
		'POST /watchtower/add': (body) => {
			const { uri } = body as { uri?: string };
			if (!uri) return failure('INVALID_PARAMS', 'uri required');
			try {
				node.addWatchtower(uri);
			} catch (err) {
				return failure(
					'INVALID_PARAMS',
					err instanceof Error ? err.message : String(err)
				);
			}
			return success({ added: uri });
		},
		'DELETE /watchtower/remove': (body) => {
			const { uri } = body as { uri?: string };
			if (!uri) return failure('INVALID_PARAMS', 'uri required');
			node.removeWatchtower(uri);
			return success({ removed: uri });
		},
		'GET /advisor/recommendations': () =>
			success(node.getAdvisorRecommendations()),
		'POST /advisor/execute-rebalances': async (body) => {
			const { budgetSatsPerDay } = body as { budgetSatsPerDay?: number };
			return success(await node.executeRebalances(budgetSatsPerDay));
		},
		'POST /rebalance': async (body) => {
			const { fromChannelId, toChannelId, amountSats, maxFeeSats } = body as {
				fromChannelId: string;
				toChannelId: string;
				amountSats: number;
				maxFeeSats: number;
			};
			// maxFeeSats is mandatory: fee-spending endpoints never guess a cap.
			if (
				!fromChannelId ||
				!toChannelId ||
				amountSats === undefined ||
				maxFeeSats === undefined
			) {
				return failure(
					'INVALID_PARAMS',
					'fromChannelId, toChannelId, amountSats, and maxFeeSats required'
				);
			}
			return success(
				await node.rebalanceChannel(
					fromChannelId,
					toChannelId,
					amountSats,
					maxFeeSats
				)
			);
		},
		'GET /fees': () => {
			const snapshot = node.getFeeSnapshot();
			if (!snapshot) return failure('NO_DATA', 'No fee samples recorded yet');
			return success(snapshot);
		},
		'GET /fees/estimates': async () => success(await node.getFeeEstimates()),
		'GET /transactions': (_body, query) => {
			const limitParam = query.get('limit');
			let txs = node.listOnchainTransactions();
			if (limitParam !== null) {
				const limit = Number(limitParam);
				if (!Number.isInteger(limit) || limit < 0)
					return failure(
						'INVALID_PARAMS',
						'limit must be a non-negative integer'
					);
				txs = txs.slice(0, limit);
			}
			return success(txs);
		},
		'GET /utxos': () => success(node.listUtxos()),
		'POST /utxo/freeze': async (body) => {
			const { txid, index } = body as { txid?: string; index?: number };
			if (!txid || index === undefined)
				return failure('INVALID_PARAMS', 'txid and index required');
			return success(await node.freezeUtxo(txid, index));
		},
		'POST /utxo/unfreeze': async (body) => {
			const { txid, index } = body as { txid?: string; index?: number };
			if (!txid || index === undefined)
				return failure('INVALID_PARAMS', 'txid and index required');
			return success(await node.unfreezeUtxo(txid, index));
		},
		'POST /address/label': async (body) => {
			const { address, label } = body as { address?: string; label?: string };
			if (!address || label === undefined)
				return failure(
					'INVALID_PARAMS',
					'address and label required (empty label clears)'
				);
			return success(await node.setAddressLabel(address, label));
		},
		'GET /address/labels': () => success(node.listAddressLabels()),
		'GET /wallet/descriptors': () => success(node.exportDescriptors()),
		'GET /channel/suggestions': (_body, query) => {
			const count = parseIntParam(query, 'count', { min: 1 });
			return success(node.getChannelSuggestions(count));
		},

		'GET /logs': (_body, query) => {
			const options: Record<string, unknown> = {};
			if (query.get('category')) options.category = query.get('category');
			const since = parseIntParam(query, 'since', { min: 0 });
			if (since !== undefined) options.since = since;
			const limit = parseIntParam(query, 'limit', { min: 0 });
			if (limit !== undefined) options.limit = limit;
			return success(
				node.getActionLog(
					// eslint-disable-next-line @typescript-eslint/no-explicit-any -- remaining string params pass through; integers are validated above
					Object.keys(options).length > 0 ? (options as any) : undefined
				)
			);
		},

		'POST /address/new': async (body) => {
			const {
				bip21: wantBip21,
				amountSats,
				label,
				message
			} = (body ?? {}) as {
				bip21?: boolean;
				amountSats?: number;
				label?: string;
				message?: string;
			};
			const address = await node.getNewAddress();
			if (!wantBip21) return success({ address });
			const uri = encodeBip21({ address, amountSats, label, message });
			if (uri.isErr()) return failure('INVALID_PARAMS', uri.error.message);
			return success({ address, bip21: uri.value });
		},
		'POST /wallet/refresh': async () => {
			await node.refreshWallet();
			return success({ refreshed: true });
		},

		'POST /send': async (body) => {
			const { address, amountSats, satsPerVbyte } = body as {
				address: string;
				amountSats: number;
				satsPerVbyte?: number;
			};
			if (!address || amountSats === undefined)
				return failure('INVALID_PARAMS', 'address and amountSats required');
			return success(await node.sendOnchain(address, amountSats, satsPerVbyte));
		},

		// What an on-chain transaction will really cost. A client cannot work this
		// out: the fee depends on which UTXOs coin selection picks, their script
		// types, and whether change is needed. Quoting it here means the number
		// shown is the number spent.
		'POST /tx/quote': async (body) => {
			const { address, amountSats, satsPerVbyte, max, channelFunding } =
				body as {
					address?: string;
					amountSats?: number;
					satsPerVbyte?: number;
					max?: boolean;
					channelFunding?: boolean;
				};
			return success(
				await node.quoteOnchain({
					address,
					amountSats,
					satsPerVbyte,
					max,
					channelFunding
				})
			);
		},

		'POST /send-max': async (body) => {
			const { address, satsPerVbyte } = body as {
				address: string;
				satsPerVbyte?: number;
			};
			if (!address) return failure('INVALID_PARAMS', 'address required');
			return success(await node.sendMaxOnchain(address, satsPerVbyte));
		},
		'POST /onchain/sweep/prepare': async (body) =>
			success(
				await node.prepareOnchainSweep(
					body as unknown as import('./onchain-sweep').OnchainSweepRequest
				)
			),
		'POST /onchain/sweep/submit': async (body) =>
			success(
				await node.submitOnchainSweep((body as { requestId: string }).requestId)
			),
		'POST /onchain/sweep/cancel': async (body) =>
			success(
				await node.cancelOnchainSweep((body as { requestId: string }).requestId)
			),
		'GET /onchain/sweep': (_body, query) => {
			const sweep = node.getOnchainSweep(query.get('requestId') ?? '');
			return sweep ? success(sweep) : failure('NOT_FOUND', 'Sweep not found');
		},
		'POST /tx/bump-fee': async (body) => {
			const { txid, satsPerVbyte } = body as {
				txid: string;
				satsPerVbyte: number;
			};
			if (!txid || satsPerVbyte === undefined)
				return failure('INVALID_PARAMS', 'txid and satsPerVbyte required');
			return success(await node.bumpFeeOnchain(txid, satsPerVbyte));
		},
		'POST /tx/boost': async (body) => {
			const { txid, satsPerVbyte } = body as {
				txid: string;
				satsPerVbyte?: number;
			};
			if (!txid) return failure('INVALID_PARAMS', 'txid required');
			return success(await node.boostOnchain(txid, satsPerVbyte));
		},
		'GET /transactions/boostable': () =>
			success(node.listBoostableTransactions()),
		'POST /consolidate': async (body) => {
			const { satsPerVbyte } = body as { satsPerVbyte?: number };
			return success(await node.consolidateUtxos(satsPerVbyte));
		},

		// ── External-signer PSBT flow ──
		'POST /psbt/build': async (body) => {
			const { outputs, satsPerVbyte } = body as {
				outputs?: Array<{ address: string; amountSats: number }>;
				satsPerVbyte?: number;
			};
			if (!outputs || !Array.isArray(outputs) || outputs.length === 0)
				return failure(
					'INVALID_PARAMS',
					'outputs array of { address, amountSats } required'
				);
			return success(await node.buildPsbt(outputs, satsPerVbyte));
		},
		'POST /psbt/import-signed': (body) => {
			const { psbtBase64, unsignedPsbtBase64 } = body as {
				psbtBase64?: string;
				unsignedPsbtBase64?: string;
			};
			if (!psbtBase64) return failure('INVALID_PARAMS', 'psbtBase64 required');
			return success(node.importSignedPsbt(psbtBase64, unsignedPsbtBase64));
		},
		'POST /psbt/combine': (body) => {
			const { psbts } = body as { psbts?: string[] };
			if (!psbts || !Array.isArray(psbts) || psbts.length < 2)
				return failure(
					'INVALID_PARAMS',
					'psbts array with at least two base64 PSBTs required'
				);
			return success(node.combinePsbts(psbts));
		},

		'POST /peer/connect': async (body) => {
			const {
				pubkey,
				host: peerHost,
				port: peerPort,
				transport: peerTransport,
				url: peerUrl,
				endpointId,
				fallbackOnion,
				relayUrl
			} = body as {
				pubkey: string;
				host?: string;
				port?: number;
				transport?: string;
				url?: string;
				endpointId?: string;
				fallbackOnion?: { host: string; port: number };
				relayUrl?: string;
			};
			if (!pubkey) return failure('INVALID_PARAMS', 'pubkey required');
			// Additive WebSocket support: transport 'ws' and/or an explicit
			// ws:// / wss:// url. Omitting both preserves TCP behavior exactly.
			if (
				peerTransport !== undefined &&
				peerTransport !== 'tcp' &&
				peerTransport !== 'ws' &&
				peerTransport !== 'iroh'
			)
				return failure(
					'INVALID_PARAMS',
					"transport must be 'tcp', 'ws' or 'iroh'"
				);
			if (peerTransport === 'iroh') {
				if (peerUrl !== undefined)
					return failure('INVALID_PARAMS', 'Iroh does not use a WebSocket URL');
				try {
					normalizeIrohEndpointId(endpointId ?? peerHost ?? '');
					if (relayUrl !== undefined) validateIrohRelayUrl(relayUrl);
				} catch (err) {
					return failure('INVALID_PARAMS', (err as Error).message);
				}
				return success(
					await node.connectPeer(pubkey, peerHost, peerPort, {
						type: 'iroh',
						fallbackOnion,
						endpointId,
						relayUrl
					})
				);
			}
			if (
				endpointId !== undefined ||
				relayUrl !== undefined ||
				fallbackOnion !== undefined
			)
				return failure(
					'INVALID_PARAMS',
					'endpointId and relayUrl require transport iroh'
				);
			if (peerUrl !== undefined) {
				if (typeof peerUrl !== 'string' || !/^wss?:\/\//i.test(peerUrl))
					return failure('INVALID_PARAMS', 'url must be a ws:// or wss:// URL');
				if (peerTransport === 'tcp')
					return failure(
						'INVALID_PARAMS',
						"transport 'tcp' cannot be combined with a WebSocket url"
					);
				return success(
					await node.connectPeer(pubkey, peerHost, peerPort, {
						type: 'ws',
						url: peerUrl
					})
				);
			}
			// host/port are optional together: when omitted the node resolves the
			// address from the gossip graph / DNS bootstrap.
			if ((peerHost === undefined) !== (peerPort === undefined))
				return failure(
					'INVALID_PARAMS',
					'host and port must be provided together (omit both to resolve by node id)'
				);
			if (peerTransport === 'ws') {
				if (peerHost === undefined)
					return failure(
						'INVALID_PARAMS',
						"transport 'ws' requires host+port or url"
					);
				return success(
					await node.connectPeer(pubkey, peerHost, peerPort, { type: 'ws' })
				);
			}
			return success(await node.connectPeer(pubkey, peerHost, peerPort));
		},
		'POST /peer/disconnect': (body) => {
			const { pubkey } = body as { pubkey: string };
			if (!pubkey) return failure('INVALID_PARAMS', 'pubkey required');
			node.disconnectPeer(pubkey);
			return success({ disconnected: true });
		},

		'POST /channel/open': (body) => {
			const { pubkey, amountSats, pushSats, satsPerVbyte, max, announce } =
				body as {
					pubkey: string;
					amountSats: number;
					pushSats?: number;
					satsPerVbyte?: number;
					max?: boolean;
					announce?: boolean;
				};
			if (!pubkey || amountSats === undefined)
				return failure('INVALID_PARAMS', 'pubkey and amountSats required');
			return success(
				node.openChannel(pubkey, amountSats, {
					pushSats,
					satsPerVbyte,
					max,
					announce
				})
			);
		},
		'POST /channel/close-quote': async (body) => {
			const { channelId, address, acceptStaleStateRisk } = body as {
				channelId: string;
				address?: string;
				acceptStaleStateRisk?: boolean;
			};
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			return success(
				await node.closeQuote(channelId, address, acceptStaleStateRisk === true)
			);
		},
		'POST /channel/close': async (body) => {
			const { channelId, acceptStaleStateRisk, address } = body as {
				channelId: string;
				acceptStaleStateRisk?: boolean;
				address?: string;
			};
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			// Strict boolean, the same rule the force close uses: the
			// acknowledgement is authorization, so only the exact value counts.
			// Async since issue #542: the close resolves a wallet address on the
			// change chain for its payout before signing (issue #1064: never a
			// receive address a payer may have been given).
			const result = await node.closeChannel(
				channelId,
				acceptStaleStateRisk === true,
				address
			);
			if (!result.ok)
				return failure(
					result.code === ChannelErrorCode.BUSY ? 'CLOSE_BUSY' : 'CLOSE_FAILED',
					result.error || 'Close failed'
				);
			return success({ closed: true });
		},
		'POST /channel/forceclose': (body) => {
			const { channelId, acceptStaleStateRisk } = body as {
				channelId: string;
				acceptStaleStateRisk?: boolean;
			};
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			// Strict boolean: the acknowledgement is authorization, so only the
			// exact value counts (issue #469, same rule as the restore routes).
			const result = node.forceCloseChannel(
				channelId,
				acceptStaleStateRisk === true
			);
			if (!result.ok)
				return failure(
					'FORCE_CLOSE_FAILED',
					result.error || 'Force close failed'
				);
			return success({
				forceClosed: true,
				commitmentTxid: result.commitmentTxid
			});
		},
		// Re-drive the close broadcast of a FORCE_CLOSED channel (or a CLOSED
		// one whose mutual close has not confirmed). Only a channelId is
		// accepted: the engine rebuilds the latest commitment byte-identically,
		// so an older (revoked) state can never be selected. Idempotent.
		'POST /channel/rebroadcast-close': async (body) => {
			const { channelId } = body as { channelId: string };
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			const result = await node.rebroadcastClose(channelId);
			if (!result.ok)
				return failure(
					'REBROADCAST_FAILED',
					result.error || 'Rebroadcast failed'
				);
			return success({ txid: result.txid, broadcastOk: result.broadcastOk });
		},
		// This node's cached signature over the peer's commitment, for a held
		// peer's import (issue #2248, d). Read only. The node checks the id
		// (INVALID_PARAMS) and the channel (CHANNEL_NOT_FOUND); the engine's
		// refusals are EARLIER_SIGNATURE_EXPORT_REFUSED.
		'POST /channel/export-earlier-signature': (body) => {
			const { channelId } = body as { channelId?: string };
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			return success(node.exportEarlierSignature(channelId));
		},
		// Import the peer's export onto a channel held on a splice adopted
		// before the earlier funding's record was kept (issue #2248, d). The
		// operator's values ride beside the file, never in it; the engine's
		// refusals are EARLIER_SIGNATURE_IMPORT_REFUSED.
		'POST /channel/import-earlier-signature': async (body) => {
			const { channelId, file, earlierFundingSatoshis, localOffsetMsat } =
				body as {
					channelId?: string;
					file?: unknown;
					earlierFundingSatoshis?: unknown;
					localOffsetMsat?: unknown;
				};
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			const operator: Record<string, unknown> = {};
			if (earlierFundingSatoshis !== undefined)
				operator.earlierFundingSatoshis = earlierFundingSatoshis;
			if (localOffsetMsat !== undefined)
				operator.localOffsetMsat = localOffsetMsat;
			return success(
				await node.importEarlierSignature(
					channelId,
					file,
					operator as IEarlierSignatureOperatorValues
				)
			);
		},
		// Start converting a generation 6 channel to its other type under the
		// host's agreement (#2151 E1). The node checks the id and the
		// reference (INVALID_PARAMS) and the channel (CHANNEL_NOT_FOUND); the
		// engine's refusals are CONVERSION_START_REFUSED. It answers once the
		// terms are sent.
		'POST /channel/conversion-start': async (body): Promise<unknown> => {
			const { channelId, reference } = body as {
				channelId?: string;
				reference?: unknown;
			};
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			return success(
				await node.startConversion(channelId, reference as string)
			);
		},
		// Cancel the channel's released asset conversion (#2151 Step 6c1):
		// this side's own double-spend of its reserved input. The node checks
		// the id and the rate (INVALID_PARAMS) and the channel
		// (CHANNEL_NOT_FOUND); the engine's refusals are
		// CONVERSION_CANCEL_REFUSED. A repeat answers the recorded cancel.
		'POST /channel/conversion-cancel': async (body): Promise<unknown> => {
			const { channelId, satsPerVbyte } = body as {
				channelId?: string;
				satsPerVbyte?: unknown;
			};
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			return success(
				await node.cancelConversion(
					channelId,
					satsPerVbyte as number | undefined
				)
			);
		},
		// Raise the fee of the channel's released asset conversion with a
		// child of this side's own candidate output (#2151 Step 6d). The node
		// checks the id and the rate (INVALID_PARAMS) and the channel
		// (CHANNEL_NOT_FOUND); the engine's refusals are
		// CONVERSION_BUMP_REFUSED. A repeat answers the recorded child.
		'POST /channel/conversion-bump': async (body): Promise<unknown> => {
			const { channelId, satsPerVbyte } = body as {
				channelId?: string;
				satsPerVbyte?: unknown;
			};
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			return success(
				await node.bumpConversion(channelId, satsPerVbyte as number | undefined)
			);
		},
		// Sets the channel's COMMITMENT transaction feerate (BOLT 2 update_fee).
		// This is not the routing fee policy (base fee / proportional millionths);
		// routing policy control is a separate planned endpoint.
		'POST /channel/update-commitment-feerate': (body) => {
			const { channelId, feeratePerKw } = body as {
				channelId: string;
				feeratePerKw: number;
			};
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			if (feeratePerKw === undefined)
				return failure('INVALID_PARAMS', 'feeratePerKw required');
			const result = node.updateChannelFee(channelId, feeratePerKw);
			if (!result.ok)
				return failure(
					'UPDATE_FEE_FAILED',
					result.error || 'Commitment feerate update failed'
				);
			return success({ updated: true });
		},
		// Sets the ROUTING fee policy advertised in channel_update. Unrelated to
		// the commitment feerate endpoint above.
		'POST /channel/update-policy': (body) => {
			const {
				channelId,
				all,
				feeBaseMsat,
				feeProportionalMillionths,
				cltvExpiryDelta,
				htlcMinimumMsat,
				htlcMaximumMsat
			} = body as {
				channelId?: string;
				all?: boolean;
				feeBaseMsat?: number;
				feeProportionalMillionths?: number;
				cltvExpiryDelta?: number;
				htlcMinimumMsat?: number | string;
				htlcMaximumMsat?: number | string;
			};
			if (!channelId && all !== true)
				return failure('INVALID_PARAMS', 'channelId or all:true required');
			const policy = {
				feeBaseMsat,
				feeProportionalMillionths,
				cltvExpiryDelta,
				htlcMinimumMsat,
				htlcMaximumMsat
			};
			try {
				return success(
					all === true
						? node.updateAllChannelPolicies(policy)
						: node.updateChannelPolicy(channelId!, policy)
				);
			} catch (err) {
				return failure('INVALID_PARAMS', (err as Error).message);
			}
		},
		'GET /channel/policy': (body, query) => {
			const channelId =
				query.get('channelId') || (body as { channelId?: string }).channelId;
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			const policy = node.getChannelPolicy(channelId);
			if (!policy) return failure('NOT_FOUND', 'Channel not found');
			return success(policy);
		},
		'GET /channel': (body, query) => {
			const channelId =
				query.get('channelId') || (body as { channelId?: string }).channelId;
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			const ch = node.getChannel(channelId);
			if (!ch) return failure('NOT_FOUND', 'Channel not found');
			return success(ch);
		},
		'GET /channel/health': (body, query) => {
			const channelId =
				query.get('channelId') || (body as { channelId?: string }).channelId;
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			const health = node.getChannelHealth(channelId);
			if (!health) return failure('NOT_FOUND', 'Channel not found');
			return success(health);
		},
		'POST /channels/ensure-minimum': async (body) => {
			const { count, satsPerChannel, timeoutMs } = body as {
				count: number;
				satsPerChannel: number;
				timeoutMs?: number;
			};
			if (count === undefined || satsPerChannel === undefined)
				return failure('INVALID_PARAMS', 'count and satsPerChannel required');
			return success(
				await node.ensureMinimumChannels(count, satsPerChannel, { timeoutMs })
			);
		},
		'POST /channel/connect-and-open': async (body) => {
			const {
				pubkey,
				host: peerHost,
				port: peerPort,
				amountSats,
				pushSats,
				satsPerVbyte,
				max,
				trusted,
				announce
			} = body as {
				pubkey: string;
				host: string;
				port: number;
				amountSats: number;
				pushSats?: number;
				satsPerVbyte?: number;
				max?: boolean;
				trusted?: boolean;
				announce?: boolean;
			};
			if (!pubkey || !peerHost || !peerPort || amountSats === undefined) {
				return failure(
					'INVALID_PARAMS',
					'pubkey, host, port, and amountSats required'
				);
			}
			return success(
				await node.connectAndOpenChannel(
					pubkey,
					peerHost,
					peerPort,
					amountSats,
					{ pushSats, satsPerVbyte, max, trusted, announce }
				)
			);
		},

		'POST /invoice/validate': (body) => {
			const { bolt11, amountSats, maxFeeSats } = body as {
				bolt11: string;
				amountSats?: number;
				maxFeeSats?: number;
			};
			if (!bolt11) return failure('INVALID_PARAMS', 'bolt11 required');
			return success(node.validatePayment(bolt11, amountSats, maxFeeSats));
		},
		'POST /invoice/create': (body) => {
			const {
				amountSats,
				description,
				expirySecs,
				descriptionHash,
				minFinalCltvExpiry
			} = body as {
				amountSats?: number;
				description?: string;
				expirySecs?: number;
				descriptionHash?: string;
				/** Extra final-CLTV headroom for a receive whose settlement may
				 *  fund a channel on the fly (an LSP splice). */
				minFinalCltvExpiry?: number;
			};
			const hashBuf = descriptionHash
				? Buffer.from(descriptionHash, 'hex')
				: undefined;
			return success(
				node.createInvoice(
					amountSats,
					description,
					expirySecs,
					hashBuf,
					minFinalCltvExpiry
				)
			);
		},
		// Wallet side of JIT receive: registers a receive intent with the LSP
		// over the beignet custom-message protocol and returns an invoice
		// payable through a channel that does not exist yet. Needs the LSP peer
		// connected and running the JIT receive engine.
		'POST /jit/invoice': async (body) => {
			const {
				lspPubkey,
				amountSats,
				description,
				expirySecs,
				targetRemainingInboundSat,
				maxFlatFeeSat,
				maxFeePpm,
				feeMode
			} = body as {
				lspPubkey?: string;
				amountSats?: number;
				description?: string;
				expirySecs?: number;
				targetRemainingInboundSat?: number;
				maxFlatFeeSat?: number;
				maxFeePpm?: number;
				feeMode?: 'skim' | 'hop';
			};
			// No lspPubkey: steered through the ranked primaries (issue
			// #1922), 400 INVALID_PARAMS when none is configured.
			return success(
				await node.createJitInvoice({
					lspPubkey,
					amountSats,
					description,
					expirySecs,
					targetRemainingInboundSat,
					maxFlatFeeSat,
					maxFeePpm,
					feeMode
				})
			);
		},
		// The JIT receive role as it stands (issue #668): fee, caps, and what
		// is committed right now. An operator who turned the role on could
		// otherwise only guess at the exposure.
		'GET /jit/status': () => success(node.getJitStatus()),
		// The price of a JIT receive BEFORE the invoice exists (issue #687):
		// asks the LSP over the custom message type and registers nothing.
		// The LSP's decline is an answer (accepted false, reason); only the
		// transport failures are errors.
		'GET /jit/quote': async (_body, query) => {
			// No lspPubkey: priced at the first ranked primary that would serve
			// the receive (issue #1922).
			const lspPubkey = query.get('lspPubkey') || undefined;
			return success(
				await node.getJitQuote({
					lspPubkey,
					amountSats: parseIntParam(query, 'amountSats', { min: 0 }),
					targetRemainingInboundSat: parseIntParam(
						query,
						'targetRemainingInboundSat',
						{ min: 0 }
					)
				})
			);
		},
		// ── Third-party direct funding (issue #613) ──
		//
		// A payer's ordinary on-chain payment becomes this node's channel
		// funding. `configure` names the liquidity peer to negotiate with,
		// `request` mints the payable artifact, and `send` is the paying half.
		'POST /direct-funding/configure': (body) => {
			const {
				lspPubkey,
				lspHost,
				lspPort,
				targetInboundSat,
				trusted,
				allowSplice,
				allowUnpairedSplice,
				unpairedSpliceDepth,
				minAmountSat
			} = body as {
				lspPubkey?: string;
				lspHost?: string;
				lspPort?: number;
				targetInboundSat?: number;
				trusted?: boolean;
				allowSplice?: boolean;
				allowUnpairedSplice?: boolean;
				unpairedSpliceDepth?: number;
				minAmountSat?: number;
			};
			// A partial MERGE, not a replace. The dashboard posts {minAmountSat}
			// alone and then requires lspPubkey in the readback; the app's manager
			// posts the other fields without minAmountSat. A field the caller did
			// not name keeps its value.
			return success(
				node.configureDirectFunding({
					...(lspPubkey !== undefined ? { lspPubkey } : {}),
					...(lspHost !== undefined ? { lspHost } : {}),
					...(lspPort !== undefined ? { lspPort } : {}),
					...(targetInboundSat !== undefined ? { targetInboundSat } : {}),
					...(trusted !== undefined ? { trusted } : {}),
					...(allowSplice !== undefined ? { allowSplice } : {}),
					...(allowUnpairedSplice !== undefined ? { allowUnpairedSplice } : {}),
					...(unpairedSpliceDepth !== undefined ? { unpairedSpliceDepth } : {}),
					...(minAmountSat !== undefined ? { minAmountSat } : {})
				})
			);
		},
		'GET /direct-funding/config': () => success(node.getDirectFundingConfig()),
		// ── Ranked receive primaries (issue #1922) ──
		//
		// Every write answers with the whole list, balances and receive target
		// included, the same shape GET /primaries reads.
		'GET /primaries': () => success(node.listPrimaries()),
		'POST /primaries/add': (body) => {
			const {
				pubkey,
				host: primaryHost,
				port: primaryPort,
				uri,
				rank
			} = body as {
				pubkey?: string;
				host?: string;
				port?: number;
				uri?: string;
				rank?: number;
			};
			return success(
				node.addPrimary({
					pubkey: pubkey as string,
					...(primaryHost !== undefined ? { host: primaryHost } : {}),
					...(primaryPort !== undefined ? { port: primaryPort } : {}),
					...(uri !== undefined ? { uri } : {}),
					...(rank !== undefined ? { rank } : {})
				})
			);
		},
		'POST /primaries/remove': (body) =>
			success(
				node.removePrimary((body as { pubkey?: string }).pubkey as string)
			),
		'POST /primaries/reorder': (body) =>
			success(
				node.reorderPrimaries((body as { order?: string[] }).order as string[])
			),
		'POST /primaries/threshold': (body) => {
			const { fillThresholdSat } = body as { fillThresholdSat?: number | null };
			if (fillThresholdSat === undefined) {
				throw new BeignetError(
					'INVALID_PARAMS',
					'fillThresholdSat is required (null for no cap)'
				);
			}
			return success(node.setPrimariesFillThreshold(fillThresholdSat));
		},
		// What tells a client its request was paid: a direct-funding payment
		// settles no invoice and pays no address (issue #1893).
		'GET /direct-funding/received': () =>
			success(node.listDirectFundingReceived()),
		// Mint a payment request. The receipt preimage stays here; a payer whose
		// funding carries the matching hash is answered with it after broadcast,
		// which is a provable delivery receipt bound to this request.
		//
		// host and port come from the CALLER and are passed through untouched:
		// the dashboard sends the browser's own hostname and the app's manager
		// sends PUBLIC_HOST, and the daemon has no way to know which is right.
		//
		// lspPubkey binds the request to that peer (issue #1922); omitted, the
		// ranked primaries choose when any are configured, else the policy's
		// liquidity peer serves as before.
		//
		// expirySecs sets how long the request stays payable, up to the
		// envelope's seven-day ceiling; omitted, the hour default applies. A
		// request published once for many payers to find (a Paykit endpoint)
		// needs the longer life, and is minted again when paid or near expiry.
		'POST /direct-funding/request': (body) => {
			const {
				host: dfHost,
				publicIrohUri,
				port: dfPort,
				amountSats,
				lspPubkey,
				expirySecs
			} = body as {
				publicIrohUri?: string;
				host?: string;
				port?: number;
				amountSats?: number;
				lspPubkey?: string;
				expirySecs?: number;
			};
			return success(
				node.createDirectFundingRequest({
					...(dfHost !== undefined ? { host: dfHost } : {}),
					...(publicIrohUri !== undefined ? { publicIrohUri } : {}),
					...(dfPort !== undefined ? { port: dfPort } : {}),
					...(amountSats !== undefined ? { amountSats } : {}),
					...(lspPubkey !== undefined ? { lspPubkey } : {}),
					...(expirySecs !== undefined ? { expirySecs } : {})
				})
			);
		},
		// Read a request and start dialing the node a send of it talks to first,
		// so a dial over Tor is not waiting in front of the exchange once the
		// user presses Send. Returns at once; spends and records nothing.
		'POST /direct-funding/prepare': (body) => {
			const { request } = body as { request?: string };
			return success(
				node.prepareDirectFunding({
					...(request !== undefined ? { request } : {})
				})
			);
		},
		// Pay a request by funding the receiver's channel from one of our coins.
		//
		// This call REJECTS ONLY BEFORE OUR WITNESS LEAVES THE DEVICE. After that
		// it resolves, with whatever is known and a `caveat` saying what was
		// lost. That is a rev 2 MUST and it is load bearing: the LFBW app wraps
		// this call in a try/catch and, on ANY throw, sends the same amount to
		// the same address on chain. It cannot tell a late rejection from an
		// early one, so a rejection after the witness is out is a second payment
		// of the user's money. Anyone adding an error path here has to keep it
		// on the pre-witness side of `commitWitness`.
		//
		// The call also has NO client timeout: the app's manager configures none
		// and the browser fetch has none, so it may block for the whole offer to
		// receipt exchange. That is what makes the contract implementable rather
		// than a race against a deadline.
		//
		// It answers to the two node-wide gates every other outgoing payment
		// does, both of them ahead of the exchange: a draining node refuses it,
		// and its amount plus fee ceiling counts against the daily spend limit.
		'POST /direct-funding/send': async (body) => {
			const {
				request,
				amountSats,
				maxTotalFeeSat,
				feeHeadroomSats,
				recoverReceipt
			} = body as {
				request?: string;
				amountSats?: number;
				maxTotalFeeSat?: number;
				/** Documented alias for maxTotalFeeSat: what the app posts today. */
				feeHeadroomSats?: number;
				recoverReceipt?: boolean;
			};
			return success(
				await node.sendDirectFunding({
					...(request !== undefined ? { request } : {}),
					...(amountSats !== undefined ? { amountSats } : {}),
					...(maxTotalFeeSat !== undefined ? { maxTotalFeeSat } : {}),
					...(feeHeadroomSats !== undefined ? { feeHeadroomSats } : {}),
					...(recoverReceipt !== undefined ? { recoverReceipt } : {})
				})
			);
		},
		'POST /invoice/create-hold': (body) => {
			const {
				paymentHash,
				amountMsat,
				amountSats,
				description,
				expiry,
				minFinalCltvExpiry
			} = body as {
				paymentHash?: string;
				amountMsat?: string | number;
				amountSats?: number;
				description?: string;
				expiry?: number;
				/** Final-CLTV delta the swap's Lightning leg needs to outlive
				 *  its on-chain leg. */
				minFinalCltvExpiry?: number;
			};
			if (!paymentHash)
				return failure('INVALID_PARAMS', 'paymentHash required');
			let amountMsatBig: bigint | undefined;
			if (amountMsat !== undefined) {
				try {
					amountMsatBig = BigInt(amountMsat);
				} catch {
					return failure('INVALID_PARAMS', 'amountMsat must be an integer');
				}
			}
			return success(
				node.createHoldInvoice({
					paymentHash,
					amountMsat: amountMsatBig,
					amountSats,
					description,
					expiry,
					minFinalCltvExpiry
				})
			);
		},
		'POST /invoice/settle-hold': (body) => {
			const { preimage } = body as { preimage?: string };
			if (!preimage) return failure('INVALID_PARAMS', 'preimage required');
			return success(node.settleHoldInvoice(preimage));
		},
		'POST /invoice/cancel-hold': (body) => {
			const { paymentHash } = body as { paymentHash?: string };
			if (!paymentHash)
				return failure('INVALID_PARAMS', 'paymentHash required');
			return success(node.cancelHoldInvoice(paymentHash));
		},
		'GET /invoices/held': () => success(node.listHoldInvoices()),
		'POST /invoice/decode': (body) => {
			const { bolt11 } = body as { bolt11: string };
			if (!bolt11) return failure('INVALID_PARAMS', 'bolt11 required');
			return success(node.decodeInvoice(bolt11));
		},
		'POST /invoice/pay-all/quote': (body) => {
			const { bolt11, maxFeeMsat } = body as {
				bolt11: string;
				maxFeeMsat: number | string;
			};
			if (typeof bolt11 !== 'string' || !bolt11 || maxFeeMsat === undefined)
				return failure('INVALID_PARAMS', 'bolt11 and maxFeeMsat required');
			return success(node.quotePayAll(bolt11, maxFeeMsat));
		},
		'POST /invoice/pay-all': async (body) => {
			const { bolt11, debitMsat, maxFeeMsat, timeoutMs } = body as {
				bolt11: string;
				debitMsat: number | string;
				maxFeeMsat: number | string;
				timeoutMs?: number;
			};
			if (
				typeof bolt11 !== 'string' ||
				!bolt11 ||
				debitMsat === undefined ||
				maxFeeMsat === undefined
			)
				return failure(
					'INVALID_PARAMS',
					'bolt11, debitMsat and maxFeeMsat required'
				);
			return success(
				await node.payInvoiceAll(bolt11, debitMsat, maxFeeMsat, timeoutMs)
			);
		},
		'POST /invoice/pay': async (body) => {
			const {
				bolt11,
				timeoutMs,
				maxFeeSats,
				maxFeeMsat,
				amountSats,
				metadata,
				cltvLimit
			} = body as {
				bolt11: string;
				timeoutMs?: number;
				maxFeeSats?: number;
				maxFeeMsat?: number | string;
				amountSats?: number;
				metadata?: Record<string, string>;
				cltvLimit?: number;
			};
			if (!bolt11) return failure('INVALID_PARAMS', 'bolt11 required');
			return success(
				await node.payInvoice(bolt11, {
					timeoutMs,
					maxFeeSats,
					maxFeeMsat,
					amountSats,
					metadata,
					cltvLimit
				})
			);
		},
		'POST /invoice/pay-async': (body) => {
			const { bolt11, maxFeeSats, amountSats, metadata, cltvLimit } = body as {
				bolt11: string;
				maxFeeSats?: number;
				amountSats?: number;
				metadata?: Record<string, string>;
				cltvLimit?: number;
			};
			if (!bolt11) return failure('INVALID_PARAMS', 'bolt11 required');
			try {
				return success(
					node.sendPaymentAsync(
						bolt11,
						maxFeeSats,
						amountSats,
						metadata,
						cltvLimit
					)
				);
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				// A malformed bolt11 is INVALID_INVOICE, not a payment that
				// failed: flattening it to PAYMENT_FAILED answers 502 and tells
				// an agent to retry a string that will never decode. Same shape
				// as the keysend route below.
				const code = err instanceof BeignetError ? err.code : 'PAYMENT_FAILED';
				return failure(code, msg);
			}
		},
		'POST /invoice/pay-safe': async (body) => {
			const {
				bolt11,
				timeoutMs,
				maxFeeSats,
				maxFeeMsat,
				amountSats,
				metadata,
				cltvLimit
			} = body as {
				bolt11: string;
				timeoutMs?: number;
				maxFeeSats?: number;
				maxFeeMsat?: number | string;
				amountSats?: number;
				metadata?: Record<string, string>;
				cltvLimit?: number;
			};
			if (!bolt11) return failure('INVALID_PARAMS', 'bolt11 required');
			return success(
				await node.payInvoiceSafe(bolt11, {
					timeoutMs,
					maxFeeSats,
					maxFeeMsat,
					amountSats,
					metadata,
					cltvLimit
				})
			);
		},
		'POST /invoice/pay-retry': async (body) => {
			const {
				bolt11,
				maxRetries,
				backoffMs,
				maxFeeSats,
				amountSats,
				metadata,
				cltvLimit
			} = body as {
				bolt11: string;
				maxRetries?: number;
				backoffMs?: number;
				maxFeeSats?: number;
				amountSats?: number;
				metadata?: Record<string, string>;
				cltvLimit?: number;
			};
			if (!bolt11) return failure('INVALID_PARAMS', 'bolt11 required');
			return success(
				await node.payInvoiceWithRetry(bolt11, {
					maxRetries,
					backoffMs,
					maxFeeSats,
					amountSats,
					metadata,
					cltvLimit
				})
			);
		},
		'POST /keysend': async (body, _query, onPaymentHash) => {
			const { pubkey, amountSats, timeoutMs, maxFeeSats, metadata } = body as {
				pubkey: string;
				amountSats: number;
				timeoutMs?: number;
				maxFeeSats?: number;
				metadata?: Record<string, string>;
			};
			if (!pubkey || amountSats === undefined)
				return failure('INVALID_PARAMS', 'pubkey and amountSats required');
			try {
				return success(
					await node.sendKeysend(
						pubkey,
						amountSats,
						timeoutMs,
						maxFeeSats,
						metadata,
						onPaymentHash
					)
				);
			} catch (err: unknown) {
				// Thrown, not returned, so a keyed timeout is remembered by its
				// hash rather than cached as an envelope that expires (#1133).
				if (
					err instanceof BeignetError &&
					err.code === 'PAYMENT_TIMEOUT' &&
					err.paymentHash !== undefined
				) {
					throw err;
				}
				// Returned with its failureCode, which the status is read from:
				// without it a PERM failure answers a retryable 502 (#2291).
				if (err instanceof BeignetError) {
					return { ok: false, error: err.toJSON() };
				}
				const msg = err instanceof Error ? err.message : String(err);
				return failure('PAYMENT_FAILED', msg);
			}
		},
		'POST /keysend/safe': async (body) => {
			const { pubkey, amountSats, timeoutMs, maxFeeSats, metadata } = body as {
				pubkey: string;
				amountSats: number;
				timeoutMs?: number;
				maxFeeSats?: number;
				metadata?: Record<string, string>;
			};
			if (!pubkey || amountSats === undefined)
				return failure('INVALID_PARAMS', 'pubkey and amountSats required');
			return success(
				await node.sendKeysendSafe(
					pubkey,
					amountSats,
					timeoutMs,
					maxFeeSats,
					metadata
				)
			);
		},
		'POST /offer/decode': (body) => {
			const { offer } = body as { offer: string };
			if (!offer) return failure('INVALID_PARAMS', 'offer required');
			return success(node.decodeOfferString(offer));
		},
		'POST /channel/open-and-wait': async (body) => {
			const { pubkey, amountSats, pushSats, timeoutMs, announce } = body as {
				pubkey: string;
				amountSats: number;
				pushSats?: number;
				timeoutMs?: number;
				announce?: boolean;
			};
			if (!pubkey || amountSats === undefined)
				return failure('INVALID_PARAMS', 'pubkey and amountSats required');
			return success(
				await node.openChannelAndWait(pubkey, amountSats, {
					pushSats,
					timeoutMs,
					announce
				})
			);
		},
		'POST /payment/cancel': (body) => {
			const { paymentHash } = body as { paymentHash: string };
			if (!paymentHash)
				return failure('INVALID_PARAMS', 'paymentHash required');
			return success(node.cancelPayment(paymentHash));
		},

		'GET /payment': (body, query) => {
			const paymentHash =
				query.get('paymentHash') ||
				(body as { paymentHash?: string }).paymentHash;
			if (!paymentHash)
				return failure('INVALID_PARAMS', 'paymentHash required');
			const p = node.getPayment(paymentHash);
			if (!p) return failure('NOT_FOUND', 'Payment not found');
			return success(p);
		},
		'POST /l402/fetch': async (body) => {
			const {
				url,
				method,
				headers,
				body: requestBody,
				maxPriceSats,
				maxFeeSats,
				timeoutMs,
				fetchTimeoutMs,
				scopePerPath,
				allowUnverifiedMacaroon,
				allowCrossOriginChallenge,
				allowPrivateNetwork,
				maxResponseBytes
			} = body as {
				url: string;
				method?: string;
				headers?: Record<string, string>;
				body?: string;
				maxPriceSats?: number;
				maxFeeSats?: number;
				timeoutMs?: number;
				fetchTimeoutMs?: number;
				scopePerPath?: boolean;
				allowUnverifiedMacaroon?: boolean;
				allowCrossOriginChallenge?: boolean;
				allowPrivateNetwork?: boolean;
				maxResponseBytes?: number;
			};
			if (!url) return failure('INVALID_PARAMS', 'url required');
			// The cap is mandatory over HTTP, not defaulted: a remote response
			// header triggers the payment, so the price ceiling has to be a
			// deliberate choice by the caller rather than one we invent. It is
			// also an integer: a fractional cap would reach BigInt() in the
			// payer and throw an opaque server fault instead of a 400.
			if (!Number.isInteger(maxPriceSats) || (maxPriceSats as number) < 0) {
				return failure(
					'INVALID_PARAMS',
					'maxPriceSats required, a non-negative integer satoshi cap on what one challenge may cost'
				);
			}
			for (const [name, value] of [
				['maxFeeSats', maxFeeSats],
				['timeoutMs', timeoutMs],
				['fetchTimeoutMs', fetchTimeoutMs],
				['maxResponseBytes', maxResponseBytes]
			] as Array<[string, number | undefined]>) {
				if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
					return failure(
						'INVALID_PARAMS',
						`${name} must be a non-negative integer`
					);
				}
			}
			try {
				return success(
					await node.l402Fetch(
						url,
						{ method, headers, body: requestBody },
						{
							maxPriceSats: maxPriceSats as number,
							maxFeeSats,
							timeoutMs,
							fetchTimeoutMs,
							scopePerPath,
							allowUnverifiedMacaroon,
							allowCrossOriginChallenge,
							allowPrivateNetwork,
							maxResponseBytes
						}
					)
				);
			} catch (err: unknown) {
				if (err instanceof L402Error) {
					return failure(`L402_${err.code}`, err.message);
				}
				// BeignetError codes (RESPONSE_TOO_LARGE, payment failures, the
				// private-target guard) map to their own statuses centrally.
				if (err instanceof BeignetError) throw err;
				// What remains is the network layer failing to reach the target
				// (DNS, refused, reset, timeout). The top-level message names
				// the caller's own URL and is worth relaying; the cause chain
				// can carry resolved addresses and socket detail, so it stays
				// out of the envelope.
				const msg = err instanceof Error ? err.message : String(err);
				return failure('L402_FETCH_FAILED', `fetch failed: ${msg}`);
			}
		},
		'GET /l402/credentials': () => success(node.listL402Credentials()),
		'DELETE /l402/credential': (_body, query) => {
			const scope = query.get('scope');
			if (!scope) return failure('INVALID_PARAMS', 'scope required');
			node.forgetL402Credential(scope);
			return success({ scope, forgotten: true });
		},
		'GET /payment/proof': (_body, query) => {
			const paymentHash = query.get('paymentHash');
			if (!paymentHash)
				return failure('INVALID_PARAMS', 'paymentHash required');
			const proof = node.getPaymentProof(paymentHash);
			if (!proof)
				return failure(
					'NOT_FOUND',
					'Payment proof not found (payment may not be completed)'
				);
			return success(proof);
		},
		'GET /payment/verify-proof': (_body, query) => {
			const paymentHash = query.get('paymentHash');
			if (!paymentHash)
				return failure('INVALID_PARAMS', 'paymentHash required');
			return success(node.verifyPaymentProof(paymentHash));
		},
		'GET /node/uri': (_body, query) => {
			const externalHost = query.get('host') || undefined;
			const uri = node.getNodeUri(externalHost);
			if (!uri) return failure('NOT_FOUND', 'Node is not listening');
			return success({ uri });
		},

		// ── DNS Bootstrap (BOLT 10) ──
		'POST /peers/bootstrap': async () => success(await node.bootstrapPeers()),
		'POST /peers/connect-seeds': async (body) => {
			const { maxPeers } = body as { maxPeers?: number };
			return success({ connected: await node.connectToSeeds(maxPeers) });
		},

		// ── Zero-Conf Channels ──
		'POST /trusted-peer/add': (body) => {
			const { pubkey } = body as { pubkey: string };
			if (!pubkey) return failure('INVALID_PARAMS', 'pubkey required');
			return success(node.addTrustedPeer(pubkey));
		},
		'POST /trusted-peer/remove': (body) => {
			const { pubkey } = body as { pubkey: string };
			if (!pubkey) return failure('INVALID_PARAMS', 'pubkey required');
			return success(node.removeTrustedPeer(pubkey));
		},
		'GET /trusted-peers': () => success(node.listTrustedPeers()),
		'POST /channel/open-zeroconf': (body) => {
			const { pubkey, amountSats, pushSats } = body as {
				pubkey: string;
				amountSats: number;
				pushSats?: number;
			};
			if (!pubkey || amountSats === undefined)
				return failure('INVALID_PARAMS', 'pubkey and amountSats required');
			return success(node.openZeroConfChannel(pubkey, amountSats, pushSats));
		},

		// ── Dual-Funding (v2 Channels) ──
		'POST /channel/open-v2': (body) => {
			const { pubkey, amountSats, requestFunds, maxLeaseRates, ...options } =
				body as {
					pubkey: string;
				} & Parameters<BeignetNode['openChannelV2']>[1];
			if (!pubkey || amountSats === undefined)
				return failure('INVALID_PARAMS', 'pubkey and amountSats required');
			return success(
				node.openChannelV2(pubkey, {
					...options,
					amountSats,
					requestFunds,
					maxLeaseRates
				})
			);
		},

		// Peer-aware max funding preview. A client cannot decide this itself:
		// whether the open rides v1 or v2 depends on the peer's init features,
		// and the two flows price a max open with different formulas.
		'POST /channel/funding-quote': async (body) => {
			const { peerPubkey, satsPerVbyte } = body as {
				peerPubkey: string;
				satsPerVbyte?: number;
			};
			if (!peerPubkey) return failure('INVALID_PARAMS', 'peerPubkey required');
			return success(
				await node.quoteChannelFunding({ peerPubkey, satsPerVbyte })
			);
		},

		// ── Splicing ──
		'POST /channel/splice-quote': (body) => {
			const { channelId, direction, feeratePerkw, address } = body as {
				channelId: string;
				direction: 'in' | 'out';
				feeratePerkw: number;
				address?: string;
			};
			if (
				!channelId ||
				(direction !== 'in' && direction !== 'out') ||
				feeratePerkw === undefined
			)
				return failure(
					'INVALID_PARAMS',
					"channelId, direction ('in' or 'out') and feeratePerkw required"
				);
			return success(
				node.spliceQuote(channelId, direction, feeratePerkw, address)
			);
		},
		'POST /channel/asset-splice': async (body) => {
			const { channelId, fundingFeeratePerkw, minimumDepth } = body as {
				channelId: string;
				fundingFeeratePerkw: number;
				minimumDepth: number;
			};
			return success(
				await node.startAssetSplice(
					channelId,
					fundingFeeratePerkw,
					minimumDepth
				)
			);
		},
		'POST /channel/splice-in': (body) => {
			const { channelId, amountSats, feeratePerkw } = body as {
				channelId: string;
				amountSats: number;
				feeratePerkw: number;
			};
			if (!channelId || amountSats === undefined || feeratePerkw === undefined)
				return failure(
					'INVALID_PARAMS',
					'channelId, amountSats, and feeratePerkw required'
				);
			return spliceOrRefuse(node.spliceIn(channelId, amountSats, feeratePerkw));
		},
		'POST /channel/splice-out': (body) => {
			const { channelId, amountSats, feeratePerkw, address } = body as {
				channelId: string;
				amountSats: number;
				feeratePerkw: number;
				// Optional external destination (issue #534): the splice tx pays
				// this address directly, so channel funds reach a third party in
				// one transaction with no wallet hop. Defaults to the wallet.
				// BeignetNode.spliceOut decodes it against the configured network
				// and refuses INVALID_PARAMS on any address it cannot decode.
				address?: string;
			};
			if (!channelId || amountSats === undefined || feeratePerkw === undefined)
				return failure(
					'INVALID_PARAMS',
					'channelId, amountSats, and feeratePerkw required'
				);
			return spliceOrRefuse(
				node.spliceOut(channelId, amountSats, feeratePerkw, address)
			);
		},
		// Channel send (issue #1922): pay an address out of one channel or
		// several channels in one transaction. Refusals are thrown as
		// BeignetErrors by the node, so they answer as failure envelopes.
		'POST /channel-send/quote': async (body) => {
			const { address, amountSats, feeratePerkw } = body as {
				address?: string;
				amountSats?: number;
				feeratePerkw?: number;
			};
			if (!address || amountSats === undefined || feeratePerkw === undefined)
				return failure(
					'INVALID_PARAMS',
					'address, amountSats and feeratePerkw required'
				);
			return success(
				await node.quoteChannelSend(address, amountSats, feeratePerkw)
			);
		},
		'POST /channel-send/execute': async (body) => {
			const { quoteId } = body as { quoteId?: string };
			if (!quoteId) return failure('INVALID_PARAMS', 'quoteId required');
			return success(await node.executeChannelSend(quoteId));
		},
		'GET /channel-send/status': (body, query) => {
			const id = query.get('id') || (body as { id?: string }).id;
			if (!id) return failure('INVALID_PARAMS', 'id required');
			const status = node.getChannelSend(id);
			if (!status) return failure('NOT_FOUND', 'Channel send not found');
			return success(status);
		},
		'GET /channel-send/list': () => success(node.listChannelSends()),
		'POST /channel-send/abort': (body) => {
			const { id, reason } = body as { id?: string; reason?: string };
			if (!id) return failure('INVALID_PARAMS', 'id required');
			return success(node.abortChannelSend(id, reason));
		},

		// ── Wait APIs ──
		'POST /node/wait-ready': async (body) => {
			const { timeoutMs } = body as { timeoutMs?: number };
			await node.waitForReady(clampWaitTimeout(timeoutMs));
			return success({ ready: true });
		},
		'POST /channel/wait-ready': async (body) => {
			const { channelId, timeoutMs } = body as {
				channelId: string;
				timeoutMs?: number;
			};
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			await node.waitForChannelReady(channelId, clampWaitTimeout(timeoutMs));
			return success({ channelId, ready: true });
		},
		'POST /payment/wait': async (body) => {
			const { paymentHash, timeoutMs } = body as {
				paymentHash: string;
				timeoutMs?: number;
			};
			if (!paymentHash)
				return failure('INVALID_PARAMS', 'paymentHash required');
			return success(
				await node.waitForPayment(paymentHash, clampWaitTimeout(timeoutMs))
			);
		},

		// ── Route Estimation ──
		'POST /route/estimate': (body) => {
			const { bolt11, amountSats } = body as {
				bolt11: string;
				amountSats?: number;
			};
			if (!bolt11) return failure('INVALID_PARAMS', 'bolt11 required');
			const estimate = node.estimateRouteFee(bolt11, amountSats);
			if (!estimate) return failure('NO_ROUTE', 'No route found');
			return success(estimate);
		},

		// ── Payment Intelligence ──
		'POST /payment/estimate': (body) => {
			const { bolt11, amountSats } = body as {
				bolt11: string;
				amountSats?: number;
			};
			if (!bolt11) return failure('INVALID_PARAMS', 'bolt11 required');
			const estimate = node.estimatePayment(bolt11, amountSats);
			if (!estimate)
				return failure(
					'NO_ROUTE',
					'Unable to estimate payment (no route or invalid invoice)'
				);
			return success(estimate);
		},

		// ── Channel Readiness ──
		'GET /channels/ready': () => success(node.getReadyChannels()),
		'GET /can-send': (_body, query) => {
			const amountSats = parseIntParam(query, 'amountSats', { min: 0 }) ?? 0;
			return success(node.canSend(amountSats));
		},
		'GET /can-receive': (_body, query) => {
			const amountSats = parseIntParam(query, 'amountSats', { min: 0 }) ?? 0;
			return success(node.canReceive(amountSats));
		},

		// ── Payment Metadata ──
		'POST /payment/metadata': (body) => {
			const { paymentHash, metadata } = body as {
				paymentHash: string;
				metadata: Record<string, string>;
			};
			if (!paymentHash || !metadata)
				return failure('INVALID_PARAMS', 'paymentHash and metadata required');
			node.setPaymentMetadata(paymentHash, metadata);
			return success({ updated: true });
		},

		// ── Route Probing ──
		'POST /route/probe': (body) => {
			const { destination, amountSats } = body as {
				destination: string;
				amountSats: number;
			};
			if (!destination || amountSats === undefined)
				return failure('INVALID_PARAMS', 'destination and amountSats required');
			return success(node.probeRoute(destination, amountSats));
		},

		// ── Graph Queries ──
		'GET /graph/info': () => success(node.getGraphInfo()),
		'GET /graph/node': (_body, query) => {
			const pubkey = query.get('pubkey');
			if (!pubkey) return failure('INVALID_PARAMS', 'pubkey required');
			const info = node.getGraphNode(pubkey);
			if (!info) return failure('NOT_FOUND', 'Node not found in graph');
			return success(info);
		},
		'GET /graph/channel': (_body, query) => {
			const scid = query.get('scid');
			if (!scid) return failure('INVALID_PARAMS', 'scid required');
			const info = node.getGraphChannel(scid);
			if (!info) return failure('NOT_FOUND', 'Channel not found in graph');
			return success(info);
		},
		'GET /graph/describe': (_body, query) => {
			const limitParam = query.get('limit');
			const offsetParam = query.get('offset');
			let limit: number | undefined;
			let offset: number | undefined;
			if (limitParam !== null) {
				limit = Number(limitParam);
				if (!Number.isInteger(limit) || limit < 1)
					return failure('INVALID_PARAMS', 'limit must be a positive integer');
			}
			if (offsetParam !== null) {
				offset = Number(offsetParam);
				if (!Number.isInteger(offset) || offset < 0)
					return failure(
						'INVALID_PARAMS',
						'offset must be a non-negative integer'
					);
			}
			return success(node.describeGraph(limit, offset));
		},

		// ── Route Query / Send-to-Route ──
		'POST /route/query': (body) => {
			const { destination, amountSats, maxFeeSats } = body as {
				destination: string;
				amountSats: number;
				maxFeeSats?: number;
			};
			if (!destination || amountSats === undefined)
				return failure('INVALID_PARAMS', 'destination and amountSats required');
			return success(node.queryRoute(destination, amountSats, maxFeeSats));
		},
		'POST /payment/send-to-route': (body) => {
			const { paymentHash, route, paymentSecret } = body as {
				paymentHash: string;
				route: { hops: RouteHop[] };
				paymentSecret?: string;
			};
			if (!paymentHash || !route)
				return failure('INVALID_PARAMS', 'paymentHash and route required');
			return success(node.sendToRoute(paymentHash, route, paymentSecret));
		},

		// ── Message Signing ──
		'POST /message/sign': (body) => {
			const { message } = body as { message?: string };
			if (!message) return failure('INVALID_PARAMS', 'message required');
			return success(node.signMessage(message));
		},
		'POST /message/verify': (body) => {
			const { message, signature } = body as {
				message?: string;
				signature?: string;
			};
			if (!message || !signature)
				return failure('INVALID_PARAMS', 'message and signature required');
			return success(node.verifyMessage(message, signature));
		},

		// ── Gossip Sync ──
		'POST /gossip/sync': (body) => {
			const { pubkey } = body as { pubkey?: string };
			return success({ syncedFrom: node.syncGossip(pubkey) });
		},
		'POST /gossip/sync-rapid': async () => {
			const result = await node.syncRapidGossip();
			if (!result) {
				return failure(
					'INVALID_PARAMS',
					'Rapid gossip sync is only available on mainnet'
				);
			}
			return success(result);
		},

		// ── Diagnostics & Recovery ──
		'GET /channel/diagnostics': (body, query) => {
			const channelId =
				query.get('channelId') || (body as { channelId?: string }).channelId;
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			const diagnostics = node.getChannelDiagnostics(channelId);
			if (!diagnostics) return failure('NOT_FOUND', 'Channel not found');
			return success(diagnostics);
		},
		'POST /address/validate': (body) => {
			const { address } = body as { address?: string };
			if (!address) return failure('INVALID_PARAMS', 'address required');
			return success({ address, valid: node.validateAddress(address) });
		},
		'POST /recover-fallback-funds': async (body) => {
			const { feeRatePerVbyte } = body as { feeRatePerVbyte?: number };
			const result = await node.recoverFallbackFunds(
				feeRatePerVbyte !== undefined ? { feeRatePerVbyte } : undefined
			);
			return success(result ?? { recovered: false });
		},
		'POST /backup/trigger': () => {
			node.triggerBackup();
			return success({ triggered: true });
		},

		// ── Database Backup ──
		'POST /backup': async (body) => {
			const { destPath, channelId, overwrite, withSigner } = body as {
				destPath: string;
				channelId?: string;
				overwrite?: boolean;
				withSigner?: boolean;
			};
			if (typeof destPath !== 'string' || !destPath)
				return failure('INVALID_PARAMS', 'destPath required');
			if (withSigner !== undefined && typeof withSigner !== 'boolean')
				return failure('INVALID_PARAMS', 'withSigner must be a boolean');
			if (channelId !== undefined) {
				if (typeof channelId !== 'string' || !/^[0-9a-f]{64}$/.test(channelId))
					return failure(
						'INVALID_PARAMS',
						'Expected a lowercase hex channel ID'
					);
				if (overwrite !== undefined && overwrite !== false)
					return failure(
						'INVALID_PARAMS',
						'Channel frames require a new destination'
					);
				if (withSigner === true)
					return failure(
						'INVALID_PARAMS',
						'withSigner does not apply to channel recovery frames'
					);
			}
			if (
				destPath.includes('..') ||
				destPath.includes('%2e%2e') ||
				destPath.includes('%2E%2E')
			) {
				return failure('INVALID_PARAMS', 'Path traversal not allowed');
			}
			const protectedFiles = [...node.storageFiles(), configPath(), pidPath()];
			const dest = resolveBackupDestination(
				destPath,
				protectedFiles,
				overwrite === true
			);
			if ('refusal' in dest) return failure('INVALID_PARAMS', dest.refusal);
			if (withSigner === true) {
				const signerDest = resolveBackupDestination(
					`${dest.path}${SIGNER_SUFFIX}`,
					protectedFiles,
					overwrite === true
				);
				if ('refusal' in signerDest)
					return failure('INVALID_PARAMS', signerDest.refusal);
				const pair = await node.backupPair(dest.path, {
					overwrite: overwrite === true
				});
				return success({
					backed_up: true,
					path: pair.path,
					macPath: pair.macPath,
					...(pair.signerPath
						? { signerPath: pair.signerPath, signerMacPath: pair.signerMacPath }
						: {})
				});
			}
			if (channelId !== undefined) {
				await node.backupAssetChannelFrame(channelId, dest.path);
				return success({ backed_up: true, path: dest.path, channelId });
			}
			await node.backup(dest.path);
			return success({
				backed_up: true,
				path: dest.path,
				macPath: backupMacPath(dest.path)
			});
		},
		'GET /backup/scb': () => success(node.exportStaticChannelBackup()),
		// Newest valid SCB returned by a peer via BOLT 1 peer storage. Recovery
		// stays explicit: POST /restore/scb with the returned `encoded` blob.
		'GET /backup/peer-retrieved': () => {
			const retrieved = node.getPeerRetrievedBackup();
			if (!retrieved) {
				return failure(
					'NOT_FOUND',
					'No peer-retrieved backup this session (no capable peer has returned our SCB yet)'
				);
			}
			return success(retrieved);
		},
		'POST /restore/scb': async (body) => {
			const { encoded, path: scbPath } = body as {
				encoded?: string;
				path?: string;
			};
			if ((encoded ? 1 : 0) + (scbPath ? 1 : 0) !== 1) {
				return failure(
					'INVALID_PARAMS',
					'Provide exactly one of encoded or path'
				);
			}
			let blob = encoded;
			if (scbPath) {
				if (
					scbPath.includes('..') ||
					scbPath.includes('%2e%2e') ||
					scbPath.includes('%2E%2E')
				) {
					return failure('INVALID_PARAMS', 'Path traversal not allowed');
				}
				try {
					blob = fs.readFileSync(scbPath, 'utf8');
				} catch (err) {
					return failure(
						'INVALID_PARAMS',
						`Cannot read SCB file: ${(err as Error).message}`
					);
				}
			}
			return success(await node.restoreFromScb(blob!));
		},

		// ── BOLT 12 Offers ──
		'POST /offer/create': (body) => {
			const { description, amountSats, issuer, expirySecs } = body as {
				description: string;
				amountSats?: number;
				issuer?: string;
				expirySecs?: number;
			};
			if (!description)
				return failure('INVALID_PARAMS', 'description required');
			return success(
				node.createOffer({ description, amountSats, issuer, expirySecs })
			);
		},
		'GET /offers': () => success(node.listOffers()),
		'DELETE /offer': (_body, query) => {
			const offerId = query.get('offerId');
			if (!offerId) return failure('INVALID_PARAMS', 'offerId required');
			const removed = node.removeOffer(offerId);
			if (!removed) return failure('NOT_FOUND', 'Offer not found');
			return success({ removed: true });
		},
		'POST /offer/pay': async (body, _query, onPaymentHash) => {
			const { offer, amountSats, timeoutMs, maxFeeSats, maxFeeMsat } = body as {
				offer: string;
				amountSats?: number;
				timeoutMs?: number;
				maxFeeSats?: number;
				maxFeeMsat?: number | string;
			};
			if (!offer) return failure('INVALID_PARAMS', 'offer required');
			return success(
				await node.payOffer(
					offer,
					amountSats,
					timeoutMs,
					maxFeeSats,
					maxFeeMsat,
					onPaymentHash
				)
			);
		},

		// ── Guardian Recovery (docs/RECOVERY-PROTOCOL.md section 8) ──
		// Distinct from the SCB flows above: an SCB restore force-closes every
		// channel; a guardian restore RESUMES them from replicated state.
		// FFOR offline receive (issue #729): the receiver's epoch lifecycle,
		// and the settlement, witness and issuer roles this node runs.
		'GET /receive/status': () => success(node.getOfflineReceive().status()),
		'GET /receive/quote': async (_body, query) =>
			success(
				await node.getOfflineReceive().quote(
					// No peer: the ranked primaries choose (issue #1922).
					query.get('peer') || undefined,
					Number(query.get('amountSats')),
					query.get('requestId') ?? undefined
				)
			),
		'POST /receive/invoice': async (body) => {
			// No peer: the one the reviewed quote named (issue #1922).
			const b = body as { peer?: string };
			return success(await node.getOfflineReceive().create(body, b.peer));
		},
		'GET /ffor/epochs': () => success(node.fforEpochs()),
		'GET /ffor/settlements': () => success(node.fforEpochs('S')),
		'GET /ffor/epoch': (body, query) => {
			const channelId =
				query.get('channelId') || (body as { channelId?: string }).channelId;
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			return success(node.fforEpoch(channelId));
		},
		'POST /ffor/epoch/start': (body) =>
			success(
				node.fforStartEpoch(body as Parameters<typeof node.fforStartEpoch>[0])
			),
		'POST /ffor/invoice': (body) =>
			success(
				node.fforCreateInvoice(
					body as Parameters<typeof node.fforCreateInvoice>[0]
				)
			),
		'POST /ffor/epoch/close': (body) => {
			const { channelId } = body as { channelId?: string };
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			return success(node.fforCloseEpoch(channelId));
		},
		'POST /ffor/epoch/abort': (body) =>
			success(
				node.fforAbortEpoch(body as Parameters<typeof node.fforAbortEpoch>[0])
			),
		'POST /ffor/preimage': (body) =>
			success(
				node.fforAddPreimage(body as Parameters<typeof node.fforAddPreimage>[0])
			),
		'POST /ffor/witness/provision': async (body) =>
			success(
				await node.fforProvisionWitness(
					body as Parameters<typeof node.fforProvisionWitness>[0]
				)
			),
		'POST /ffor/issuer/offer': (body) =>
			success(
				node.fforIssuerOffer(body as Parameters<typeof node.fforIssuerOffer>[0])
			),
		'POST /ffor/issuer/provision': async (body) =>
			success(
				await node.fforProvisionIssuer(
					body as Parameters<typeof node.fforProvisionIssuer>[0]
				)
			),
		'POST /ffor/sync': (body) => {
			const { channelId } = body as { channelId?: string };
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			return success(node.fforSync(channelId));
		},
		'POST /ffor/recover': async (body) =>
			success(
				await node.fforRecover(body as Parameters<typeof node.fforRecover>[0])
			),
		'POST /ffor/enforce': (body) => {
			const { channelId, acceptStaleStateRisk } = body as {
				channelId?: string;
				acceptStaleStateRisk?: boolean;
			};
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			// Strict boolean, the rule /channel/forceclose uses: this route
			// publishes the same commitment, so a capsule-restored channel
			// needs the same acknowledgement (issue #908).
			const { ok, error, ...enforced } = node.fforEnforce(
				channelId,
				acceptStaleStateRisk === true
			);
			// The engine refuses in band; same code as /channel/forceclose.
			if (ok !== true)
				return failure(
					'FORCE_CLOSE_FAILED',
					String(error || 'Force close failed')
				);
			return success(enforced);
		},
		'POST /ffor/witness/close': async (body) => {
			const { channelId } = body as { channelId?: string };
			if (!channelId) return failure('INVALID_PARAMS', 'channelId required');
			return success(await node.fforCloseWitnesses(channelId));
		},
		'GET /ffor/witness/status': () => success(node.fforWitnessStatus()),
		'GET /ffor/issuer/status': () => success(node.fforIssuerStatus()),
		'GET /ffor/issuer/issued': async (body, query) => {
			const b = body as { channelId?: string; issuerNodeId?: string };
			const { ok, error, ...issued } = await node.fforIssuedSlots(
				query.get('channelId') || b.channelId,
				query.get('issuerNodeId') || b.issuerNodeId
			);
			// The issuer's ff_issuer_status_resp refusal, answered in band.
			if (ok !== true)
				return failure('FFOR_REFUSED', String(error || 'issuer refused'));
			return success(issued);
		},
		// Reverse swap provider (issue #737): terms and exposure, the ledger,
		// and an operator cancel of a swap nothing has moved for yet.
		'GET /swaps/status': () => success(node.getSwapsStatus()),
		'GET /swaps': (body, query) => {
			const id = query.get('id') || (body as { id?: string }).id;
			return success(node.listSwaps(id || undefined));
		},
		'POST /swaps/cancel': (body) => {
			const { id } = body as { id?: string };
			if (!id) return failure('INVALID_PARAMS', 'id required');
			// The engine answers a refusal in band; wrapped in success() it
			// would be the daemon's only 200 around a failure. A funded swap
			// is not cancellable: 409, and the CLI exits non-zero.
			const outcome = node.cancelSwap(id);
			if (!outcome.ok) {
				return failure(
					'SWAP_NOT_CANCELLABLE',
					outcome.reason ?? 'swap cannot be cancelled'
				);
			}
			return success({ id, cancelled: true });
		},
		'GET /recovery/status': () => success(node.getRecoverySurfaceStatus()),
		// The guardian this node serves to OTHER nodes (issue #699), and the
		// resolver that turns a beignet node's Lightning URI into a guardian
		// entry. Resolving adopts nothing: pinning a set is the operator's
		// explicit action, with the permanence named (#692).
		'GET /guardian/status': () => success(node.getGuardianHostSurfaceStatus()),
		// Rotate the guardian set (wire 5.9, issue #701): one member or all
		// three, on a confirmed writer, with the channels running throughout.
		// The set is immutable in the sense that only this verb moves it, and
		// the operator confirms because a stale device still running becomes
		// a fenced one the moment it sees the new generation.
		'POST /recovery/rotate-guardians': async (body) => {
			const { guardians, confirm } = body as {
				guardians?: Array<string | { guardianId: string; url: string }>;
				confirm?: boolean;
			};
			if (confirm !== true) {
				return failure(
					'INVALID_PARAMS',
					'Rotating the guardian set retires the current one for good; pass {"confirm": true} with the three new entries'
				);
			}
			if (!Array.isArray(guardians) || guardians.length === 0) {
				return failure(
					'INVALID_PARAMS',
					'guardians required: exactly three entries'
				);
			}
			return success(await node.rotateGuardians(guardians));
		},
		'POST /recovery/resolve-guardian': async (body) => {
			const { uri } = body as { uri?: string };
			if (typeof uri !== 'string' || uri.length === 0) {
				return failure('INVALID_PARAMS', 'uri required (<node id>@host:port)');
			}
			return success(await node.resolveGuardianUri(uri));
		},
		'POST /recovery/restore': async (body) => {
			// The epoch takeover permanently fences any still-running old
			// writer, so a bare POST must not trigger it by accident.
			const { confirm } = body as { confirm?: boolean };
			if (confirm !== true) {
				return failure(
					'INVALID_PARAMS',
					'Guardian restore permanently fences the previous writer; ' +
						'pass {"confirm": true} to proceed'
				);
			}
			return success(await node.restoreFromGuardians());
		},
		'POST /recovery/restore-capsule': async (body) => {
			// Peer-storage mode: restore from the Recovery Capsules storage
			// peers returned (spec 5.4). Local durability has no fencing, so
			// an old device still running would keep acting on the same
			// channels; a bare POST must not start that by accident.
			const { confirm, unfenced, omitAssetChannels } = body as {
				confirm?: boolean;
				unfenced?: boolean;
				omitAssetChannels?: boolean;
			};
			if (confirm !== true) {
				return failure(
					'INVALID_PARAMS',
					'Capsule restore replaces this database with the retrieved ' +
						'state and, at Tier 2, requires a daemon restart; pass ' +
						'{"confirm": true} to proceed'
				);
			}
			if (unfenced !== undefined && typeof unfenced !== 'boolean') {
				return failure('INVALID_PARAMS', 'unfenced must be a boolean');
			}
			if (
				omitAssetChannels !== undefined &&
				typeof omitAssetChannels !== 'boolean'
			) {
				return failure('INVALID_PARAMS', 'omitAssetChannels must be a boolean');
			}
			return success(
				await node.restoreFromCapsules({
					unfenced,
					...(omitAssetChannels !== undefined ? { omitAssetChannels } : {})
				})
			);
		},
		'POST /recovery/capsule-guardians': (body) => {
			// The one place a retrieved capsule's guardian credentials leave
			// the daemon (the status route redacts them): admin scope, and an
			// explicit confirm so a scripted status sweep cannot collect them.
			const { confirm } = body as { confirm?: boolean };
			if (confirm !== true) {
				return failure(
					'INVALID_PARAMS',
					'This returns the guardian set of the best retrieved capsule ' +
						'INCLUDING transport credentials; pass {"confirm": true} ' +
						'to proceed'
				);
			}
			return success(node.revealCapsuleGuardians());
		},

		// ── Webhooks ──
		'POST /webhooks/register': (body) => {
			const { url, events, secret, allowPrivateNetwork } = body as {
				url: string;
				events: string[];
				secret?: string;
				allowPrivateNetwork?: boolean;
			};
			if (!url || !events || !Array.isArray(events) || events.length === 0) {
				return failure('INVALID_PARAMS', 'url and events array required');
			}
			const refusal = webhookTargetRefusal(url, allowPrivateNetwork === true);
			if (refusal) throw refusal;
			return success(webhookManager.register(url, events, secret));
		},
		'DELETE /webhooks/unregister': (body) => {
			const { id } = body as { id: string };
			if (!id) return failure('INVALID_PARAMS', 'id required');
			const removed = webhookManager.unregister(id);
			if (!removed) return failure('NOT_FOUND', 'Webhook not found');
			return success({ unregistered: true });
		},
		'GET /webhooks': () => success(webhookManager.list()),

		// ── Porch links ──
		'GET /porch/links': () => success(node.getPorchLinks()),
		'POST /porch/links/create': (body) => {
			const { label } = body as { label?: unknown };
			if (label !== undefined && typeof label !== 'string') {
				return failure('INVALID_PARAMS', 'label must be a string');
			}
			return success(node.createPorchLink(label));
		},
		'POST /porch/links/revoke': (body) => {
			const { id } = body as { id?: unknown };
			if (typeof id !== 'string' || !id) {
				return failure('INVALID_PARAMS', 'id required');
			}
			return success(node.revokePorchLink(id));
		},

		// ── Payment Queue ──
		'POST /queue/add': (body) => {
			const { bolt11, priority, amountSats, maxFeeSats, metadata } = body as {
				bolt11: string;
				priority?: number;
				amountSats?: number;
				maxFeeSats?: number;
				metadata?: Record<string, string>;
			};
			if (!bolt11) return failure('INVALID_PARAMS', 'bolt11 required');
			return success(
				paymentQueue.enqueue(bolt11, priority, {
					amountSats,
					maxFeeSats,
					metadata
				})
			);
		},
		'GET /queue': () => success(paymentQueue.list()),
		'GET /queue/history': (_body, query) => {
			const limit = parseIntParam(query, 'limit', { min: 1 });
			const before = query.get('before') || undefined;
			return success(paymentQueue.history({ limit, before }));
		},
		'GET /queue/entry': (_body, query) => {
			const id = query.get('id');
			if (!id) return failure('INVALID_PARAMS', 'id required');
			const entry = paymentQueue.get(id);
			if (!entry) return failure('NOT_FOUND', 'Queued payment not found');
			return success(entry);
		},
		'POST /queue/cancel': (body) => {
			const { id } = body as { id: string };
			if (!id) return failure('INVALID_PARAMS', 'id required');
			const cancelled = paymentQueue.cancel(id);
			if (!cancelled)
				return failure(
					'NOT_FOUND',
					'Queued payment not found or already processing'
				);
			return success({ cancelled: true });
		},

		// ── Scoped API keys (admin-only) ──
		'GET /auth/keys': () => success({ keys: authenticator.listKeys() }),
		'POST /auth/keys/revoke': (body) => {
			const { name } = body as { name?: string };
			if (!name) return failure('INVALID_PARAMS', 'name required');
			const revoked = authenticator.revoke(name);
			if (!revoked)
				return failure(
					'NOT_FOUND',
					`No API key named "${name}" (the legacy apiToken has no name; remove it from the config and restart)`
				);
			return success({ revoked: name });
		},
		'POST /auth/keys/rotate': (body) => {
			const { name } = body as { name?: string };
			if (!name) return failure('INVALID_PARAMS', 'name required');
			const rotated = authenticator.rotate(name);
			if (!rotated)
				return failure(
					'NOT_FOUND',
					`No API key named "${name}" (the legacy apiToken has no name and cannot be rotated; change it in the config and restart)`
				);
			return success({
				...rotated,
				warning:
					'Store this key now: it is shown only once and cannot be retrieved again'
			});
		}
	};

	const routes = dispatchTable<RouteHandler>({
		...handlers,
		// DEPRECATED alias: the old name implied routing fee policy, but the
		// handler sets the commitment feerate. Kept for compatibility; remove in
		// a future major.
		'POST /channel/update-fee':
			handlers['POST /channel/update-commitment-feerate']
	});

	// Open event streams, each with the credential it authenticated as.
	const sseClients = new Map<http.ServerResponse, string>();
	// Unsettled long-poll waits, counted per credential.
	const parkedWaits = new Map<string, number>();
	// Node buffers every frame for a client that stops reading, so one that
	// has fallen too far behind is dropped instead of written to.
	const sseWrite = (client: http.ServerResponse, chunk: string): void => {
		if (client.destroyed) return;
		if (client.writableLength > SSE_MAX_BUFFERED_BYTES) {
			client.destroy();
			return;
		}
		client.write(chunk);
	};

	// Serialized once: the route needs no credential, and the spec is 155 kB.
	const openApiJson = Buffer.from(
		JSON.stringify(withExtensionOperations(getOpenApiSpec(), extensions))
	);

	const corsOrigin =
		opts.cors === true ? '*' : typeof opts.cors === 'string' ? opts.cors : null;

	// The Host check is skipped for a wildcard bind (only reachable without
	// auth under `insecure`): every name the machine answers to is the
	// operator's choice there, and there is no one address to hold it to.
	const skipHostGuard = isWildcardBindHost(host);
	const browserGuardRefusal = (
		req: http.IncomingMessage,
		allowedOrigin: string | null
	): { code: BeignetErrorCodeValue; message: string } | null => {
		const hasBody =
			req.headers['transfer-encoding'] !== undefined ||
			Number(req.headers['content-length']) > 0;
		if (hasBody && !isJsonContentType(req.headers['content-type'])) {
			return {
				code: 'UNSUPPORTED_MEDIA_TYPE',
				message: 'Request bodies must be sent as Content-Type: application/json'
			};
		}
		const origin = req.headers['origin'];
		if (allowedOrigin !== '*') {
			if (origin !== undefined) {
				if (allowedOrigin === null || origin !== allowedOrigin) {
					return {
						code: 'CROSS_SITE_REQUEST_REFUSED',
						message:
							"Cross-site browser requests are refused while authentication is off; configure apiToken or apiKeys, or set cors to this page's origin"
					};
				}
			} else if (req.headers['sec-fetch-site'] === 'cross-site') {
				return {
					code: 'CROSS_SITE_REQUEST_REFUSED',
					message:
						'Cross-site browser requests are refused while authentication is off; configure apiToken or apiKeys'
				};
			}
		}
		if (!skipHostGuard && !isAllowedHostHeader(req.headers['host'], host)) {
			return {
				code: 'HOST_NOT_ALLOWED',
				message:
					'The Host header must name the loopback address this daemon is bound on (localhost, 127.0.0.1 or [::1]) while authentication is off'
			};
		}
		return null;
	};

	// A fault the request pipeline did not classify: the detail goes to the
	// operator (stderr when no logger is configured, so a generic 500 stays
	// diagnosable), never to the client. Raw messages leak filesystem paths
	// and database layout.
	const reportFault = (context: string, err: unknown): void => {
		const detail =
			err instanceof Error ? err.stack ?? err.message : String(err);
		if (logger) {
			logger.error(`${context}: ${detail}`);
		} else {
			process.stderr.write(`[beignet-daemon] ${context}: ${detail}\n`);
		}
	};

	const handleRequest = async (
		req: http.IncomingMessage,
		res: http.ServerResponse
	): Promise<void> => {
		// Only the path and the query are read, so the target is parsed against
		// a constant base. The Host header is caller-controlled, and a value the
		// URL parser refuses ("a b", "[::1", "a:b:c") used to throw here, above
		// every try/catch, and Node's default for the unhandled rejection
		// terminated the process (issue #1003). A target the parser refuses on
		// its own ("//[") is answered as a malformed request instead.
		let parsedUrl: URL;
		try {
			parsedUrl = new URL(req.url || '/', 'http://localhost');
		} catch {
			res.setHeader('Content-Type', 'application/json');
			res.statusCode = 400;
			res.end(
				JSON.stringify(failure('INVALID_PARAMS', 'Malformed request target'))
			);
			return;
		}
		// API versioning: strip /v1/ prefix for backward compat
		let pathname = parsedUrl.pathname;
		if (pathname.startsWith('/v1/')) {
			pathname = pathname.slice(3); // '/v1/info' → '/info'
		}
		const query = parsedUrl.searchParams;
		const routeKey = `${req.method} ${pathname}`;
		res.setHeader('X-API-Version', '1');

		// ── CORS headers ──
		if (corsOrigin) {
			res.setHeader('Access-Control-Allow-Origin', corsOrigin);
			res.setHeader(
				'Access-Control-Allow-Methods',
				'GET, POST, DELETE, OPTIONS'
			);
			res.setHeader('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
		}

		// ── OPTIONS preflight ──
		if (req.method === 'OPTIONS') {
			res.statusCode = 204;
			res.end();
			return;
		}

		// ── Browser guards (issue #1005), only while authentication is off ──
		// Ahead of the rate limiter and the auth middleware, so a configured
		// credential costs this one branch and nothing else. They apply to
		// every route, the auth-exempt ones included: a plain client sends no
		// Origin and a loopback Host, and no foreign page has business with
		// /health. The wildcard-CORS case is an insecure opt-in (refused at
		// boot otherwise), where the operator asked for any page to be served.
		if (!authenticator.enabled) {
			const refusal = browserGuardRefusal(req, corsOrigin);
			if (refusal) {
				res.setHeader('Content-Type', 'application/json');
				res.statusCode = statusForErrorCode(refusal.code);
				res.end(JSON.stringify(failure(refusal.code, refusal.message)));
				return;
			}
		}

		// ── Rate limiting (opt-in) ──
		// Runs before every auth check (including the SSE endpoint's) so
		// failed authentication attempts count against the bucket; keyed on
		// the peer address because the Authorization header is
		// caller-controlled and varying it would mint a fresh bucket per
		// guess. X-Forwarded-For is honored only from configured
		// trustedProxies; otherwise a proxy's clients share its bucket.
		// Auth-exempt routes count too: they are the ones anyone can call.
		const authExempt =
			AUTH_EXEMPT_ROUTES.has(routeKey) ||
			(routeKey === 'GET /metrics' && opts.metricsPublic === true);
		if (rateLimiter) {
			const clientKey = clientKeyForRequest(
				req.socket.remoteAddress,
				req.headers['x-forwarded-for'],
				opts.rateLimit?.trustedProxies
			);
			if (!rateLimiter.isAllowed(clientKey)) {
				res.setHeader('Content-Type', 'application/json');
				res.statusCode = 429;
				res.end(JSON.stringify(failure('RATE_LIMITED', 'Too many requests')));
				return;
			}
		}

		// ── SSE endpoint ──
		if (routeKey === 'GET /events') {
			let streamKey = 'unauthenticated';
			if (authenticator.enabled) {
				const auth = authenticator.authenticate(req.headers['authorization']);
				if (!auth.ok) {
					res.setHeader('Content-Type', 'application/json');
					res.statusCode = 401;
					res.end(
						JSON.stringify(
							failure('UNAUTHORIZED', 'Invalid or missing Authorization header')
						)
					);
					return;
				}
				if (!scopesAllowRoute(auth.scopes, routeKey)) {
					res.setHeader('Content-Type', 'application/json');
					res.statusCode = 403;
					res.end(
						JSON.stringify(
							failure(
								'FORBIDDEN',
								insufficientScopeMessage(auth, getRouteScopes(routeKey))
							)
						)
					);
					return;
				}
				streamKey = auth.keyName === null ? 'apiToken' : `key:${auth.keyName}`;
			}
			const sameKey = [...sseClients.values()].filter(
				(key) => key === streamKey
			).length;
			if (
				sseClients.size >= SSE_MAX_CLIENTS ||
				sameKey >= SSE_MAX_CLIENTS_PER_KEY
			) {
				res.setHeader('Content-Type', 'application/json');
				res.statusCode = 429;
				res.end(
					JSON.stringify(
						failure(
							'RATE_LIMITED',
							`Too many open event streams (at most ${SSE_MAX_CLIENTS_PER_KEY} per credential, ${SSE_MAX_CLIENTS} in all)`
						)
					)
				);
				return;
			}
			const sseHeaders: Record<string, string> = {
				'Content-Type': 'text/event-stream',
				'Cache-Control': 'no-cache',
				Connection: 'keep-alive'
			};
			if (corsOrigin) {
				sseHeaders['Access-Control-Allow-Origin'] = corsOrigin;
				sseHeaders['Access-Control-Allow-Methods'] =
					'GET, POST, DELETE, OPTIONS';
				sseHeaders['Access-Control-Allow-Headers'] = CORS_ALLOW_HEADERS;
			}
			res.writeHead(200, sseHeaders);
			// SSE comment line: parsers ignore it; flushes headers to the client
			// immediately instead of buffering until the first event/keepalive.
			res.write(': connected\n\n');
			sseClients.set(res, streamKey);
			// Send keepalive every 30s to prevent proxy timeouts
			const keepalive = setInterval(() => {
				sseWrite(res, ': keepalive\n\n');
			}, 30_000);
			req.on('close', () => {
				clearInterval(keepalive);
				sseClients.delete(res);
			});
			return;
		}

		res.setHeader('Content-Type', 'application/json');

		// ── Auth middleware ──
		// 401 for a bad/absent key, 403 for a valid key without the required
		// scope. A route not in ROUTES (src/cli/routes.ts) fails closed to
		// admin-only.
		let credential = 'unauthenticated';
		if (authenticator.enabled && !authExempt) {
			const auth = authenticator.authenticate(req.headers['authorization']);
			if (!auth.ok) {
				res.statusCode = 401;
				res.end(
					JSON.stringify(
						failure('UNAUTHORIZED', 'Invalid or missing Authorization header')
					)
				);
				return;
			}
			if (!scopesAllow(auth.scopes, routeKey)) {
				res.statusCode = 403;
				res.end(
					JSON.stringify(
						failure(
							'FORBIDDEN',
							insufficientScopeMessage(auth, acceptedScopes(routeKey))
						)
					)
				);
				return;
			}
			credential = auth.keyName === null ? 'apiToken' : `key:${auth.keyName}`;
		}

		// ── Restore-pending hold (docs/RECOVERY-PROTOCOL.md section 8) ──
		// A daemon booted against a fresh database whose recovery namespace
		// the guardian set holds has no node underneath it yet: only the
		// recovery surface (plus SSE above, stop and the spec) can answer.
		// Everything else, /health included, refuses with a code that says
		// exactly what to do; health checks reading 503 as not-ready is the
		// truthful answer for a node awaiting its state.
		if (node.restorePending && !RESTORE_PENDING_ROUTES.has(routeKey)) {
			endWithResult(
				res,
				failure(
					'NODE_RESTORE_PENDING',
					'This daemon is holding for a guardian restore: the database ' +
						'is fresh and the guardian set holds its namespace. Run the ' +
						'admin-scoped restore under /recovery, or check its status ' +
						'route.'
				)
			);
			return;
		}
		if (node.resuming && !RESTART_REQUIRED_ROUTES.has(routeKey)) {
			// The automatic capsule restore is rebuilding the node in-process
			// (issue #690): a short window with no node underneath, held the
			// way the guardian restore holds its deferred construction.
			endWithResult(
				res,
				failure(
					'NODE_RESTORE_PENDING',
					'A capsule restore is rebuilding this node on the restored ' +
						'database; retry shortly (the status route under /recovery ' +
						'reports the restore).'
				)
			);
			return;
		}
		if (node.restartRequired && !RESTART_REQUIRED_ROUTES.has(routeKey)) {
			endWithResult(
				res,
				failure(
					'NODE_RESTART_REQUIRED',
					'A capsule restore replaced this database; restart the daemon ' +
						'to run on the restored state (the status route under ' +
						'/recovery reports the restore).'
				)
			);
			return;
		}

		// ── Prometheus metrics endpoint (text/plain) ──
		// Sits behind the auth middleware: it reports balances, channel and
		// peer counts, which are finances, not liveness (metricsPublic opts
		// back into the old unauthenticated behavior).
		if (routeKey === 'GET /metrics') {
			res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
			res.end(
				node.getMetrics() + webhookMetrics(webhookManager.deliveryStats())
			);
			return;
		}

		if (routeKey === 'GET /openapi.json') {
			res.setHeader('Content-Length', openApiJson.length);
			res.end(openApiJson);
			return;
		}

		// Handle /stop specially — graceful shutdown
		if (req.method === 'POST' && pathname === '/stop') {
			const stopBody = await parseBody(req).catch(() => ({}));
			const drainRequested =
				(stopBody as Record<string, unknown>).drain === true;
			const drainTimeoutMs =
				typeof (stopBody as Record<string, unknown>).drainTimeoutMs === 'number'
					? ((stopBody as Record<string, unknown>).drainTimeoutMs as number)
					: 60_000;

			// #2187 Step 6d (1.4 with v1.1 SHOULD-1): the last poll's answer
			// says whether the wait ended at its timeout, and `held` which
			// channels of the private splice profile still held it.
			let pending = false;
			if (drainRequested) {
				node.setDraining(true);
				// Poll for pending payments to settle
				const drainStart = Date.now();
				pending = node.hasPendingPayments();
				while (pending && Date.now() - drainStart < drainTimeoutMs) {
					await new Promise((r) => setTimeout(r, 2000));
					pending = node.hasPendingPayments();
				}
			}
			res.end(
				JSON.stringify(
					success(
						drainRequested
							? {
									stopped: true,
									drained: true,
									timedOut: pending,
									held: node.drainHolds()
							  }
							: { stopped: true, drained: false }
					)
				)
			);
			await stop();
			return;
		}

		// A route of a host extension (docs/EXTENSIONS.md) runs through the
		// same parking, body parsing, idempotency and error mapping as the
		// daemon's own. Its handler is looked up per request: an in-process
		// rebuild attaches the extension again, and one that is not running
		// answers EXTENSION_UNAVAILABLE.
		const extensionRoute = extensionRoutes.get(routeKey);
		const idempotentRoute =
			IDEMPOTENT_ROUTES.has(routeKey) ||
			extensionRoute?.route.idempotent === true;
		const handler: RouteHandler | undefined = extensionRoute
			? async (requestBody): Promise<unknown> => {
					const { extension, route } = extensionRoute;
					const extensionHost = node.extensionHost;
					if (!extensionHost) {
						throw new BeignetError(
							'EXTENSION_UNAVAILABLE',
							`Extension "${extension.id}" is not loaded`
						);
					}
					const run = extensionHost.handler(
						extension.id,
						`${route.method} ${route.path}`
					);
					const key = req.headers['x-idempotency-key'];
					let result: unknown;
					try {
						result = await run({
							body: requestBody as Record<string, unknown>,
							query,
							...(route.idempotent && typeof key === 'string'
								? { idempotencyKey: key }
								: {})
						});
					} catch (err: unknown) {
						throw new ExtensionHandlerThrow(err);
					}
					return success(result ?? null);
			  }
			: routes.get(routeKey);
		if (!handler) {
			res.statusCode = 404;
			res.end(JSON.stringify(failure('NOT_FOUND', `No route: ${routeKey}`)));
			return;
		}

		// Held until the node settles the wait, not until the client hangs up:
		// the timer and listeners outlive a dropped socket.
		const waitKey = WAIT_ROUTES.has(routeKey) ? credential : undefined;
		if (waitKey !== undefined) {
			const parked = parkedWaits.get(waitKey) ?? 0;
			if (parked >= WAIT_MAX_PER_KEY) {
				endWithResult(
					res,
					failure(
						'RATE_LIMITED',
						`Too many open wait requests (at most ${WAIT_MAX_PER_KEY} per credential)`
					)
				);
				return;
			}
			parkedWaits.set(waitKey, parked + 1);
		}

		try {
			const body = await parseBody(req, extensionRoute?.route.maxBodyBytes);

			// ── Idempotency key support ──
			const idempotencyKey = req.headers['x-idempotency-key'] as
				| string
				| undefined;
			// A key the route would drop leaves the caller believing a retry is
			// safe when it is not, so refuse before the handler runs. GET and
			// DELETE are idempotent by method, where a key misleads no one.
			if (idempotencyKey && req.method === 'POST' && !idempotentRoute) {
				endWithResult(
					res,
					failure(
						'INVALID_PARAMS',
						`${routeKey} does not honour X-Idempotency-Key; nothing was ` +
							'run. Resend without the header.'
					)
				);
				return;
			}
			if (idempotencyKey && idempotentRoute) {
				const cacheKey = `${routeKey}:${idempotencyKey}`;
				// A digest, so a stored timeout marker stays small whatever the body.
				const bodyHash = createHash('sha256')
					.update(JSON.stringify(body))
					.digest('hex');
				const cached = idempotencyCache.get(cacheKey);
				if (cached) {
					if (cached.bodyHash !== bodyHash) {
						endIdempotencyConflict(res);
						return;
					}
					if (cached.paymentHash === undefined) {
						endWithResult(res, cached.response);
						return;
					}
					// The marker stays after a settled answer: a response cached in
					// its place would not survive a restart, and the retry after
					// one would pay again.
					const replay = timedOutPaymentReplay(cached.paymentHash);
					if (replay !== null) {
						endWithResult(res, replay);
						return;
					}
					// The first attempt can no longer settle, so this one runs.
					idempotencyCache.delete(cacheKey);
					saveTimeoutMarkers();
				}
				const inFlight = idempotencyInFlight.get(cacheKey);
				if (inFlight) {
					if (inFlight.bodyHash !== bodyHash) {
						endIdempotencyConflict(res);
						return;
					}
					// Every waiter answers with the one result; a rejection
					// reaches this caller's catch below exactly as the owner's.
					endWithResult(res, await inFlight.promise);
					return;
				}
				const onPaymentHash = (paymentHash: string): void => {
					inFlightPaymentMarkers.set(cacheKey, {
						bodyHash,
						expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
						paymentHash
					});
					// Unstored, a crash from here lets the retry pay again.
					if (!saveTimeoutMarkers()) {
						inFlightPaymentMarkers.delete(cacheKey);
						throw new BeignetError(
							'NOT_PERSISTED',
							'Could not store the payment before sending it; nothing was sent'
						);
					}
				};
				// Wrapped so a synchronous throw rejects the shared promise
				// instead of escaping before the reservation is released.
				const pending = (async (): Promise<unknown> =>
					handler(body, query, onPaymentHash))();
				idempotencyInFlight.set(cacheKey, { bodyHash, promise: pending });
				let result: unknown;
				let markersChanged = false;
				try {
					result = await pending;
				} catch (err: unknown) {
					// A thrown error is not cached, but an offer payment's or a
					// keysend's timeout can leave an HTLC out that still
					// settles, and a rerun would pay under a fresh hash (a new
					// invoice, a new preimage) that the engine cannot tie to
					// the first. A retried /invoice/pay meets the engine's
					// duplicate refusal on its own hash instead.
					if (
						(routeKey === 'POST /offer/pay' || routeKey === 'POST /keysend') &&
						err instanceof BeignetError &&
						err.code === 'PAYMENT_TIMEOUT' &&
						err.paymentHash !== undefined
					) {
						idempotencyCache.set(cacheKey, {
							response: undefined,
							bodyHash,
							expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
							paymentHash: err.paymentHash
						});
						markersChanged = true;
					}
					throw err;
				} finally {
					idempotencyInFlight.delete(cacheKey);
					if (inFlightPaymentMarkers.delete(cacheKey)) markersChanged = true;
					if (markersChanged) saveTimeoutMarkers();
				}
				idempotencyCache.set(cacheKey, {
					response: result,
					bodyHash: bodyHash,
					expiresAt: Date.now() + IDEMPOTENCY_TTL_MS
				});
				endWithResult(res, result);
				return;
			}

			const result = await handler(body, query);
			endWithResult(res, result);
		} catch (err: unknown) {
			if (err instanceof ExtensionHandlerThrow && extensionRoute) {
				// What the extension's handler threw, and nothing else: the
				// daemon's own handlers and its own refusals on an extension's
				// route (the body, the hold, an extension that is not running)
				// take the arms below.
				const refusal = extensionRefusal(err.thrown);
				if (refusal) {
					res.statusCode = refusal.status;
					res.end(extensionFailureJson(extensionRoute.extension.id, refusal));
				} else {
					// A fault, whatever its class. A BeignetError from inside an
					// extension would otherwise answer with its message, which
					// may hold a path or a key the caller must not see.
					reportFault(`Unhandled error on ${routeKey}`, err.thrown);
					res.statusCode = 500;
					res.end(
						JSON.stringify(failure('INTERNAL_ERROR', 'Internal server error'))
					);
				}
			} else if (err instanceof BeignetError) {
				res.statusCode = statusForFailure(err.code, err.failureCode);
				// toJSON carries failureCode, which the caller needs to tell a
				// permanent BOLT 4 failure from one worth retrying.
				res.end(JSON.stringify({ ok: false, error: err.toJSON() }));
			} else {
				// Unknown throw: log the detail server-side and answer with a
				// generic message. HTTP 200 on errors blinds every proxy and
				// health check in front of the daemon.
				reportFault(`Unhandled error on ${routeKey}`, err);
				res.statusCode = 500;
				res.end(
					JSON.stringify(failure('INTERNAL_ERROR', 'Internal server error'))
				);
			}
		} finally {
			if (waitKey !== undefined) {
				const left = (parkedWaits.get(waitKey) ?? 1) - 1;
				if (left > 0) parkedWaits.set(waitKey, left);
				else parkedWaits.delete(waitKey);
			}
		}
	};

	// Nothing may reject out of a request: an escaped rejection reaches
	// Node's default handler, which terminates the process, so one request
	// would take the node down (issue #1003). The routes' own catch above
	// classifies their errors; this covers the prologue, the SSE, metrics and
	// stop arms, and anything a later change puts outside that catch.
	const requestHandler = async (
		req: http.IncomingMessage,
		res: http.ServerResponse
	): Promise<void> => {
		try {
			await handleRequest(req, res);
		} catch (err: unknown) {
			reportFault(`Unhandled error on ${req.method} ${req.url ?? ''}`, err);
			try {
				if (!res.headersSent) {
					res.setHeader('Content-Type', 'application/json');
					res.statusCode = 500;
					res.end(
						JSON.stringify(failure('INTERNAL_ERROR', 'Internal server error'))
					);
				} else if (!res.writableEnded) {
					// The status is already on the wire; end the body so the
					// socket does not hang open.
					res.end();
				}
			} catch {
				// The socket is gone; there is nothing left to answer.
			}
		}
	};

	// Create server (HTTP or HTTPS)
	let server: http.Server;
	if (opts.tlsCert && opts.tlsKey) {
		const tlsOptions = {
			cert: fs.readFileSync(opts.tlsCert),
			key: fs.readFileSync(opts.tlsKey)
		};
		server = https.createServer(tlsOptions, (req, res) => {
			// Unreachable while requestHandler catches everything; kept so a
			// regression there still cannot escape to the process.
			requestHandler(req, res).catch((err: unknown) =>
				reportFault('Request handler rejected', err)
			);
		});
	} else {
		server = http.createServer((req, res) => {
			requestHandler(req, res).catch((err: unknown) =>
				reportFault('Request handler rejected', err)
			);
		});
	}
	server.maxConnections = HTTP_MAX_CONNECTIONS;
	server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
	server.requestTimeout = HTTP_REQUEST_TIMEOUT_MS;
	server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;

	// The one teardown path for a successful boot, shared by the POST /stop
	// route and whatever handle the caller keeps (the CLI's signal handler).
	// The in-flight promise is memoized so a second caller (a signal during
	// /stop) waits for the SAME teardown instead of resolving early and
	// letting the process exit before it finishes. Webhook registrations are
	// deliberately left alone: they persist across restarts by contract.
	// Deliveries still queued or in flight once the node is down are dropped.
	let stopping: Promise<void> | null = null;
	const stop = (timeoutMs = 30_000): Promise<void> => {
		stopping ??= (async (): Promise<void> => {
			// The database stays open while the wallet stops (issue #958); a
			// queued payment dispatched against the stopped node would persist
			// 'failed' there instead of staying queued for the next start.
			paymentQueue.stop();
			paymentQueue.removeAllListeners();
			await node.gracefulShutdown(timeoutMs).catch(() => node.destroy());
			await webhookManager.stop();
			if (rateLimiter) rateLimiter.destroy();
			clearInterval(idempotencyCleanupTimer);
			// SSE responses hold their sockets open indefinitely; destroy them
			// so the server can actually finish closing. destroy() fires each
			// request's close handler, which clears its keepalive interval.
			for (const client of sseClients.keys()) {
				client.destroy();
			}
			sseClients.clear();
			server.close();
		})();
		return stopping;
	};

	// Wire up SSE events from BeignetNode (already JSON-safe types)
	const sseEvents = getRelayedEvents(opts.htlcEvents);
	for (const eventName of sseEvents) {
		node.on(eventName, (data: unknown) => {
			if (sseClients.size === 0) return;
			const message = formatSseFrame(eventName, data);
			for (const client of sseClients.keys()) {
				sseWrite(client, message);
			}
		});
	}

	// Wire up webhook dispatch for the same events
	for (const eventName of sseEvents) {
		node.on(eventName, (data: unknown) => {
			webhookManager.dispatch(eventName, data);
		});
	}

	// Events of host extensions, named `<id>:<event>`, go to the same
	// subscribers. The host outlives a rebuild, so this is wired once.
	node.extensionHost?.onEvent((eventName, data) => {
		webhookManager.dispatch(eventName, data);
		if (sseClients.size === 0) return;
		const message = formatSseFrame(eventName, data);
		for (const client of sseClients.keys()) {
			sseWrite(client, message);
		}
	});

	return new Promise((resolve, reject) => {
		server.on('error', reject);
		server.listen(port, host, () => {
			logger?.info(`Daemon listening on ${host}:${port}`);
			if (!authenticator.enabled) logger?.warn(AUTH_OFF_WARNING);
			// A Node.js release without the October 21, 2026 security fixes
			// (issue #1773). Warn and keep running: the operator owns the
			// runtime, and refusing to start would take the node offline.
			const nodeWarning = unpatchedNodeWarning(process.versions.node);
			if (nodeWarning) logger?.warn(nodeWarning);
			// The queue's start (once the node can pay, issue #967) and its
			// poke on channel:usable were wired when the node built it above;
			// stop() halts the queue first, so a start that comes after it
			// does nothing (issue #978).
			resolve({ server, node, stop, logger });
		});
	});
}
