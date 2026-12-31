/**
 * The daemon options a resolved config asks for.
 *
 * Its own module because cli.ts runs main() the moment it is imported, so a
 * test could not reach this mapping while it lived there, and the mapping is
 * exactly the kind that needs one: a field it forgets fails silently. The env
 * is accepted, the config validates it, the daemon starts, and the role is
 * simply off. BEIGNET_SWAPS did that from issue #737 (0.15.0) and
 * BEIGNET_GUARDIAN_SERVE from issue #699, both parsed and bounds-checked and
 * then never handed to the node, so an operator who had configured a swap
 * provider got GET /swaps/status answering enabled:false with no reason why.
 */
import type { DaemonOptions } from './daemon';
import type { BeignetConfig } from './types';

export function daemonOptions(
	config: BeignetConfig,
	daemonPort: number
): DaemonOptions {
	return {
		mnemonic: config.mnemonic,
		network: config.network,
		alias: config.alias,
		dataDir: config.dataDir,
		electrumHost: config.electrumHost,
		electrumPort: config.electrumPort,
		electrumTls: config.electrumTls,
		electrumTlsVerify: config.electrumTlsVerify,
		electrumTlsFingerprints: config.electrumTlsFingerprints,
		electrumServers: config.electrumServers,
		feeEstimationSource: config.feeEstimationSource,
		listenPort: config.listenPort,
		websocketPort: config.websocketPort,
		iroh: config.iroh,
		dfIrohPeer: config.dfIrohPeer,
		irohRelays: config.irohRelays,
		irohDiscovery: config.irohDiscovery,
		irohRelayOnly: config.irohRelayOnly,
		maxInboundPeers: config.maxInboundPeers,
		porchRelays: config.porchRelays,
		porchVia: config.porchVia,
		porchProxy: config.porchProxy,
		porchStandbys: config.porchStandbys,
		porchToken: config.porchToken,
		daemonPort,
		daemonHost: config.daemonHost,
		preferAnchors: config.preferAnchors,
		finalTaprootWallet: config.finalTaprootWallet,
		finalCommitmentUpdates: config.finalCommitmentUpdates,
		dualFundedAssets: config.dualFundedAssets,
		assetSplice: config.assetSplice,
		assetSpliceRecovery: config.assetSpliceRecovery,
		assetConversion: config.assetConversion,
		finalChannelPeers: config.finalChannelPeers,
		mainnetRulesOnRegtest: config.mainnetRulesOnRegtest,
		largeChannels: config.largeChannels,
		apiToken: config.apiToken,
		apiKeys: config.apiKeys,
		backupPath: config.backupPath,
		backupIntervalMs: config.backupIntervalMs,
		dailySpendLimitSats: config.dailySpendLimitSats,
		tlsCert: config.tlsCert,
		tlsKey: config.tlsKey,
		torProxy: config.torProxy,
		torProxyOnionOnly: config.torProxyOnionOnly,
		announceAddresses: config.announceAddresses,
		watchtowers: config.watchtowers,
		htlcEvents: config.htlcEvents,
		metricsPublic: config.metricsPublic,
		insecure: config.insecure,
		rateLimit: config.rateLimit,
		forwardingEnabled: config.forwardingEnabled,
		eagerGossipVerify: config.eagerGossipVerify,
		autoReconnect: config.autoReconnect,
		logLevel: config.logLevel,
		wireTrace: config.wireTrace,
		recoveryMode: config.recoveryMode,
		recoveryGuardians: config.recoveryGuardians,
		recoveryProfile: config.recoveryProfile,
		recoveryLeaseCheckIntervalMs: config.recoveryLeaseCheckIntervalMs,
		recoveryReestablishHoldMs: config.recoveryReestablishHoldMs,
		recoveryAutoApply: config.recoveryAutoApply,
		recoveryAutoApplySettleMs: config.recoveryAutoApplySettleMs,
		recoveryAutoApplyMaxWaitMs: config.recoveryAutoApplyMaxWaitMs,
		routingFeeBaseMsat: config.routingFeeBaseMsat,
		routingFeePpm: config.routingFeePpm,
		routingCltvDelta: config.routingCltvDelta,
		leaseRates: config.leaseRates,
		jitReceive: config.jitReceive,
		waiveClientReserve: config.waiveClientReserve,
		swaps: config.swaps,
		dfRelay: config.dfRelay,
		dfMinAmountSat: config.dfMinAmountSat,
		// Guardian hosting (issue #699). guardianServe needs a listenPort and
		// the daemon says so by name, so a misconfigured set refuses startup
		// rather than serving nothing.
		guardianServe: config.guardianServe,
		guardianToken: config.guardianToken,
		guardianMaxBytesPerSet: config.guardianMaxBytesPerSet,
		guardianMaxSets: config.guardianMaxSets,
		guardianMaxCiphertextBytes: config.guardianMaxCiphertextBytes,
		// FFOR offline receive (issue #729). Each role is its own opt-in and
		// the daemon validates the pair it cares about: fforIssuer without
		// fforWitness refuses startup by name, which it could not do while
		// these were parsed here and dropped.
		fforSettle: config.fforSettle,
		fforConcurrent: config.fforConcurrent,
		fforSettleConcurrent: config.fforSettleConcurrent,
		fforReceiveFunding: config.fforReceiveFunding,
		fforWitness: config.fforWitness,
		fforIssuer: config.fforIssuer,
		autoBootstrap: config.autoBootstrap,
		connectTimeoutMs: config.connectTimeoutMs
	};
}
