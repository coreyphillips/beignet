/**
 * BOLT 9: Feature flag bit definitions and operations.
 *
 * Feature flags are exchanged in `init` messages and embedded in invoices,
 * node announcements, and channel announcements.
 *
 * Convention:
 *   - Even bit numbers = compulsory (sender MUST support)
 *   - Odd bit numbers = optional (sender MAY support)
 *   - Features are identified by their even bit position
 *   - If a node sets an even bit, it requires the peer to understand the feature
 *   - If a node sets an odd bit, the feature is optional
 */

/**
 * Known feature bits per BOLT 9.
 * Values represent the even (compulsory) bit position.
 * Optional variant is always evenBit + 1.
 */
export enum Feature {
	/** Requires or supports extra `channel_reestablish` fields (BOLT 2) */
	DATA_LOSS_PROTECT = 0,
	/** Node is an upfront shutdown script supporter */
	UPFRONT_SHUTDOWN_SCRIPT = 4,
	/** Gossip queries (BOLT 7) */
	GOSSIP_QUERIES = 6,
	/** TLV onion payloads (required for modern payments) */
	TLV_ONION = 8,
	/** Extended gossip queries */
	GOSSIP_QUERIES_EX = 10,
	/** Static remote key (BOLT 3) */
	STATIC_REMOTE_KEY = 12,
	/** Payment secret required (BOLT 4/11) */
	PAYMENT_SECRET = 14,
	/** Basic multi-part payments */
	BASIC_MPP = 16,
	/** Large channel support (wumbo) */
	LARGE_CHANNELS = 18,
	/** Anchor outputs */
	ANCHOR_OUTPUTS = 20,
	/** Zero-fee anchor outputs */
	ANCHOR_ZERO_FEE_HTLC = 22,
	/** Route blinding */
	ROUTE_BLINDING = 24,
	/** Shutdown with any segwit version */
	SHUTDOWN_ANY_SEGWIT = 26,
	/** Dual funding (BOLT 2 v2 channel establishment) */
	DUAL_FUND = 28,
	/** Onion messages */
	ONION_MESSAGES = 38,
	/**
	 * Peer storage (option_provide_storage, BOLT 1): node stores a small
	 * opaque blob per peer (peer_storage, type 7) and returns it on reconnect
	 * (peer_storage_retrieval, type 9).
	 */
	PROVIDE_STORAGE = 42,
	/** Quiescence / STFU (BOLT 2) — prerequisite for splicing */
	QUIESCE = 34,
	/** Channel type negotiation */
	CHANNEL_TYPE = 44,
	/** SCID alias */
	SCID_ALIAS = 46,
	/** option_payment_metadata (invoice only): payment_metadata in the final onion payload */
	PAYMENT_METADATA = 48,
	/** Zero-conf channels */
	ZERO_CONF = 50,
	/** Keysend (bLIP-0003) — spontaneous payments via sender-generated preimage */
	KEYSEND = 54,
	/**
	 * Simplified mutual close (option_simple_close, BOLT 2): closing_complete /
	 * closing_sig with closer-pays-own-fee semantics replacing legacy
	 * closing_signed fee negotiation. BOLT 9 dependency: option_shutdown_anysegwit.
	 */
	SIMPLE_CLOSE = 60,
	/** Channel splicing (lightning/bolts PR #1160, option_splice) */
	SPLICE = 62,
	/** option_zero_reserve, init and node announcement scope (BOLTs proposal 1140). */
	OPTION_ZERO_RESERVE = 64,
	/** Final simple Taproot channel type. Live opening requires final-format signing. */
	OPTION_SIMPLE_TAPROOT = 80,
	/** Staging simple Taproot channel type used by existing channels and the asset overlay. */
	OPTION_TAPROOT = 180,
	/**
	 * Liquidity ads / option_will_fund (bLIP-0051): advertises that this node
	 * leases inbound liquidity (rates carried in node_announcement). Experimental
	 * bit pending a spec assignment.
	 */
	OPTION_WILL_FUND = 112,
	// beignet's own experimental bits sit in the 440-445 block, on the
	// 454/455 pair and in the 456-467 block of private regtest asset channel
	// profiles, conversion, payments and close (446-453 are reserved for the taproot
	// asset channel work).
	// None may share a bit with another implementation or the bLIP-2 registry: a peer that
	// reads our bit as its own feature sends messages we do not know, and we
	// disconnect (560-563 collided with eclair's on-the-fly funding, #1886).
	// The foreign table is in tests/lightning/feature-bit-collisions.test.ts.
	/**
	 * Async receive service (beignet, issue #709): this node runs the opt-in
	 * LSP service that parks `hold_htlc` forwards for registered offline
	 * receivers. Experimental custom-range bit; the ODD bit (445) is what a
	 * serving node advertises in init and node_announcement, and it is set
	 * only while the service is enabled. A receiver never marks a blinded
	 * path hold_htlc for a peer that does not advertise it: a peer without
	 * the bit treats the marker as an unknown odd TLV and forwards normally,
	 * which would deliver the HTLC to a receiver that is offline. The bit is
	 * the advertisement; the signed registration grant (issue #709) is the
	 * actual capability.
	 */
	ASYNC_RECEIVE_SERVICE = 444,
	/**
	 * FFOR: Fast-Forward Offline Receive (docs/specs/ffor-offline-receive.md
	 * section 5), bits 440/441, provisional in the experimental range.
	 */
	OPTION_FF_RECEIVE = 440,
	/**
	 * FFOR concurrent receive (docs/specs/CONCURRENT-RECEIVE.md section 1.1),
	 * bits 442/443, a proposed experimental assignment. Requires
	 * option_ff_receive and option_quiesce. Advertised by default when both
	 * dependencies are present; fforConcurrent.enabled can disable it.
	 */
	OPTION_FF_CONCURRENT = 442,
	/**
	 * Composite splice inputs (issue #1922, docs/MULTI-CHANNEL-SPLICE-OUT.md
	 * section 8), bits 454/455 in the experimental range. As a splice
	 * acceptor this node admits an initiator input that spends a bare 2-of-2
	 * P2WSH output, the funding output of another channel, and verifies both
	 * signatures of its witness before accepting it. A wallet splicing out of
	 * several channels in one transaction selects only peers that advertise
	 * the odd bit; a peer without it still refuses such an input at
	 * tx_complete, so the bit is what makes the selection safe, not what makes
	 * the input acceptable.
	 */
	OPTION_COMPOSITE_SPLICE_INPUTS = 454,
	/**
	 * Taproot asset channel overlay, the pair LND and tapd deploy: the required
	 * bit is 2026 and its optional partner is 2025, the bit below it rather
	 * than the bit above. setOptional(), hasFeature() and isOptional() map
	 * this one feature to 2025. Advertised only by a node configured with
	 * `auxiliaryChannels`; a node without it neither sets nor understands
	 * the pair.
	 */
	OPTION_TAPROOT_OVERLAY = 2026,
	/**
	 * Asset channel HTLC signatures that bind the complete second-level
	 * output set (bits 450/451, in the block reserved for asset channels).
	 * Meaningful only on an overlay channel.
	 */
	OPTION_ASSET_FIXED_HTLC_OUTPUTS = 450,
	/**
	 * Optional scoped custody for the asset HTLC children of a revoked
	 * commitment (bits 452/453). Requires fixed asset HTLC outputs.
	 */
	OPTION_ASSET_CHILD_CUSTODY = 452,
	/** Private, two-contributor asset opening version 1 (init pair 456/457). */
	OPTION_DUAL_FUNDED_ASSETS = 456,
	/** Private regtest asset splice v1, optional bit 459. */
	OPTION_ASSET_SPLICE = 458,
	OPTION_ASSET_SPLICE_RECOVERY = 460,
	/**
	 * Private regtest asset conversion v1, optional bit 463. Between two
	 * generation 6 peers it also stands for the plain final type and its
	 * simple close.
	 */
	OPTION_ASSET_CONVERSION = 462,
	/**
	 * Private regtest routed asset payments (#2187), optional bit 465:
	 * version 2 update rounds carry an onion and a host record. Requires bit
	 * 461, and so 459 and 457, with quiescence and splicing.
	 */
	OPTION_ASSET_SPLICE_PAYMENTS = 464,
	/**
	 * Private regtest cooperative close of an asset channel of the splice
	 * profile (#2226), optional bit 467. Requires bit 461.
	 */
	OPTION_ASSET_CLOSE = 466
}

