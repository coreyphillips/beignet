/**
 * CLI config file management.
 * Reads/writes ~/.beignet/config.json and manages daemon PID files.
 */

import { irohBooleanEnv, irohRelaysEnv } from './iroh-config';
import {
	porchProxyEnv,
	porchRelaysEnv,
	porchStandbysEnv,
	porchViaEnv
} from './porch-config';
import {
	electrumTlsFingerprintsEnv,
	electrumTlsVerifyEnv
} from './electrum-tls-config';
import * as fs from 'fs';
import * as path from 'path';
import type { BeignetConfig } from './types';
import type { TLogLevel } from '../logger';
import {
	ensurePrivateDir,
	SECRET_DIR_MODE,
	SECRET_FILE_MODE,
	tightenMode,
	writeFileAtomic
} from './fs-utils';

const LOG_LEVELS: TLogLevel[] = ['debug', 'info', 'warn', 'error', 'silent'];

function parseLogLevel(value?: string): TLogLevel | undefined {
	return LOG_LEVELS.includes(value as TLogLevel)
		? (value as TLogLevel)
		: undefined;
}

/** '1'/'true' traces every peer, a comma list traces those pubkeys. */
export function parseWireTrace(value?: string): boolean | string[] | undefined {
	const trimmed = value?.trim();
	if (!trimmed || trimmed === '0' || trimmed.toLowerCase() === 'false') {
		return undefined;
	}
	if (trimmed === '1' || trimmed.toLowerCase() === 'true') return true;
	const pubkeys = trimmed
		.split(',')
		.map((p) => p.trim().toLowerCase())
		.filter((p) => p.length > 0);
	return pubkeys.length > 0 ? pubkeys : undefined;
}

/**
 * Resolved on every call, never frozen at module load. These paths follow HOME,
 * and HOME is not a constant: the CLI tests redirect it per-test to keep their
 * writes inside a temp dir. A module-level `const` captured the value at import
 * time, so those redirects were silently ignored and saveConfig() wrote the
 * developer's real ~/.beignet/config.json instead (issue #604). It also made
 * every test that touches config contend on one file outside the repo, which is
 * a cross-process race the moment test:cli runs with --parallel.
 */
function beignetDir(): string {
	return path.join(
		process.env.HOME || process.env.USERPROFILE || '.',
		'.beignet'
	);
}

function configPath(): string {
	return path.join(beignetDir(), 'config.json');
}

function pidPath(): string {
	return path.join(beignetDir(), 'daemon.pid');
}

/**
 * Paths whose chmod already failed this process, so a filesystem that keeps
 * refusing it (read-only, or one without permission bits) warns once rather
 * than on every command that reads the config.
 */
const modeWarningsPrinted = new Set<string>();

/**
 * Owner-only permissions on the config file and its directory, checked on
 * every read and after every write (issue #1004). The file holds the mnemonic
 * and the API token; one written by a release before this was 0644 under the
 * usual umask, readable by every other account on the host, and neither
 * mkdir nor writeFileSync changes the bits of something that already exists.
 * One line on stderr names each path tightened, or warns when the chmod was
 * refused, so an operator watching the file knows what happened to it.
 */
function tightenConfigPermissions(): void {
	const targets: Array<[string, number]> = [
		[beignetDir(), SECRET_DIR_MODE],
		[configPath(), SECRET_FILE_MODE]
	];
	for (const [target, mode] of targets) {
		const result = tightenMode(target, mode);
		if (result.previous === undefined) continue;
		const was = result.previous.toString(8).padStart(4, '0');
		const now = mode.toString(8).padStart(4, '0');
		if (result.changed) {
			process.stderr.write(
				`beignet: tightened permissions on ${target} (was ${was}, now ${now})\n`
			);
		} else if (result.error && !modeWarningsPrinted.has(target)) {
			modeWarningsPrinted.add(target);
			process.stderr.write(
				`beignet: warning: could not tighten permissions on ${target} (mode ${was}, other accounts may read it): ${result.error.message}\n`
			);
		}
	}
}

export function loadConfig(strict = false): BeignetConfig {
	tightenConfigPermissions();
	try {
		const raw = fs.readFileSync(configPath(), 'utf-8');
		const config = JSON.parse(raw);
		if (
			strict &&
			(!config || typeof config !== 'object' || Array.isArray(config))
		)
			throw new Error('Invalid wallet configuration');
		return config as BeignetConfig;
	} catch (error) {
		if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT')
			throw new Error('Cannot read the existing wallet configuration');
		return {};
	}
}

export function saveConfig(config: BeignetConfig): void {
	// Owner-only directory and file (issue #1004): the file carries the
	// mnemonic. The check afterwards only speaks up when a chmod was refused.
	ensurePrivateDir(beignetDir());
	writeFileAtomic(configPath(), JSON.stringify(config, null, 2) + '\n');
	tightenConfigPermissions();
}

/**
 * BEIGNET_API_KEYS: JSON array of { name, key, scopes } for scoped API keys.
 * Malformed JSON is ignored here (treated as unset); scope/name validation
 * happens in the daemon's ApiKeyAuthenticator at startup.
 */
function parseApiKeysEnv(): BeignetConfig['apiKeys'] {
	const raw = process.env.BEIGNET_API_KEYS;
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed)
			? (parsed as BeignetConfig['apiKeys'])
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * An env value that must be a COMPLETE base-10 integer.
 *
 * parseInt stops at the first character it cannot use, so it reads '0.5' as 0
 * and '10m' as 10: for a timer that silently disables a protection whose 0
 * means off or turns ten minutes into ten milliseconds, and for a fee it
 * advertises a policy the operator never wrote. Anything that is not wholly an
 * integer becomes NaN here instead, which the daemon's range check refuses at
 * startup with a message naming the variable, matching what the docs promise.
 * Absent or empty stays undefined so the config file still gets its turn.
 */
function integerEnv(raw: string | undefined): number | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	return /^[+-]?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

// Refuse malformed funding policy before starting a provider.
function receiveFundingEnv(): BeignetConfig['fforReceiveFunding'] {
	const raw = process.env.BEIGNET_FFOR_RECEIVE_FUNDING;
	if (!raw) return undefined;
	let value;
	try {
		value = JSON.parse(raw);
	} catch {
		throw new Error('BEIGNET_FFOR_RECEIVE_FUNDING must be valid JSON');
	}
	if (
		!value ||
		typeof value !== 'object' ||
		Array.isArray(value) ||
		typeof value.enabled !== 'boolean'
	)
		throw new Error(
			'BEIGNET_FFOR_RECEIVE_FUNDING must contain an enabled boolean'
		);
	for (const key of [
		'maxChannels',
		'maxChannelsPerPeer',
		'maxChannelSats',
		'maxTotalSats'
	]) {
		if (value.enabled && (!Number.isSafeInteger(value[key]) || value[key] <= 0))
			throw new Error(`BEIGNET_FFOR_RECEIVE_FUNDING.${key} must be positive`);
	}
	return value;
}

/**
 * BEIGNET_LEASE_RATES: a JSON object with the five option_will_fund
 * lease_rates fields (issue #532 workstream 1B). Same fail-closed contract as
 * integerEnv, extended to an object: absent or empty stays undefined (config
 * file's turn), while malformed JSON, a non-object, or a missing/non-numeric
 * field surfaces as NaN in that field so the daemon's leaseRatesRefusal check
 * refuses startup naming the variable. Never the parseApiKeysEnv treat-as-
 * unset direction: a seller policy that is set but unreadable must not
 * silently become "never sell". Field ranges are enforced by
 * leaseRatesRefusal in beignet-node.ts, which owns the field-to-width table.
 */
function leaseRatesEnv(raw: string | undefined): BeignetConfig['leaseRates'] {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		parsed = undefined;
	}
	const obj = (
		typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
			? parsed
			: {}
	) as Record<string, unknown>;
	const field = (name: string): number => {
		const v = obj[name];
		return typeof v === 'number' ? v : Number.NaN;
	};
	return {
		fundingWeightWitness: field('fundingWeightWitness'),
		leaseFeeBasis: field('leaseFeeBasis'),
		leaseFeeBaseSat: field('leaseFeeBaseSat'),
		channelFeeMaxBaseMsat: field('channelFeeMaxBaseMsat'),
		channelFeeMaxProportionalThousandths: field(
			'channelFeeMaxProportionalThousandths'
		)
	};
}

/**
 * BEIGNET_JIT_RECEIVE / _FLAT_FEE_SAT / _FEE_PPM / _MAX_FLAT_FEE_SAT /
 * _MAX_FEE_PPM / _MAX_CLIENT_FUNDING_SAT / _MAX_CONCURRENT_FUNDINGS /
 * _MAX_TOTAL_FUNDING_SAT, assembled into one config block. A variable that is not set
 * leaves its field out rather than writing an undefined, so mergeJitReceive
 * can let the config file answer for that field alone.
 *
 * `enabled` is the autoReconnect rule (exact 'true'/'false', anything else
 * ignored): the safe direction for this switch is OFF, because it decides
 * whether this node fronts channel funding with its own coins for peers. The
 * fork's `=== 'true'` made BEIGNET_JIT_RECEIVE=1 read as an explicit false,
 * which is the same result by accident rather than by rule. The fee fields go
 * through integerEnv, so a partly numeric one surfaces as NaN and refuses
 * startup naming the variable instead of advertising a price nobody wrote.
 */