/**
 * The optional bit of a feature. Every feature pairs its even bit with the
 * odd bit above it except the deployed taproot overlay, whose optional bit
 * is 2025.
 */
function optionalBit(feature: number): number {
	return feature === Feature.OPTION_TAPROOT_OVERLAY ? 2025 : feature + 1;
}

/**
 * Internal representation: feature flags as a Buffer of bytes.
 * Bit 0 is the least significant bit of byte[length-1].
 * Higher bit numbers extend to lower byte indices.
 */
export class FeatureFlags {
	private flags: Buffer;

	constructor(flags?: Buffer) {
		this.flags = flags ? Buffer.from(flags) : Buffer.alloc(0);
	}

	/**
	 * Create FeatureFlags from a raw byte buffer.
	 */
	static fromBuffer(buf: Buffer): FeatureFlags {
		return new FeatureFlags(buf);
	}

	/**
	 * Create FeatureFlags with no features set.
	 */
	static empty(): FeatureFlags {
		return new FeatureFlags();
	}

	/**
	 * Set a feature bit. The buffer is expanded as needed.
	 * @param bit - Bit position to set (0-indexed)
	 */
	setBit(bit: number): void {
		if (bit < 0) {
			throw new Error(`Bit position must be non-negative, got ${bit}`);
		}
		const byteIndex = Math.floor(bit / 8);
		const bitIndex = bit % 8;

		// Ensure buffer is large enough (bits are stored big-endian: high bytes first)
		const neededLength = byteIndex + 1;
		if (neededLength > this.flags.length) {
			const newFlags = Buffer.alloc(neededLength);
			// Copy existing flags to the right (end) of the new buffer
			this.flags.copy(newFlags, neededLength - this.flags.length);
			this.flags = newFlags;
		}

		// Bit 0 is LSB of last byte, so byte index from the end
		const bufIndex = this.flags.length - 1 - byteIndex;
		this.flags[bufIndex] |= 1 << bitIndex;
	}