function jitReceiveEnv(): BeignetConfig['jitReceive'] {
	const enabledRaw = process.env.BEIGNET_JIT_RECEIVE?.trim();
	const enabled =
		enabledRaw === 'true' ? true : enabledRaw === 'false' ? false : undefined;
	const flatFeeSat = integerEnv(process.env.BEIGNET_JIT_FLAT_FEE_SAT);
	const feePpm = integerEnv(process.env.BEIGNET_JIT_FEE_PPM);
	const maxFlatFeeSat = integerEnv(process.env.BEIGNET_JIT_MAX_FLAT_FEE_SAT);
	const maxFeePpm = integerEnv(process.env.BEIGNET_JIT_MAX_FEE_PPM);
	// The LSP role's exposure caps (issue #665). Without a daemon surface the
	// role ran on the library defaults, which an operator could neither see
	// nor change: up to maxConcurrentFundings x maxClientFundingSats of this
	// node's coins committed to strangers' channels at any instant.
	const maxClientFundingSats = integerEnv(
		process.env.BEIGNET_JIT_MAX_CLIENT_FUNDING_SAT
	);
	const maxConcurrentFundings = integerEnv(
		process.env.BEIGNET_JIT_MAX_CONCURRENT_FUNDINGS
	);
	const maxTotalFundingSats = integerEnv(
		process.env.BEIGNET_JIT_MAX_TOTAL_FUNDING_SAT
	);
	if (
		enabled === undefined &&
		flatFeeSat === undefined &&
		feePpm === undefined &&
		maxFlatFeeSat === undefined &&
		maxFeePpm === undefined &&
		maxClientFundingSats === undefined &&
		maxConcurrentFundings === undefined &&
		maxTotalFundingSats === undefined
	) {
		return undefined;
	}
	return {
		...(enabled !== undefined ? { enabled } : {}),
		...(flatFeeSat !== undefined ? { flatFeeSat } : {}),
		...(feePpm !== undefined ? { feePpm } : {}),
		...(maxFlatFeeSat !== undefined ? { maxFlatFeeSat } : {}),
		...(maxFeePpm !== undefined ? { maxFeePpm } : {}),
		...(maxClientFundingSats !== undefined ? { maxClientFundingSats } : {}),
		...(maxConcurrentFundings !== undefined ? { maxConcurrentFundings } : {}),
		...(maxTotalFundingSats !== undefined ? { maxTotalFundingSats } : {})
	};
}

/**
 * The reverse swap provider's switch and terms (issue #737). Same rule as the
 * JIT trio: exact 'true'/'false' for the switch, integerEnv for the numbers
 * so a partly numeric value refuses startup rather than quietly pricing.
 */
function swapsEnv(): BeignetConfig['swaps'] {
	const enabledRaw = process.env.BEIGNET_SWAPS?.trim();
	const enabled =
		enabledRaw === 'true' ? true : enabledRaw === 'false' ? false : undefined;
	const submarineRaw = process.env.BEIGNET_SWAP_SUBMARINE?.trim();
	const fields = {
		enabled,
		flatFeeSat: integerEnv(process.env.BEIGNET_SWAP_FLAT_FEE_SAT),
		feePpm: integerEnv(process.env.BEIGNET_SWAP_FEE_PPM),
		minSat: integerEnv(process.env.BEIGNET_SWAP_MIN_SAT),
		maxSat: integerEnv(process.env.BEIGNET_SWAP_MAX_SAT),
		maxExposureSat: integerEnv(process.env.BEIGNET_SWAP_MAX_EXPOSURE_SAT),
		maxConcurrent: integerEnv(process.env.BEIGNET_SWAP_MAX_CONCURRENT),
		refundDeltaBlocks: integerEnv(process.env.BEIGNET_SWAP_REFUND_DELTA_BLOCKS),
		fundingConfs: integerEnv(process.env.BEIGNET_SWAP_FUNDING_CONFS),
		resolutionConfs: integerEnv(process.env.BEIGNET_SWAP_RESOLUTION_CONFS),
		// The submarine direction (issue #743), off unless exactly 'true'.
		submarine:
			submarineRaw === 'true'
				? true
				: submarineRaw === 'false'
				? false
				: undefined,
		claimSafetyBlocks: integerEnv(process.env.BEIGNET_SWAP_CLAIM_SAFETY_BLOCKS),
		paymentMaxFeePpm: integerEnv(process.env.BEIGNET_SWAP_PAYMENT_MAX_FEE_PPM),
		claimBumpIntervalBlocks: integerEnv(
			process.env.BEIGNET_SWAP_CLAIM_BUMP_INTERVAL_BLOCKS
		),
		submarineRefundDeltaBlocks: integerEnv(
			process.env.BEIGNET_SWAP_SUBMARINE_REFUND_DELTA_BLOCKS
		)
	};
	if (Object.values(fields).every((v) => v === undefined)) return undefined;
	return Object.fromEntries(
		Object.entries(fields).filter(([, v]) => v !== undefined)
	) as BeignetConfig['swaps'];
}

/** Merge the swaps block FIELD BY FIELD, cliFlag ?? env ?? file. */
function mergeSwaps(
	cli: BeignetConfig['swaps'],
	env: BeignetConfig['swaps'],
	file: BeignetConfig['swaps']
): BeignetConfig['swaps'] {
	if (!cli && !env && !file) return undefined;
	const keys = [
		'enabled',
		'flatFeeSat',
		'feePpm',
		'minSat',
		'maxSat',
		'maxExposureSat',
		'maxConcurrent',
		'refundDeltaBlocks',
		'fundingConfs',
		'resolutionConfs',
		'submarine',
		'claimSafetyBlocks',
		'paymentMaxFeePpm',
		'claimBumpIntervalBlocks',
		'submarineRefundDeltaBlocks'
	] as const;
	const out: NonNullable<BeignetConfig['swaps']> = {};
	for (const key of keys) {
		const value = cli?.[key] ?? env?.[key] ?? file?.[key];
		if (value !== undefined) {
			(out as Record<string, unknown>)[key] = value;
		}
	}
	return out;
}

/**
 * Merge the jitReceive block FIELD BY FIELD, cliFlag ?? env ?? file.
 *
 * The fields are two independent policies: enabled/flatFeeSat/feePpm and the
 * three exposure caps are what this node charges and risks as an LSP,
 * maxFlatFeeSat/maxFeePpm are the most it will pay as a client. A whole-block `??` gave the first layer that named any
 * field all five, so setting BEIGNET_JIT_RECEIVE (which the LFBW app does on
 * every daemon it spawns, along with the two fee variables) dropped a client
 * ceiling the operator had written in config.json and quietly restored the
 * built-in default, which is higher than anyone who edits that field wants.
 * NaN from integerEnv passes through untouched, so a partly numeric variable
 * still refuses startup naming itself.
 */
function mergeJitReceive(
	cli: BeignetConfig['jitReceive'],
	env: BeignetConfig['jitReceive'],
	file: BeignetConfig['jitReceive']
): BeignetConfig['jitReceive'] {
	if (!cli && !env && !file) return undefined;
	const enabled = cli?.enabled ?? env?.enabled ?? file?.enabled;
	const flatFeeSat = cli?.flatFeeSat ?? env?.flatFeeSat ?? file?.flatFeeSat;
	const feePpm = cli?.feePpm ?? env?.feePpm ?? file?.feePpm;
	const maxFlatFeeSat =
		cli?.maxFlatFeeSat ?? env?.maxFlatFeeSat ?? file?.maxFlatFeeSat;
	const maxFeePpm = cli?.maxFeePpm ?? env?.maxFeePpm ?? file?.maxFeePpm;
	const maxClientFundingSats =
		cli?.maxClientFundingSats ??
		env?.maxClientFundingSats ??
		file?.maxClientFundingSats;
	const maxConcurrentFundings =
		cli?.maxConcurrentFundings ??
		env?.maxConcurrentFundings ??
		file?.maxConcurrentFundings;
	const maxTotalFundingSats =
		cli?.maxTotalFundingSats ??
		env?.maxTotalFundingSats ??
		file?.maxTotalFundingSats;
	return {
		...(enabled !== undefined ? { enabled } : {}),
		...(flatFeeSat !== undefined ? { flatFeeSat } : {}),
		...(feePpm !== undefined ? { feePpm } : {}),
		...(maxFlatFeeSat !== undefined ? { maxFlatFeeSat } : {}),
		...(maxFeePpm !== undefined ? { maxFeePpm } : {}),
		...(maxClientFundingSats !== undefined ? { maxClientFundingSats } : {}),
		...(maxConcurrentFundings !== undefined ? { maxConcurrentFundings } : {}),
		...(maxTotalFundingSats !== undefined ? { maxTotalFundingSats } : {})
	};
}

/**
 * Merge CLI flags > env vars > config file, returning final config.
 */