	/**
	 * Clear a feature bit.
	 * @param bit - Bit position to clear
	 */
	clearBit(bit: number): void {
		const byteIndex = Math.floor(bit / 8);
		const bufIndex = this.flags.length - 1 - byteIndex;
		if (bufIndex < 0 || bufIndex >= this.flags.length) {
			return; // Bit is already clear (outside buffer)
		}
		const bitIndex = bit % 8;
		this.flags[bufIndex] &= ~(1 << bitIndex);
	}

	/**
	 * Check if a specific bit is set.
	 * @param bit - Bit position to check
	 * @returns True if the bit is set
	 */
	hasBit(bit: number): boolean {
		const byteIndex = Math.floor(bit / 8);
		const bufIndex = this.flags.length - 1 - byteIndex;
		if (bufIndex < 0 || bufIndex >= this.flags.length) {
			return false;
		}
		const bitIndex = bit % 8;
		return (this.flags[bufIndex] & (1 << bitIndex)) !== 0;
	}

	/**
	 * Set a feature as compulsory (even bit).
	 * @param feature - Feature enum value (even bit position)
	 */
	setCompulsory(feature: Feature): void {
		this.setBit(feature);
	}

	/**
	 * Set a feature as optional (odd bit = even bit + 1).
	 * @param feature - Feature enum value (even bit position)
	 */
	setOptional(feature: Feature): void {
		this.setBit(optionalBit(feature));
	}

	/**
	 * Check if a feature is supported (either compulsory or optional).
	 * @param feature - Feature enum value (even bit position)
	 * @returns True if either the even or odd bit is set
	 */
	hasFeature(feature: Feature): boolean {
		return this.hasBit(feature) || this.hasBit(optionalBit(feature));
	}