export function resolveConfig(cliFlags: Partial<BeignetConfig>): BeignetConfig {
	const file = loadConfig();

	return {
		mnemonic:
			cliFlags.mnemonic || process.env.BEIGNET_MNEMONIC || file.mnemonic,
		network: (cliFlags.network ||
			process.env.BEIGNET_NETWORK ||
			file.network ||
			'mainnet') as BeignetConfig['network'],
		alias: cliFlags.alias || process.env.BEIGNET_ALIAS || file.alias,
		dataDir: cliFlags.dataDir || process.env.BEIGNET_DATA_DIR || file.dataDir,
		electrumHost:
			cliFlags.electrumHost ||
			process.env.BEIGNET_ELECTRUM_HOST ||
			file.electrumHost,
		electrumPort:
			cliFlags.electrumPort ||
			(process.env.BEIGNET_ELECTRUM_PORT
				? parseInt(process.env.BEIGNET_ELECTRUM_PORT, 10)
				: undefined) ||
			file.electrumPort,
		electrumTls:
			cliFlags.electrumTls ??
			(process.env.BEIGNET_ELECTRUM_TLS !== undefined
				? process.env.BEIGNET_ELECTRUM_TLS === 'true'
				: undefined) ??
			file.electrumTls,
		electrumTlsVerify:
			cliFlags.electrumTlsVerify ??
			electrumTlsVerifyEnv() ??
			file.electrumTlsVerify,
		electrumTlsFingerprints:
			cliFlags.electrumTlsFingerprints ??
			electrumTlsFingerprintsEnv() ??
			file.electrumTlsFingerprints,
		listenPort:
			cliFlags.listenPort ||
			(process.env.BEIGNET_LISTEN_PORT
				? parseInt(process.env.BEIGNET_LISTEN_PORT, 10)
				: undefined) ||
			file.listenPort,
		dfIrohPeer:
			cliFlags.dfIrohPeer ??
			process.env.BEIGNET_DF_IROH_PEER ??
			file.dfIrohPeer,
		iroh: cliFlags.iroh ?? irohBooleanEnv('BEIGNET_IROH') ?? file.iroh,
		irohDiscovery:
			cliFlags.irohDiscovery ??
			irohBooleanEnv('BEIGNET_IROH_DISCOVERY') ??
			file.irohDiscovery,
		irohRelays: cliFlags.irohRelays ?? irohRelaysEnv() ?? file.irohRelays,
		irohRelayOnly:
			cliFlags.irohRelayOnly ??
			irohBooleanEnv('BEIGNET_IROH_RELAY_ONLY') ??
			file.irohRelayOnly,
		websocketPort:
			cliFlags.websocketPort ||
			(process.env.BEIGNET_WEBSOCKET_PORT
				? parseInt(process.env.BEIGNET_WEBSOCKET_PORT, 10)
				: undefined) ||
			file.websocketPort,
		porchRelays: cliFlags.porchRelays ?? porchRelaysEnv() ?? file.porchRelays,
		porchVia: cliFlags.porchVia ?? porchViaEnv() ?? file.porchVia,
		porchProxy: cliFlags.porchProxy ?? porchProxyEnv() ?? file.porchProxy,
		porchStandbys:
			cliFlags.porchStandbys ?? porchStandbysEnv() ?? file.porchStandbys,
		porchToken:
			cliFlags.porchToken || process.env.BEIGNET_PORCH_TOKEN || file.porchToken,
		maxInboundPeers:
			integerEnv(process.env.BEIGNET_MAX_INBOUND_PEERS) ?? file.maxInboundPeers,
		daemonHost:
			cliFlags.daemonHost || process.env.BEIGNET_DAEMON_HOST || file.daemonHost,
		daemonPort:
			cliFlags.daemonPort ||
			(process.env.BEIGNET_DAEMON_PORT
				? parseInt(process.env.BEIGNET_DAEMON_PORT, 10)
				: undefined) ||
			file.daemonPort,
		finalTaprootWallet: cliFlags.finalTaprootWallet ?? file.finalTaprootWallet,
		finalCommitmentUpdates:
			cliFlags.finalCommitmentUpdates ?? file.finalCommitmentUpdates,
		dualFundedAssets: cliFlags.dualFundedAssets ?? file.dualFundedAssets,
		assetSplice: cliFlags.assetSplice ?? file.assetSplice,
		assetSpliceRecovery:
			cliFlags.assetSpliceRecovery ?? file.assetSpliceRecovery,
		assetConversion: cliFlags.assetConversion ?? file.assetConversion,
		// Both from the file only, with no flag and no variable.
		finalChannelPeers: file.finalChannelPeers,
		mainnetRulesOnRegtest: file.mainnetRulesOnRegtest,
		preferAnchors:
			cliFlags.preferAnchors ??
			(process.env.BEIGNET_PREFER_ANCHORS !== undefined
				? process.env.BEIGNET_PREFER_ANCHORS === 'true'
				: undefined) ??
			file.preferAnchors,
		largeChannels:
			cliFlags.largeChannels ??
			(process.env.BEIGNET_LARGE_CHANNELS !== undefined
				? process.env.BEIGNET_LARGE_CHANNELS === 'true'
				: undefined) ??
			file.largeChannels,
		apiToken:
			cliFlags.apiToken || process.env.BEIGNET_API_TOKEN || file.apiToken,
		apiKeys: cliFlags.apiKeys || parseApiKeysEnv() || file.apiKeys,
		autoBootstrap:
			cliFlags.autoBootstrap ??
			(process.env.BEIGNET_AUTO_BOOTSTRAP !== undefined
				? process.env.BEIGNET_AUTO_BOOTSTRAP === 'true'
				: undefined) ??
			file.autoBootstrap,
		backupPath:
			cliFlags.backupPath || process.env.BEIGNET_BACKUP_PATH || file.backupPath,
		backupIntervalMs:
			cliFlags.backupIntervalMs ||
			(process.env.BEIGNET_BACKUP_INTERVAL_MS
				? parseInt(process.env.BEIGNET_BACKUP_INTERVAL_MS, 10)
				: undefined) ||
			file.backupIntervalMs,
		electrumServers: cliFlags.electrumServers || file.electrumServers,
		feeEstimationSource: (cliFlags.feeEstimationSource ||
			process.env.BEIGNET_FEE_SOURCE ||
			file.feeEstimationSource) as BeignetConfig['feeEstimationSource'],
		dailySpendLimitSats:
			cliFlags.dailySpendLimitSats ||
			(process.env.BEIGNET_DAILY_SPEND_LIMIT_SATS
				? parseInt(process.env.BEIGNET_DAILY_SPEND_LIMIT_SATS, 10)
				: undefined) ||
			file.dailySpendLimitSats,
		connectTimeoutMs:
			cliFlags.connectTimeoutMs ||
			(process.env.BEIGNET_CONNECT_TIMEOUT_MS
				? parseInt(process.env.BEIGNET_CONNECT_TIMEOUT_MS, 10)
				: undefined) ||
			file.connectTimeoutMs,
		tlsCert: cliFlags.tlsCert || process.env.BEIGNET_TLS_CERT || file.tlsCert,
		tlsKey: cliFlags.tlsKey || process.env.BEIGNET_TLS_KEY || file.tlsKey,
		torProxy:
			cliFlags.torProxy || process.env.BEIGNET_TOR_PROXY || file.torProxy,
		// Exact 'true'/'false' only (the autoReconnect rule): a typo leaves the
		// switch unset, which is "proxy everything", the private direction.
		torProxyOnionOnly:
			cliFlags.torProxyOnionOnly ??
			(process.env.BEIGNET_TOR_PROXY_ONION_ONLY === 'true'
				? true
				: process.env.BEIGNET_TOR_PROXY_ONION_ONLY === 'false'
				? false
				: undefined) ??
			file.torProxyOnionOnly,
		announceAddresses:
			cliFlags.announceAddresses ||
			(process.env.BEIGNET_ANNOUNCE_ADDRESSES
				? process.env.BEIGNET_ANNOUNCE_ADDRESSES.split(',')
						.map((a) => a.trim())
						.filter((a) => a.length > 0)
				: undefined) ||
			file.announceAddresses,
		watchtowers:
			cliFlags.watchtowers ||
			(process.env.BEIGNET_WATCHTOWERS
				? process.env.BEIGNET_WATCHTOWERS.split(',')
						.map((a) => a.trim())
						.filter((a) => a.length > 0)
				: undefined) ||
			file.watchtowers,
		htlcEvents:
			cliFlags.htlcEvents ??
			(process.env.BEIGNET_HTLC_EVENTS !== undefined
				? process.env.BEIGNET_HTLC_EVENTS === 'true'
				: undefined) ??
			file.htlcEvents,
		metricsPublic:
			cliFlags.metricsPublic ??
			(process.env.BEIGNET_METRICS_PUBLIC !== undefined
				? process.env.BEIGNET_METRICS_PUBLIC === 'true'
				: undefined) ??
			file.metricsPublic,
		insecure:
			cliFlags.insecure ??
			(process.env.BEIGNET_INSECURE !== undefined
				? process.env.BEIGNET_INSECURE === 'true'
				: undefined) ??
			file.insecure,
		rateLimit: cliFlags.rateLimit ?? file.rateLimit,
		forwardingEnabled:
			cliFlags.forwardingEnabled ??
			(process.env.BEIGNET_FORWARDING_ENABLED !== undefined
				? process.env.BEIGNET_FORWARDING_ENABLED === 'true'
				: undefined) ??
			file.forwardingEnabled,
		// Exact 'true'/'false' only (the autoReconnect rule): a typo falls back
		// to the default, lazy verification, which is the safe direction — the
		// node still never serves anything unverified, it just verifies later
		// and cheaper.
		eagerGossipVerify:
			cliFlags.eagerGossipVerify ??
			(process.env.BEIGNET_EAGER_GOSSIP_VERIFY === 'true'
				? true
				: process.env.BEIGNET_EAGER_GOSSIP_VERIFY === 'false'
				? false
				: undefined) ??
			file.eagerGossipVerify,
		// Exact 'true'/'false' only; anything else is ignored rather than
		// guessed at, per the standing rule that a typo never crashes the
		// daemon. Ignored falls back to the node default (reconnect ON), which
		// is the safe direction for this switch: a malformed value must not
		// silently park a node whose unreachable channels the reestablish
		// watchdog would eventually force-close.
		autoReconnect:
			cliFlags.autoReconnect ??
			(process.env.BEIGNET_AUTO_RECONNECT === 'true'
				? true
				: process.env.BEIGNET_AUTO_RECONNECT === 'false'
				? false
				: undefined) ??
			file.autoReconnect,
		logLevel:
			parseLogLevel(cliFlags.logLevel) ||
			parseLogLevel(process.env.BEIGNET_LOG_LEVEL) ||
			parseLogLevel(file.logLevel),
		wireTrace:
			cliFlags.wireTrace ??
			parseWireTrace(process.env.BEIGNET_WIRE_TRACE) ??
			file.wireTrace,
		// Passed through raw: the daemon validates before booting a node, so a
		// malformed guardian set or profile refuses startup with a precise
		// message instead of silently changing the quorum arithmetic. Only the
		// MODE follows the ignore-typos rule, because its fallback (off) is the
		// safe direction and an existing quorum-marked database still refuses
		// to start unbarriered at the library level.
		recoveryMode:
			cliFlags.recoveryMode ||
			process.env.BEIGNET_RECOVERY_MODE ||
			file.recoveryMode,
		recoveryGuardians:
			cliFlags.recoveryGuardians ||
			(process.env.BEIGNET_RECOVERY_GUARDIANS
				? process.env.BEIGNET_RECOVERY_GUARDIANS.split(',')
						.map((g) => g.trim())
						.filter((g) => g.length > 0)
				: undefined) ||
			file.recoveryGuardians,
		recoveryProfile:
			cliFlags.recoveryProfile ||
			process.env.BEIGNET_RECOVERY_PROFILE ||
			file.recoveryProfile,
		recoveryLeaseCheckIntervalMs:
			cliFlags.recoveryLeaseCheckIntervalMs ??
			integerEnv(process.env.BEIGNET_RECOVERY_LEASE_CHECK_MS) ??
			file.recoveryLeaseCheckIntervalMs,
		recoveryReestablishHoldMs:
			cliFlags.recoveryReestablishHoldMs ??
			integerEnv(process.env.BEIGNET_RECOVERY_REESTABLISH_HOLD_MS) ??
			file.recoveryReestablishHoldMs,
		// Exact true/false like autoReconnect: an automatic, unfenced adoption
		// of another device's channel state must never switch on because of
		// a typo, and the default (off) is the safe direction.
		recoveryAutoApply:
			cliFlags.recoveryAutoApply ??
			(process.env.BEIGNET_RECOVERY_AUTO_APPLY === 'true'
				? true
				: process.env.BEIGNET_RECOVERY_AUTO_APPLY === 'false'
				? false
				: undefined) ??
			file.recoveryAutoApply,
		recoveryAutoApplySettleMs:
			cliFlags.recoveryAutoApplySettleMs ??
			integerEnv(process.env.BEIGNET_RECOVERY_AUTO_APPLY_SETTLE_MS) ??
			file.recoveryAutoApplySettleMs,
		recoveryAutoApplyMaxWaitMs:
			cliFlags.recoveryAutoApplyMaxWaitMs ??
			integerEnv(process.env.BEIGNET_RECOVERY_AUTO_APPLY_MAX_WAIT_MS) ??
			file.recoveryAutoApplyMaxWaitMs,
		// FFOR roles (issue #729): exact true/false, like the guardian flag,
		// because each one changes what this node promises other nodes.
		fforReceiveFunding:
			cliFlags.fforReceiveFunding ??
			receiveFundingEnv() ??
			file.fforReceiveFunding,
		fforConcurrent:
			cliFlags.fforConcurrent ??
			(process.env.BEIGNET_FFOR_CONCURRENT === 'true'
				? true
				: process.env.BEIGNET_FFOR_CONCURRENT === 'false'
				? false
				: undefined) ??
			file.fforConcurrent ??
			true,
		fforSettleConcurrent:
			cliFlags.fforSettleConcurrent ??
			(process.env.BEIGNET_FFOR_SETTLE_CONCURRENT === 'true'
				? true
				: process.env.BEIGNET_FFOR_SETTLE_CONCURRENT === 'false'
				? false
				: undefined) ??
			file.fforSettleConcurrent ??
			true,
		fforSettle:
			cliFlags.fforSettle ??
			(process.env.BEIGNET_FFOR_SETTLE === 'true' ||
			process.env.BEIGNET_FFOR_SETTLE === 'false'
				? {
						enabled: process.env.BEIGNET_FFOR_SETTLE === 'true',
						maxBudgetMsat: process.env.BEIGNET_FFOR_MAX_BUDGET_MSAT,
						maxEpochBlocks: integerEnv(
							process.env.BEIGNET_FFOR_MAX_EPOCH_BLOCKS
						),
						feeBaseMsat: integerEnv(process.env.BEIGNET_FFOR_FEE_BASE_MSAT),
						feePpm: integerEnv(process.env.BEIGNET_FFOR_FEE_PPM)
				  }
				: undefined) ??
			file.fforSettle,
		fforWitness:
			cliFlags.fforWitness ??
			(process.env.BEIGNET_FFOR_WITNESS === 'true' ||
			process.env.BEIGNET_FFOR_WITNESS === 'false'
				? {
						enabled: process.env.BEIGNET_FFOR_WITNESS === 'true',
						maxMailboxes: integerEnv(
							process.env.BEIGNET_FFOR_WITNESS_MAX_MAILBOXES
						),
						maxBytes: integerEnv(process.env.BEIGNET_FFOR_WITNESS_MAX_BYTES)
				  }
				: undefined) ??
			file.fforWitness,
		fforIssuer:
			cliFlags.fforIssuer ??
			(process.env.BEIGNET_FFOR_ISSUER === 'true'
				? true
				: process.env.BEIGNET_FFOR_ISSUER === 'false'
				? false
				: undefined) ??
			file.fforIssuer,
		// Guardian hosting (issue #699): exact true/false, like auto-apply.
		guardianServe:
			cliFlags.guardianServe ??
			(process.env.BEIGNET_GUARDIAN_SERVE === 'true'
				? true
				: process.env.BEIGNET_GUARDIAN_SERVE === 'false'
				? false
				: undefined) ??
			file.guardianServe,
		guardianToken:
			cliFlags.guardianToken ||
			process.env.BEIGNET_GUARDIAN_TOKEN ||
			file.guardianToken,
		guardianMaxBytesPerSet:
			cliFlags.guardianMaxBytesPerSet ??
			integerEnv(process.env.BEIGNET_GUARDIAN_MAX_BYTES) ??
			file.guardianMaxBytesPerSet,
		guardianMaxSets:
			cliFlags.guardianMaxSets ??
			integerEnv(process.env.BEIGNET_GUARDIAN_MAX_SETS) ??
			file.guardianMaxSets,
		guardianMaxCiphertextBytes:
			cliFlags.guardianMaxCiphertextBytes ??
			integerEnv(process.env.BEIGNET_GUARDIAN_MAX_CIPHERTEXT_BYTES) ??
			file.guardianMaxCiphertextBytes,
		// Routing fee defaults and the lease seller policy use ?? throughout:
		// a configured 0 (free base fee, zero ppm) is a real policy and must
		// survive the merge.
		routingFeeBaseMsat:
			cliFlags.routingFeeBaseMsat ??
			integerEnv(process.env.BEIGNET_FEE_BASE_MSAT) ??
			file.routingFeeBaseMsat,
		routingFeePpm:
			cliFlags.routingFeePpm ??
			integerEnv(process.env.BEIGNET_FEE_PPM) ??
			file.routingFeePpm,
		routingCltvDelta:
			cliFlags.routingCltvDelta ??
			integerEnv(process.env.BEIGNET_CLTV_DELTA) ??
			file.routingCltvDelta,
		leaseRates:
			cliFlags.leaseRates ??
			leaseRatesEnv(process.env.BEIGNET_LEASE_RATES) ??
			file.leaseRates,
		waiveClientReserve:
			cliFlags.waiveClientReserve ??
			(process.env.BEIGNET_WAIVE_CLIENT_RESERVE === 'true'
				? true
				: process.env.BEIGNET_WAIVE_CLIENT_RESERVE === 'false'
				? false
				: undefined) ??
			file.waiveClientReserve,
		jitReceive: mergeJitReceive(
			cliFlags.jitReceive,
			jitReceiveEnv(),
			file.jitReceive
		),
		swaps: mergeSwaps(cliFlags.swaps, swapsEnv(), file.swaps),
		// Same exact-string rule as the JIT trio, and the same reasoning: the
		// safe direction for this switch is OFF, because it decides whether this
		// node forwards frames on behalf of strangers. `=== 'true'` alone would
		// make BEIGNET_DF_RELAY=1 read as an explicit false, which is the right
		// answer by accident rather than by rule, and it would also mask a typo
		// in the config file it is supposed to defer to.
		dfRelay:
			cliFlags.dfRelay ??
			(process.env.BEIGNET_DF_RELAY === 'true'
				? true
				: process.env.BEIGNET_DF_RELAY === 'false'
				? false
				: undefined) ??
			file.dfRelay,
		// integerEnv, so '10m' or '0.5' surfaces as NaN and refuses startup
		// naming the variable rather than silently becoming 10 or 0. ?? rather
		// than ||, so a configured 0 survives the merge and clamps to the floor.
		dfMinAmountSat:
			cliFlags.dfMinAmountSat ??
			integerEnv(process.env.BEIGNET_DF_MIN_AMOUNT) ??
			file.dfMinAmountSat
	};
}

export function writePidFile(pid: number, port: number): void {
	ensurePrivateDir(beignetDir());
	writeFileAtomic(pidPath(), JSON.stringify({ pid, port }));
}

export function readPidFile(): { pid: number; port: number } | null {
	try {
		const raw = fs.readFileSync(pidPath(), 'utf-8');
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

export function removePidFile(): void {
	try {
		fs.unlinkSync(pidPath());
	} catch {
		// ignore
	}
}

export function getDaemonPort(): number {
	const pidInfo = readPidFile();
	return pidInfo?.port || 2112;
}

export { beignetDir, configPath, pidPath };