	/**
	 * Check if a feature is set as compulsory.
	 * @param feature - Feature enum value (even bit position)
	 */
	isCompulsory(feature: Feature): boolean {
		return this.hasBit(feature);
	}

	/**
	 * Check if a feature is set as optional.
	 * @param feature - Feature enum value (even bit position)
	 */
	isOptional(feature: Feature): boolean {
		return this.hasBit(optionalBit(feature));
	}

	/**
	 * Check compatibility with a peer's features.
	 * Returns true if all compulsory features from both sides are understood.
	 * @param remote - The remote peer's feature flags
	 * @param localKnown - Set of features this node understands
	 * @returns True if features are compatible
	 */
	isCompatible(remote: FeatureFlags, localKnown: Set<Feature>): boolean {
		// Check that we understand all remote compulsory features
		const maxBits = Math.max(this.maxBit(), remote.maxBit());
		for (let bit = 0; bit <= maxBits; bit += 2) {
			// If remote sets compulsory (even) bit, we must know this feature
			if (remote.hasBit(bit)) {
				if (!localKnown.has(bit as Feature)) {
					return false;
				}
			}
		}
		return true;
	}

	/**
	 * Get the highest bit position that is set.
	 * @returns Highest set bit, or -1 if no bits are set
	 */
	maxBit(): number {
		for (let i = 0; i < this.flags.length; i++) {
			if (this.flags[i] !== 0) {
				const bytePos = this.flags.length - 1 - i;
				for (let bit = 7; bit >= 0; bit--) {
					if (this.flags[i] & (1 << bit)) {
						return bytePos * 8 + bit;
					}
				}
			}
		}
		return -1;
	}

	/**
	 * Serialize to a buffer (trimming leading zero bytes).
	 */
	toBuffer(): Buffer {
		// Find first non-zero byte
		let start = 0;
		while (start < this.flags.length && this.flags[start] === 0) {
			start++;
		}
		if (start === this.flags.length) {
			return Buffer.alloc(0);
		}
		return Buffer.from(this.flags.subarray(start));
	}

	/**
	 * Get the list of all set feature bit positions.
	 */
	listSetBits(): number[] {
		const bits: number[] = [];
		for (let i = this.flags.length - 1; i >= 0; i--) {
			const bytePos = this.flags.length - 1 - i;
			for (let bit = 0; bit < 8; bit++) {
				if (this.flags[i] & (1 << bit)) {
					bits.push(bytePos * 8 + bit);
				}
			}
		}
		return bits.sort((a, b) => a - b);
	}
}

/**
 * What a node has to advertise beside the taproot overlay, with the name
 * each goes by. LND checks a peer's feature vector against its dependency
 * map and drops the connection when a feature is set without what it
 * depends on: the overlay needs simple taproot channels, the TLV onion and
 * SCID aliases; simple taproot needs zero-fee-HTLC anchors and explicit
 * channel types; and those anchors need static_remotekey.
 */
export const TAPROOT_OVERLAY_DEPENDENCIES: ReadonlyArray<
	readonly [Feature, string]
> = [
	[Feature.OPTION_TAPROOT, 'option_simple_taproot (180/181)'],
	[Feature.TLV_ONION, 'var_onion_optin (8/9)'],
	[Feature.SCID_ALIAS, 'option_scid_alias (46/47)'],
	[Feature.ANCHOR_ZERO_FEE_HTLC, 'option_anchors_zero_fee_htlc_tx (22/23)'],
	[Feature.CHANNEL_TYPE, 'option_channel_type (44/45)'],
	[Feature.STATIC_REMOTE_KEY, 'option_static_remotekey (12/13)']
];

/** What the required-feature check may assume about the local node. */
export interface IRequiredFeatureOptions {
	/**
	 * The node runs asset channels (an auxiliary channel provider is
	 * configured), so the optional bit of the taproot overlay is 2025, as
	 * deployed. Unset, bit 2026 is paired like any other feature.
	 */
	taprootOverlay?: boolean;
}

/**
 * Check if a remote peer requires features we don't support (BOLT 1).
 *
 * A required feature has its even bit set. We support it if either the
 * even or odd bit for that feature is set in our local flags.
 *
 * @returns Array of unsupported required feature bit numbers (empty = compatible)
 */
export function hasUnsupportedRequiredFeatures(
	localFeatures: FeatureFlags,
	remoteFeatures: FeatureFlags,
	options: IRequiredFeatureOptions = {}
): number[] {
	const unsupported: number[] = [];
	const maxBit = remoteFeatures.maxBit();
	// BOLT 1: the disconnect test is whether we UNDERSTAND the required
	// feature, not whether this node instance chose to advertise it —
	// advertising is config-gated (anchors, wumbo, ...) and some implemented
	// features (route_blinding) are not advertised at all. Comparing against
	// the advertised set alone disconnected peers requiring features we fully
	// implement (S-7 LOW).
	const implemented = implementedFeatures();

	for (let bit = 0; bit <= maxBit; bit += 2) {
		// Even bit = required/compulsory
		if (remoteFeatures.hasBit(bit)) {
			// Concurrent receive can be explicitly disabled. Preserve that
			// choice even though the implementation understands the feature.
			if (
				bit === Feature.OPTION_FF_CONCURRENT &&
				!localFeatures.hasFeature(bit)
			) {
				unsupported.push(bit);
				continue;
			}
			// We support this feature if we have either the even or odd bit set.
			// The overlay's optional bit is 2025 only for a node that runs
			// asset channels. For every other node bit 2026 pairs with 2027,
			// as any feature does, so its handshakes end as they always did.
			const partner = options.taprootOverlay ? optionalBit(bit) : bit + 1;
			if (
				!localFeatures.hasBit(bit) &&
				!localFeatures.hasBit(partner) &&
				!implemented.hasBit(bit) &&
				!implemented.hasBit(bit + 1)
			) {
				unsupported.push(bit);
			}
		}
	}

	return unsupported;
}

/**
 * Every feature this implementation understands, independent of what a node
 * instance advertises. ONLY for the unknown-required-feature disconnect test
 * above — never advertise from this set.
 *
 * upfront_shutdown_script is absent on purpose: the script is parsed but
 * handleShutdown never holds the peer to it, so a peer that requires the
 * guarantee must be disconnected rather than silently not given it (#1047).
 */
export function implementedFeatures(): FeatureFlags {
	const flags = FeatureFlags.empty();
	flags.setOptional(Feature.DATA_LOSS_PROTECT);
	flags.setOptional(Feature.GOSSIP_QUERIES);
	flags.setOptional(Feature.TLV_ONION);
	flags.setOptional(Feature.STATIC_REMOTE_KEY);
	flags.setOptional(Feature.PAYMENT_SECRET);
	flags.setOptional(Feature.BASIC_MPP);
	flags.setOptional(Feature.LARGE_CHANNELS);
	flags.setOptional(Feature.ANCHOR_ZERO_FEE_HTLC);
	flags.setOptional(Feature.ROUTE_BLINDING);
	flags.setOptional(Feature.SHUTDOWN_ANY_SEGWIT);
	flags.setOptional(Feature.DUAL_FUND);
	flags.setOptional(Feature.QUIESCE);
	flags.setOptional(Feature.ONION_MESSAGES);
	flags.setOptional(Feature.CHANNEL_TYPE);
	flags.setOptional(Feature.SCID_ALIAS);
	flags.setOptional(Feature.ZERO_CONF);
	flags.setOptional(Feature.KEYSEND);
	flags.setOptional(Feature.SPLICE);
	flags.setOptional(Feature.OPTION_ZERO_RESERVE);
	flags.setOptional(Feature.SIMPLE_CLOSE);
	flags.setOptional(Feature.PROVIDE_STORAGE);
	flags.setOptional(Feature.OPTION_FF_RECEIVE);
	flags.setOptional(Feature.OPTION_FF_CONCURRENT);
	flags.setOptional(Feature.OPTION_COMPOSITE_SPLICE_INPUTS);
	return flags;
}
