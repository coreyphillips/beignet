/**
 * BOLT 7: Pathfinding — Dijkstra-based route computation.
 *
 * Searches backwards from destination to source (standard Lightning approach)
 * since fees accumulate at each hop. Minimizes total cost to the sender.
 */

import type {
	IGraphChannel,
	IGraphEdge,
	IChannelUpdateMessage,
	IRoute,
	IRouteHop
} from './types';
import {
	CHANNEL_FLAG_DISABLED,
	MESSAGE_FLAG_HTLC_MAX,
	DEFAULT_PRUNE_MAX_AGE
} from './types';
import { advertisedCapacityMsat } from './liquidity';
import type { NetworkGraph } from './network-graph';
import type { MissionControl } from './mission-control';
import type { IRoutingHintHop } from '../invoice/types';

/** Default max hops per BOLT 4. */
const DEFAULT_MAX_HOPS = 20;

/**
 * Payment-scoped channel policies (issue #1056). A fee_insufficient,
 * incorrect_cltv_expiry or amount_below_minimum failure carries the erring
 * node's signed channel_update for its outgoing channel. BOLT 4 lets the
 * origin consider that update when retrying the same payment and forbids
 * applying it to the network graph, so a retry hands the router these
 * instead: the router substitutes each one for the graph's copy of the same
 * edge and nothing else ever reads them. Keyed by policyOverrideKey.
 */
export type TPolicyOverrides = Map<string, IChannelUpdateMessage>;

/**
 * Key of an edge's policy override: its SCID plus the BOLT 7 direction bit
 * of the node forwarding over it (0 when that node is the numerically lesser
 * of the channel's two node ids).
 */
export function policyOverrideKey(scidHex: string, direction: number): string {
	return `${scidHex}:${direction & 1}`;
}

/**
 * The BOLT 7 direction bit of the edge upstream -> downstream. Node ids are
 * fixed-length lowercase hex, so string order is numeric order.
 */
export function edgeDirection(
	upstreamHex: string,
	downstreamHex: string
): number {
	return upstreamHex < downstreamHex ? 0 : 1;
}

/**
 * The policy the router uses for one edge: the retry's payment-scoped
 * override when it holds one for this edge, else the graph's update. An
 * override never adds an edge the graph has no update for.
 */
export function policyFor(
	update: IChannelUpdateMessage | undefined,
	policyOverrides: TPolicyOverrides | undefined,
	scidHex: string,
	upstreamHex: string,
	downstreamHex: string
): IChannelUpdateMessage | undefined {
	if (!update || !policyOverrides) return update;
	return (
		policyOverrides.get(
			policyOverrideKey(scidHex, edgeDirection(upstreamHex, downstreamHex))
		) ?? update
	);
}

/**
 * Per-hop reliability penalty (msat) added to the routing cost for every hop.
 *
 * Pure fee-minimization happily selects very long paths through zero-fee
 * channels (e.g. a 12-hop route costing 50 msat), but each extra hop is an
 * independent point of failure — an offline/illiquid intermediary leaves the
 * HTLC stuck in-flight with no fulfil or fail until it times out. This penalty
 * biases pathfinding toward shorter, more reliable routes: a longer path is
 * only chosen when it is cheaper by more than HOP_PENALTY_MSAT per extra hop.
 * It affects route *selection* only, not the fee actually paid or the maxFee cap.
 */
export const HOP_PENALTY_MSAT = 1000n;

/**
 * Calculate the routing fee for forwarding a given amount.
 * fee = base_msat + (amount_msat * proportional_millionths / 1_000_000)
 */
export function calculateFee(
	amountMsat: bigint,
	feeBaseMsat: number,
	feeProportionalMillionths: number
): bigint {
	return (
		BigInt(feeBaseMsat) +
		(amountMsat * BigInt(feeProportionalMillionths)) / 1_000_000n
	);
}

// ── Priority Queue (min-heap) ───────────────────────────────────────

interface IHeapEntry {
	cost: bigint;
	nodeId: string;
	amountMsat: bigint;
	cltvValue: number;
	hops: number;
}

class MinHeap {
	private _data: IHeapEntry[] = [];

	get size(): number {
		return this._data.length;
	}

	push(entry: IHeapEntry): void {
		this._data.push(entry);
		this._siftUp(this._data.length - 1);
	}

	pop(): IHeapEntry | undefined {
		if (this._data.length === 0) return undefined;
		const top = this._data[0];
		const last = this._data.pop()!;
		if (this._data.length > 0) {
			this._data[0] = last;
			this._siftDown(0);
		}
		return top;
	}

	private _siftUp(i: number): void {
		while (i > 0) {
			const parent = (i - 1) >> 1;
			if (this._data[i].cost < this._data[parent].cost) {
				[this._data[i], this._data[parent]] = [
					this._data[parent],
					this._data[i]
				];
				i = parent;
			} else {
				break;
			}
		}
	}

	private _siftDown(i: number): void {
		const n = this._data.length;
		// eslint-disable-next-line no-constant-condition -- sift loops until it returns
		while (true) {
			let smallest = i;
			const left = 2 * i + 1;
			const right = 2 * i + 2;
			if (left < n && this._data[left].cost < this._data[smallest].cost) {
				smallest = left;
			}
			if (right < n && this._data[right].cost < this._data[smallest].cost) {
				smallest = right;
			}
			if (smallest !== i) {
				[this._data[i], this._data[smallest]] = [
					this._data[smallest],
					this._data[i]
				];
				i = smallest;
			} else {
				break;
			}
		}
	}
}

// ── Routing Hint Helpers ─────────────────────────────────────────────

/**
 * Build a map of synthetic IGraphChannel edges from invoice routing hints.
 * Only creates edges for node/channel pairs NOT already in the gossip graph.
 *
 * Key insight for backward Dijkstra: edges are keyed by the DESTINATION node
 * of each hop (the next node in forward direction), so that when the algorithm
 * visits that node it can find the incoming edge from the upstream hop.
 */
function buildSyntheticEdges(
	hints: IRoutingHintHop[][],
	graph: NetworkGraph,
	destination: Buffer
): Map<string, IGraphEdge[]> {
	const syntheticEdges = new Map<string, IGraphEdge[]>();
	const destHex = destination.toString('hex');

	for (const hintRoute of hints) {
		for (let i = 0; i < hintRoute.length; i++) {
			const hop = hintRoute[i];

			// Skip if this channel is already in the graph
			if (graph.getChannel(hop.shortChannelId)) continue;

			// The destination of this hop (next node in forward direction)
			const nextNodeHex =
				i < hintRoute.length - 1
					? hintRoute[i + 1].pubkey.toString('hex')
					: destHex;

			// Create a synthetic graph channel.
			// nodeId1 = the hop's forwarding pubkey (upstream in backward Dijkstra)
			// The edge is stored under nextNodeHex so it is found when Dijkstra
			// visits the destination-side of this hop working backwards.
			const synthetic: IGraphChannel = {
				shortChannelId: hop.shortChannelId,
				nodeId1: hop.pubkey,
				nodeId2: hop.pubkey, // placeholder — resolved via hintDestMap
				features: Buffer.alloc(0),
				announcement: {} as IGraphChannel['announcement'],
				update1: {
					signature: Buffer.alloc(64),
					chainHash: Buffer.alloc(32),
					shortChannelId: hop.shortChannelId,
					timestamp: Math.floor(Date.now() / 1000),
					messageFlags: MESSAGE_FLAG_HTLC_MAX,
					channelFlags: 0,
					cltvExpiryDelta: hop.cltvExpiryDelta,
					htlcMinimumMsat: 0n,
					feeBaseMsat: hop.feeBaseMsat,
					feeProportionalMillionths: hop.feeProportionalMillionths,
					htlcMaximumMsat: 0xffffffffffffffffn
				},
				update2: {
					signature: Buffer.alloc(64),
					chainHash: Buffer.alloc(32),
					shortChannelId: hop.shortChannelId,
					timestamp: Math.floor(Date.now() / 1000),
					messageFlags: MESSAGE_FLAG_HTLC_MAX,
					channelFlags: 0,
					cltvExpiryDelta: hop.cltvExpiryDelta,
					htlcMinimumMsat: 0n,
					feeBaseMsat: hop.feeBaseMsat,
					feeProportionalMillionths: hop.feeProportionalMillionths,
					htlcMaximumMsat: 0xffffffffffffffffn
				}
			};
			const pubkeyHex = hop.pubkey.toString('hex');

			// Index by the destination (next node key) for backward Dijkstra
			const existing = syntheticEdges.get(nextNodeHex) ?? [];
			existing.push({
				channel: synthetic,
				scidHex: hop.shortChannelId.toString('hex'),
				node1Hex: pubkeyHex,
				node2Hex: pubkeyHex
			});
			syntheticEdges.set(nextNodeHex, existing);
		}
	}

	return syntheticEdges;
}

/**
 * Build a map from SCID to the hop pubkey (upstream node in backward Dijkstra).
 * Used to identify synthetic hint edges and resolve the upstream node.
 */
function buildHintDestinationMap(
	hints: IRoutingHintHop[][],
	graph: NetworkGraph,
	destination: Buffer
): Map<string, string> {
	const destMap = new Map<string, string>();
	const destHex = destination.toString('hex');

	for (const hintRoute of hints) {
		for (let i = 0; i < hintRoute.length; i++) {
			const hop = hintRoute[i];
			// Announced channel: buildSyntheticEdges deferred to the graph and
			// made no synthetic edge, so the SCID must not be claimed here
			// either. A stale claim flips the graph copy into hint-edge
			// semantics during traversal (upstream = nodeId1), which turns the
			// edge into a dead self-loop whenever the destination IS nodeId1,
			// killing the very channel the hint advertises.
			if (graph.getChannel(hop.shortChannelId)) continue;
			// The node this hop leads to: next hop in the hint, or the final destination
			const nextNodeHex =
				i < hintRoute.length - 1
					? hintRoute[i + 1].pubkey.toString('hex')
					: destHex;
			// Map SCID → nextNode so we know where this hint edge leads
			destMap.set(hop.shortChannelId.toString('hex'), nextNodeHex);
		}
	}

	return destMap;
}

// ── Local Channel Helpers ────────────────────────────────────────────

/**
 * A usable channel owned by the source node. These let pathfinding route over
 * our own channels — most importantly a direct payment to a channel peer —
 * even when the channel is not in the public gossip graph (e.g. private or not
 * yet announced). This matches LND/CLN/LDK, which always route over local
 * channels regardless of announcement.
 */
export interface ILocalChannelEdge {
	/** Short channel ID (real SCID or alias). */
	shortChannelId: Buffer;
	/** The channel peer's node id (the far end of the channel). */
	peer: Buffer;
	/** Spendable outbound capacity in millisatoshis. */
	outboundMsat: bigint;
	/** Minimum HTLC the channel accepts (default 0). */
	htlcMinimumMsat?: bigint;
	/** CLTV delta to apply on our outgoing hop (default 0 — we originate). */
	cltvExpiryDelta?: number;
}

/**
 * Build a synthetic graph edge for a local channel: source → peer. The edge is
 * keyed by the peer (its destination side) for the backward Dijkstra, and its
 * upstream node is the source — resolved via nodeId1 in the destMap branch.
 */
function makeLocalChannelEdge(
	source: Buffer,
	lc: ILocalChannelEdge
): IGraphChannel {
	const update = {
		signature: Buffer.alloc(64),
		chainHash: Buffer.alloc(32),
		shortChannelId: lc.shortChannelId,
		timestamp: Math.floor(Date.now() / 1000),
		messageFlags: MESSAGE_FLAG_HTLC_MAX,
		channelFlags: 0,
		cltvExpiryDelta: lc.cltvExpiryDelta ?? 0,
		htlcMinimumMsat: lc.htlcMinimumMsat ?? 0n,
		feeBaseMsat: 0, // we never charge ourselves on our own outgoing channel
		feeProportionalMillionths: 0,
		htlcMaximumMsat: lc.outboundMsat
	};
	return {
		shortChannelId: lc.shortChannelId,
		nodeId1: source, // upstream (us) — used when this edge matches the destMap branch
		nodeId2: lc.peer,
		features: Buffer.alloc(0),
		announcement: {} as IGraphChannel['announcement'],
		update1: update,
		update2: update
	};
}

/** The edges a search adds to the gossip graph (see buildEdgeOverlay). */
export interface IEdgeOverlay {
	syntheticEdges: Map<string, IGraphEdge[]>;
	hintDestMap: Map<string, string>;
	shadowedScids: Set<string>;
	localFirstHopScids: Set<string> | null;
}

/**
 * Combine routing-hint synthetic edges and local-channel edges into a single
 * overlay (edges keyed by destination-side node, plus a SCID→destination map)
 * that the backward Dijkstra merges with the gossip graph.
 */
export function buildEdgeOverlay(
	graph: NetworkGraph,
	source: Buffer,
	destination: Buffer,
	routingHints?: IRoutingHintHop[][],
	localChannels?: ILocalChannelEdge[]
): IEdgeOverlay {
	const syntheticEdges = new Map<string, IGraphEdge[]>();
	const hintDestMap = new Map<string, string>();
	// SCIDs whose graph copy must be skipped during traversal because a local
	// overlay edge replaces it. Only local channels ever shadow a graph entry;
	// routing hints defer to the graph when the SCID is announced.
	const shadowedScids = new Set<string>();
	// When a NON-EMPTY local-channel overlay is supplied, it is the COMPLETE
	// set of first hops the source can use: a graph edge leaving the source
	// whose SCID is not a current local channel is stale (closed, spliced
	// away, or never ours), and using it plans routes and MPP parts against
	// gossip capacity the source cannot dispatch on. Null when no overlay was
	// given OR it is empty: advisory surfaces (queryRoute, estimatePayment)
	// legitimately compute hypothetical graph-only routes for a node holding
	// no usable channels, and an empty set would turn every such query into
	// no-route. A channel that takes HTLCs but can send nothing is still in
	// the overlay, at zero outbound, so its own graph copy never stands in for
	// it.
	const localFirstHopScids: Set<string> | null =
		localChannels && localChannels.length > 0
			? new Set(localChannels.map((lc) => lc.shortChannelId.toString('hex')))
			: null;

	if (routingHints) {
		// A hint route can begin at the SENDER itself: invoices hint the
		// destination's channels, so when we are the destination's direct peer
		// the hint's forwarding node is us. A synthetic edge for that hop
		// carries no capacity bound, so it would admit ANY amount across our
		// own channel, bypassing the bounded local-channel edges that model
		// what we can actually send — the payment then dies locally in
		// addHtlc instead of splitting via MPP (#254). Drop leading self-hops:
		// the local edges cover source → peer authoritatively, and a route
		// through the remaining tail (if any) reaches its entry point over
		// graph/local edges.
		const trimmedHints: IRoutingHintHop[][] = [];
		for (const hintRoute of routingHints) {
			let start = 0;
			while (
				start < hintRoute.length &&
				hintRoute[start].pubkey.equals(source)
			) {
				start++;
			}
			const rest = start === 0 ? hintRoute : hintRoute.slice(start);
			if (rest.length > 0) trimmedHints.push(rest);
		}
		for (const [k, v] of buildSyntheticEdges(
			trimmedHints,
			graph,
			destination
		)) {
			syntheticEdges.set(k, [...(syntheticEdges.get(k) ?? []), ...v]);
		}
		for (const [k, v] of buildHintDestinationMap(
			trimmedHints,
			graph,
			destination
		)) {
			hintDestMap.set(k, v);
		}
	}

	if (localChannels) {
		const sourceHex = source.toString('hex');
		for (const lc of localChannels) {
			// The owner is authoritative about its own channel. The graph copy
			// advertises htlc_maximum_msat — a public ceiling routinely far
			// above the channel's CURRENT spendable liquidity — plus our own
			// advertised fee, which we do not charge ourselves. The local edge
			// (real spendable outbound, zero self-fee) therefore ALWAYS stands
			// in for a source-owned SCID, shadowing any announced graph copy
			// during traversal: planning against the advertised maximum sized
			// single-path routes AND MPP parts the channel then refused in
			// addHtlc (#254 review). This subsumes the previously special-cased
			// situations — a missing own-side update, and the BOLT 7 disable
			// bit (an advertisement to THIRD PARTIES; the owner always routes
			// over its own channels, matching LND/CLN/LDK).
			const scidHex = lc.shortChannelId.toString('hex');
			if (graph.getChannel(lc.shortChannelId)) {
				shadowedScids.add(scidHex);
			}
			const peerHex = lc.peer.toString('hex');
			const edge: IGraphEdge = {
				channel: makeLocalChannelEdge(source, lc),
				scidHex,
				node1Hex: sourceHex,
				node2Hex: peerHex
			};
			syntheticEdges.set(peerHex, [
				...(syntheticEdges.get(peerHex) ?? []),
				edge
			]);
			hintDestMap.set(scidHex, peerHex);
		}
	}

	return { syntheticEdges, hintDestMap, shadowedScids, localFirstHopScids };
}

// ── Route Finding ───────────────────────────────────────────────────

interface IPredecessor {
	channel: IGraphChannel;
	nextNodeId: string;
	amountMsat: bigint;
	cltvValue: number;
	feeBaseMsat: number;
	feeProportionalMillionths: number;
	cltvExpiryDelta: number;
}

/** Default maximum CLTV lockup budget in blocks (~2 weeks). */
const DEFAULT_MAX_CLTV_EXPIRY = 2016;

/**
 * Everything a route search reads besides the amount, so the searches of
 * one multi-path payment share a single overlay.
 */
interface IRouteSearch {
	graph: NetworkGraph;
	sourceHex: string;
	destHex: string;
	finalCltvExpiry: number;
	maxHops: number;
	maxCltvExpiry: number;
	overlay: IEdgeOverlay;
	excludedChannels?: Set<string>;
	missionControl?: MissionControl;
	currentTimestamp?: number;
	policyOverrides?: TPolicyOverrides;
	maxFeeMsat?: bigint;
	/** Rank by failure history only, leaving liquidity estimates out. */
	ignoreLiquidity?: boolean;
}

/**
 * Find a route from source to destination through the network graph.
 *
 * Uses Dijkstra's algorithm working backwards from destination.
 * Returns null if no path found.
 *
 * @param graph - The network graph
 * @param source - 33-byte source node public key
 * @param destination - 33-byte destination node public key
 * @param amountMsat - Amount to deliver to destination (in millisatoshis)
 * @param finalCltvExpiry - CLTV expiry for the final hop
 * @param maxHops - Maximum number of hops (default 20)
 * @param maxFeeMsat - Fee the caller will pay. Reliability is given up for a
 *   cheaper route before the fee goes over it; a route over it is returned
 *   only when no search finds one within it, so the caller still checks.
 */
export function findRoute(
	graph: NetworkGraph,
	source: Buffer,
	destination: Buffer,
	amountMsat: bigint,
	finalCltvExpiry: number,
	maxHops: number = DEFAULT_MAX_HOPS,
	excludedChannels?: Set<string>,
	missionControl?: MissionControl,
	maxCltvExpiry: number = DEFAULT_MAX_CLTV_EXPIRY,
	routingHints?: IRoutingHintHop[][],
	currentTimestamp?: number,
	localChannels?: ILocalChannelEdge[],
	policyOverrides?: TPolicyOverrides,
	maxFeeMsat?: bigint
): IRoute | null {
	return searchRoute(
		{
			graph,
			sourceHex: source.toString('hex'),
			destHex: destination.toString('hex'),
			finalCltvExpiry,
			maxHops,
			maxCltvExpiry,
			// Overlay edges: routing-hint private channels + our own local channels
			// (so a direct payment to a channel peer routes even when unannounced).
			overlay: buildEdgeOverlay(
				graph,
				source,
				destination,
				routingHints,
				localChannels
			),
			excludedChannels,
			missionControl,
			currentTimestamp,
			policyOverrides,
			maxFeeMsat
		},
		amountMsat
	);
}

/**
 * The search behind findRoute and findMultiPathRoute. With usedCapacity,
 * each channel's limit is reduced by what earlier parts of a multi-path
 * payment already route over it.
 */
function searchRoute(
	search: IRouteSearch,
	amountMsat: bigint,
	usedCapacity?: Map<string, bigint>
): IRoute | null {
	return rankedWithinCap(search, search.maxFeeMsat, (ranked) =>
		searchCheapestRoute(ranked, amountMsat, usedCapacity)
	);
}

/**
 * Run a search with less and less reliability scoring until it finds a result
 * within the fee cap; failing that, the unscored one.
 *
 * Each node keeps only its cheapest path. A penalty can make that a path
 * needing more than an upstream channel carries, and drop the penalized one
 * that fits; it can also make it one whose fee is over the cap. Penalties only
 * rank routes, so they must not cost a payment a route it could have made.
 */
function rankedWithinCap<T extends { totalFeeMsat: bigint }>(
	search: IRouteSearch,
	maxFeeMsat: bigint | undefined,
	run: (ranked: IRouteSearch) => T | null
): T | null {
	const scored = run(search);
	if (!search.missionControl) return scored;
	const fits = (found: T | null): found is T =>
		found !== null &&
		(maxFeeMsat === undefined || found.totalFeeMsat <= maxFeeMsat);
	if (fits(scored)) return scored;
	const unscored = (): T | null =>
		run({ ...search, missionControl: undefined });
	// With no route at all, the unscored search goes first: when it finds none
	// either, most often there is none, and a third search is not worth its time.
	const fallback = scored ? undefined : unscored();
	if (fallback === null) return null;
	// Failure history outlasts the liquidity estimates.
	const byHistory = run({ ...search, ignoreLiquidity: true });
	if (fits(byHistory)) return byHistory;
	return fallback ?? unscored() ?? byHistory ?? scored;
}

function searchCheapestRoute(
	search: IRouteSearch,
	amountMsat: bigint,
	usedCapacity?: Map<string, bigint>
): IRoute | null {
	const {
		graph,
		sourceHex,
		destHex,
		finalCltvExpiry,
		maxHops,
		maxCltvExpiry,
		excludedChannels,
		missionControl,
		currentTimestamp,
		policyOverrides,
		ignoreLiquidity
	} = search;
	const { syntheticEdges, hintDestMap, shadowedScids, localFirstHopScids } =
		search.overlay;

	if (sourceHex === destHex) {
		return null;
	}

	// Best known cost to reach each node (working backwards from dest)
	const bestCost = new Map<string, bigint>();
	// Predecessor map: for each node, the channel/info used to reach it
	const predecessors = new Map<string, IPredecessor>();

	const heap = new MinHeap();

	// Seed with destination
	heap.push({
		cost: amountMsat,
		nodeId: destHex,
		amountMsat,
		cltvValue: finalCltvExpiry,
		hops: 0
	});
	bestCost.set(destHex, amountMsat);

	while (heap.size > 0) {
		const current = heap.pop()!;

		// If we already found a better path to this node, skip
		const known = bestCost.get(current.nodeId);
		if (known !== undefined && current.cost > known) {
			continue;
		}

		// Reached source — we're done
		if (current.nodeId === sourceHex) {
			break;
		}

		if (current.hops >= maxHops) {
			continue;
		}

		// Explore all adjacent channels — merge gossip graph + synthetic hint edges.
		// An overlay edge claims its SCID: skip the graph copy so the synthetic
		// edge (a private hint, or a local channel shadowing a graph entry that
		// is missing our own update) is the single description of that channel.
		const allGraphEdges = graph.getNodeEdges(current.nodeId);
		const graphEdges =
			shadowedScids.size > 0
				? allGraphEdges.filter((edge) => !shadowedScids.has(edge.scidHex))
				: allGraphEdges;
		const hintEdges = syntheticEdges.get(current.nodeId);
		const edges = hintEdges ? [...graphEdges, ...hintEdges] : graphEdges;

		for (const { channel, scidHex, node1Hex, node2Hex } of edges) {
			// Skip excluded channels (used for payment retry)
			if (excludedChannels && excludedChannels.has(scidHex)) {
				continue;
			}

			// For synthetic hint channels, resolve the upstream node from the hint map
			const hintDest = hintDestMap.get(scidHex);
			let upstreamNodeHex: string;
			let update: typeof channel.update1;

			if (hintDest !== undefined) {
				// Synthetic hint channel: the hop pubkey is the upstream node
				upstreamNodeHex = node1Hex;
				update = channel.update1;
				// Only use this edge if it leads to the current node
				if (hintDest !== current.nodeId) continue;
			} else {
				// The upstream node is the one that is NOT current
				const isCurrentNode2 = current.nodeId === node2Hex;
				upstreamNodeHex = isCurrentNode2 ? node1Hex : node2Hex;

				// The upstream node uses the update for its direction.
				update = isCurrentNode2 ? channel.update1 : channel.update2;

				// With a local overlay, only CURRENT local channels may serve as
				// the source's first hop: a stale source-adjacent graph entry
				// (closed or spliced-away SCID the graph has not pruned) would
				// otherwise size the hop (or an MPP part) by advertised gossip
				// capacity the source cannot dispatch on.
				if (
					localFirstHopScids !== null &&
					upstreamNodeHex === sourceHex &&
					!localFirstHopScids.has(scidHex)
				) {
					continue;
				}
			}

			// A retry's payment-scoped policy for this edge replaces the
			// graph's copy (issue #1056); the graph itself is never written
			// from a failure (issue #182).
			update = policyFor(
				update,
				policyOverrides,
				scidHex,
				upstreamNodeHex,
				current.nodeId
			);
			if (!update) continue;

			// Skip disabled channels
			if ((update.channelFlags & CHANNEL_FLAG_DISABLED) !== 0) continue;

			// Skip stale channel_updates (>2 weeks old per BOLT 7) — but not synthetic hints
			if (currentTimestamp !== undefined && hintDest === undefined) {
				const staleCutoff = currentTimestamp - DEFAULT_PRUNE_MAX_AGE;
				if (update.timestamp < staleCutoff) continue;
			}

			// Check amount bounds, less what earlier MPP parts already use
			if (current.amountMsat < update.htlcMinimumMsat) continue;
			const htlcMaximumMsat =
				(update.messageFlags & MESSAGE_FLAG_HTLC_MAX) !== 0
					? update.htlcMaximumMsat
					: undefined;
			const used = usedCapacity?.get(scidHex) ?? 0n;
			if (usedCapacity) {
				const maxCapacity = htlcMaximumMsat ?? 0xffffffffffffffffn;
				const availableCapacity = maxCapacity > used ? maxCapacity - used : 0n;
				if (current.amountMsat > availableCapacity) continue;
			} else if (
				htlcMaximumMsat !== undefined &&
				current.amountMsat > htlcMaximumMsat
			) {
				continue;
			}

			// Calculate fee and new amount that upstream must forward
			const fee = calculateFee(
				current.amountMsat,
				update.feeBaseMsat,
				update.feeProportionalMillionths
			);
			const newAmount = current.amountMsat + fee;
			// The sender applies no delta of its own: its outgoing HTLC uses the
			// downstream node's CLTV directly, so the source edge adds nothing
			// to the lockup.
			const newCltv =
				upstreamNodeHex === sourceHex
					? current.cltvValue
					: current.cltvValue + update.cltvExpiryDelta;

			// CLTV budget check: prune routes exceeding max lockup (Fix 3.4)
			if (newCltv > maxCltvExpiry) continue;

			// Cost accumulates along the path, so a penalty weighs on every
			// route through its edge. Each edge also strictly raises the cost,
			// which keeps the predecessor map free of cycles.
			let newCost = current.cost + fee + HOP_PENALTY_MSAT;
			const existingBest = bestCost.get(upstreamNodeHex);
			// Penalties only add to the cost, so an edge already too dear is
			// dropped before they are worked out.
			if (existingBest !== undefined && newCost >= existingBest) {
				continue;
			}
			if (missionControl) {
				const direction = edgeDirection(upstreamNodeHex, current.nodeId);
				// Parts of one payment on the same channel need their sum.
				const carried = current.amountMsat + used;
				newCost += missionControl.getPenalty(scidHex, carried, direction);
				// We know the balance of our own channels, so the first hop is
				// a matter of the amount bounds above, not of chance.
				if (!ignoreLiquidity && upstreamNodeHex !== sourceHex) {
					const capacityMsat = advertisedCapacityMsat(channel);
					newCost += missionControl.getLiquidityPenalty(
						scidHex,
						direction,
						carried,
						capacityMsat
					);
					// The earlier parts were charged for their share already.
					if (used > 0n) {
						newCost -= missionControl.getLiquidityPenalty(
							scidHex,
							direction,
							used,
							capacityMsat
						);
					}
				}
				if (existingBest !== undefined && newCost >= existingBest) {
					continue;
				}
			}

			bestCost.set(upstreamNodeHex, newCost);
			predecessors.set(upstreamNodeHex, {
				channel,
				nextNodeId: current.nodeId,
				amountMsat: current.amountMsat,
				cltvValue: current.cltvValue,
				feeBaseMsat: update.feeBaseMsat,
				feeProportionalMillionths: update.feeProportionalMillionths,
				cltvExpiryDelta: update.cltvExpiryDelta
			});

			heap.push({
				cost: newCost,
				nodeId: upstreamNodeHex,
				amountMsat: newAmount,
				cltvValue: newCltv,
				hops: current.hops + 1
			});
		}
	}

	// Reconstruct path from source to destination
	if (!predecessors.has(sourceHex)) {
		return null;
	}

	const hops: IRouteHop[] = [];
	let currentNode = sourceHex;
	// A chain that revisits a node would loop here forever, adding hops
	// until memory runs out.
	const visited = new Set<string>([sourceHex]);

	while (currentNode !== destHex) {
		const pred = predecessors.get(currentNode);
		if (!pred) break;

		const hopNodeHex = pred.nextNodeId;
		if (visited.has(hopNodeHex)) return null;
		visited.add(hopNodeHex);
		// Look ahead: the hop's own forwarding fee comes from its own predecessor entry
		const hopPred = predecessors.get(hopNodeHex);

		hops.push({
			pubkey: Buffer.from(hopNodeHex, 'hex'),
			shortChannelId: Buffer.from(pred.channel.shortChannelId),
			amountToForwardMsat: pred.amountMsat,
			outgoingCltvValue: pred.cltvValue,
			cltvExpiryDelta: pred.cltvExpiryDelta,
			feeBaseMsat: hopPred ? hopPred.feeBaseMsat : 0,
			feeProportionalMillionths: hopPred ? hopPred.feeProportionalMillionths : 0
		});

		currentNode = hopNodeHex;
	}

	if (hops.length === 0) {
		return null;
	}

	// Final CLTV budget check on the reconstructed route (Fix 3.4)
	if (hops[0].outgoingCltvValue > maxCltvExpiry) {
		return null;
	}

	// totalAmountMsat = what the sender sends = what the first hop receives
	// (not bestCost[source] which incorrectly includes the source's own channel fee)
	const totalAmountMsat = hops[0].amountToForwardMsat;
	const totalFeeMsat = totalAmountMsat - amountMsat;

	let totalCltvDelta = 0;
	for (const hop of hops) {
		totalCltvDelta += hop.cltvExpiryDelta;
	}

	return {
		hops,
		totalAmountMsat,
		totalCltvDelta,
		totalFeeMsat
	};
}

// ── Multi-Path Route Finding ────────────────────────────────────────

export interface IMultiPathRoute {
	parts: IRoute[];
	totalAmountMsat: bigint;
	totalFeeMsat: bigint;
}

/**
 * Parts a multi-path payment may split into when the caller sets no bound and
 * the source holds no more local channels than this.
 */
const DEFAULT_MAX_MPP_PARTS = 4;

/**
 * Find multiple paths from source to destination that together deliver the
 * required amount. Iteratively finds single paths, deducting used capacity
 * from each channel to avoid reusing the same liquidity.
 *
 * Each part first tries the whole remaining amount. When that fails, the
 * amount is halved until a path is found, and that path is then widened to
 * the most its channels can still carry (fees included), so a part takes what
 * its first hop has left instead of a power-of-two fraction of the remainder.
 * With no `maxParts`, the bound is the larger of DEFAULT_MAX_MPP_PARTS and the
 * number of local channels, so a payment that needs one part per channel is
 * never refused by the default alone (issue #1922).
 *
 * With `maxFeeMsat`, reliability scoring is given up for a cheaper split before
 * the total fee goes over it, as findRoute does for one route.
 *
 * Returns null if the total deliverable amount across all paths is insufficient.
 */
export function findMultiPathRoute(
	graph: NetworkGraph,
	source: Buffer,
	destination: Buffer,
	amountMsat: bigint,
	finalCltvExpiry: number,
	maxParts?: number,
	maxHops: number = DEFAULT_MAX_HOPS,
	missionControl?: MissionControl,
	routingHints?: IRoutingHintHop[][],
	currentTimestamp?: number,
	localChannels?: ILocalChannelEdge[],
	excludedChannels?: Set<string>,
	maxCltvExpiry: number = DEFAULT_MAX_CLTV_EXPIRY,
	policyOverrides?: TPolicyOverrides,
	maxFeeMsat?: bigint
): IMultiPathRoute | null {
	const partBound =
		maxParts ?? Math.max(DEFAULT_MAX_MPP_PARTS, localChannels?.length ?? 0);
	// Every search below runs against the same graph, so they share one
	// overlay.
	const search: IRouteSearch = {
		graph,
		sourceHex: source.toString('hex'),
		destHex: destination.toString('hex'),
		finalCltvExpiry,
		maxHops,
		maxCltvExpiry,
		overlay: buildEdgeOverlay(
			graph,
			source,
			destination,
			routingHints,
			localChannels
		),
		excludedChannels,
		missionControl,
		currentTimestamp,
		policyOverrides
	};
	// Every part search ends unscored. When not even a first part was found,
	// another pass would only repeat the same searches.
	let unroutable = false;
	return rankedWithinCap(search, maxFeeMsat, (ranked) => {
		if (unroutable) return null;
		const parts: IRoute[] = [];
		const split = splitPayment(ranked, amountMsat, partBound, parts);
		unroutable = parts.length === 0;
		return split;
	});
}

/**
 * One pass of findMultiPathRoute under one kind of scoring. `parts` receives
 * the parts found, also when they do not add up to the amount.
 */
function splitPayment(
	search: IRouteSearch,
	amountMsat: bigint,
	partBound: number,
	parts: IRoute[]
): IMultiPathRoute | null {
	// Track used capacity per SCID to avoid reusing same liquidity
	const usedCapacity = new Map<string, bigint>();
	let remaining = amountMsat;

	for (let i = 0; i < partBound && remaining > 0n; i++) {
		// Try to route the full remaining amount first
		let route = searchRoute(search, remaining, usedCapacity);

		// If that fails, try halving the amount until we find a path or give up
		if (!route) {
			let tryAmount = remaining / 2n;
			for (let attempt = 0; attempt < 8 && tryAmount > 0n; attempt++) {
				route = searchRoute(search, tryAmount, usedCapacity);
				if (route) break;
				tryAmount = tryAmount / 2n;
			}
			// A halved part leaves the rest of its path's capacity to later
			// parts, which then run out before the amount does: two first
			// hops of 100k and 20k paying 115k spent four parts on 57.5k,
			// 28.75k, 14.375k and 7.1875k and failed. Widen the part to what
			// its path can carry.
			if (route) route = widenPart(search, route, remaining, usedCapacity);
		}

		if (!route) {
			break;
		}

		// The amount delivered by this path
		const deliveredMsat = route.hops[route.hops.length - 1].amountToForwardMsat;

		// Mark the used capacity on each channel in this route
		for (const hop of route.hops) {
			const scidHex = hop.shortChannelId.toString('hex');
			const current = usedCapacity.get(scidHex) ?? 0n;
			usedCapacity.set(scidHex, current + hop.amountToForwardMsat);
		}

		parts.push(route);
		remaining -= deliveredMsat;
	}

	if (remaining > 0n) {
		return null; // Could not deliver full amount
	}

	let totalAmountMsat = 0n;
	let totalFeeMsat = 0n;
	for (const part of parts) {
		totalAmountMsat += part.totalAmountMsat;
		totalFeeMsat += part.totalFeeMsat;
	}

	return { parts, totalAmountMsat, totalFeeMsat };
}

/**
 * The most `route`'s channels can still carry, less what earlier parts use,
 * as the amount arriving on each hop; null when a hop's channel cannot be
 * resolved the way the search resolved it.
 */
function routeHopCapacities(
	search: IRouteSearch,
	route: IRoute,
	usedCapacity: Map<string, bigint>
): bigint[] | null {
	const { syntheticEdges, hintDestMap } = search.overlay;
	const capacities: bigint[] = [];
	for (let i = 0; i < route.hops.length; i++) {
		const hop = route.hops[i];
		const scidHex = hop.shortChannelId.toString('hex');
		const upstreamHex =
			i === 0 ? search.sourceHex : route.hops[i - 1].pubkey.toString('hex');
		const downstreamHex = hop.pubkey.toString('hex');
		let update: IChannelUpdateMessage | undefined;
		const hintDest = hintDestMap.get(scidHex);
		if (hintDest !== undefined) {
			update = syntheticEdges
				.get(hintDest)
				?.find((edge) => edge.scidHex === scidHex)?.channel.update1;
		} else {
			const channel = search.graph.getChannel(hop.shortChannelId);
			if (!channel) return null;
			update =
				downstreamHex === channel.nodeId2.toString('hex')
					? channel.update1
					: channel.update2;
		}
		update = policyFor(
			update,
			search.policyOverrides,
			scidHex,
			upstreamHex,
			downstreamHex
		);
		if (!update) return null;
		const maximum =
			(update.messageFlags & MESSAGE_FLAG_HTLC_MAX) !== 0
				? update.htlcMaximumMsat ?? 0xffffffffffffffffn
				: 0xffffffffffffffffn;
		const used = usedCapacity.get(scidHex) ?? 0n;
		capacities.push(maximum > used ? maximum - used : 0n);
	}
	return capacities;
}

/**
 * The amount each hop of `route` carries when `deliveredMsat` reaches the
 * destination: hop i receives what hop i+1 receives plus hop i's own
 * forwarding fee, which is the fee policy a hop record carries.
 */
function hopAmountsFor(route: IRoute, deliveredMsat: bigint): bigint[] {
	const amounts = new Array<bigint>(route.hops.length);
	let amount = deliveredMsat;
	for (let i = route.hops.length - 1; i >= 0; i--) {
		amounts[i] = amount;
		if (i > 0) {
			amount += calculateFee(
				amount,
				route.hops[i - 1].feeBaseMsat,
				route.hops[i - 1].feeProportionalMillionths
			);
		}
	}
	return amounts;
}

/**
 * Grow a part found by halving to the largest delivered amount, at most
 * `remaining`, that every channel on its path can still carry with the fees
 * the hops charge for it, then search at that amount so the returned route is
 * one the same search would produce (the overlay and used capacity are
 * unchanged between the two calls). The halved route stands when nothing wider
 * routes.
 */
function widenPart(
	search: IRouteSearch,
	route: IRoute,
	remaining: bigint,
	usedCapacity: Map<string, bigint>
): IRoute {
	const delivered = route.hops[route.hops.length - 1].amountToForwardMsat;
	if (delivered >= remaining) return route;
	const capacities = routeHopCapacities(search, route, usedCapacity);
	if (!capacities) return route;
	const fits = (deliveredMsat: bigint): boolean =>
		hopAmountsFor(route, deliveredMsat).every(
			(amount, i) => amount <= capacities[i]
		);
	if (!fits(delivered)) return route;
	let low = delivered;
	let high = remaining;
	if (fits(high)) {
		low = high;
	} else {
		// Hop amounts only grow with the delivered amount, so the largest fit
		// sits between a delivered amount that fits and one that does not.
		while (high - low > 1n) {
			const mid = (low + high) / 2n;
			if (fits(mid)) low = mid;
			else high = mid;
		}
	}
	if (low <= delivered) return route;
	return searchRoute(search, low, usedCapacity) ?? route;
}

// ── Blinded Path Route Finding ──────────────────────────────────────

import type { IBlindedPath, IBlindedPayInfo } from '../onion/blinded-path';

/**
 * Find a route from `source` through a blinded path to the recipient.
 *
 * Convention (matches constructBlindedPath): blindedHops[0] corresponds to the
 * introduction node itself, blindedHops[1..] to the subsequent blinded hops,
 * and the last entry is the recipient. So we route normally to the introduction
 * node, attach its encrypted_recipient_data + the path's blinding_point to that
 * hop, then append the remaining blinded hops carrying only their encrypted
 * data (each derives its own blinding point downstream).
 *
 * The blinded section's aggregate fee/CLTV (payInfo) is paid at the
 * introduction node: we route `amountMsat + blindedFee` to it with
 * `finalCltvExpiry + payInfo.cltvExpiryDelta` of headroom, and the recipient
 * still receives exactly `amountMsat`. The payinfo is written by the payee,
 * so its fee is part of what the route reports as `totalFeeMsat` (public
 * hops plus the blinded section, issue #1001). Its htlc bounds apply to
 * `amountMsat`, the amount the RECIPIENT receives: every writer expresses
 * them net of the path's fees (LDK subtracts each relay fee, eclair seeds
 * the maximum with the invoice amount, CLN and LND take the post-fee
 * channel limits, and our own builder uses the peer's channel maximum),
 * so judging the fee-inclusive amount at the introduction node would refuse
 * every invoice whose maximum equals its amount. A maximum of 0 admits
 * nothing (no known writer emits one; the FFOR issuer maps 0 to 21M BTC).
 *
 * @param graph - The network graph
 * @param source - 33-byte source node public key
 * @param blindedPath - The blinded path to route through
 * @param payInfo - Aggregate pay parameters advertised for the blinded path
 * @param amountMsat - Amount to deliver to the recipient (in millisatoshis)
 * @param finalCltvExpiry - CLTV expiry delta for the final hop
 * @param maxHops - Maximum number of hops (default 20)
 * @param maxFeeMsat - Fee the caller will pay, blinded section included, as
 *   findRoute takes it
 * @returns Combined route, or null if there is no path to the introduction
 *   node or `amountMsat` falls outside the payinfo's htlc_minimum_msat /
 *   htlc_maximum_msat
 */
export function findRouteToBlindedPath(
	graph: NetworkGraph,
	source: Buffer,
	blindedPath: IBlindedPath,
	payInfo: IBlindedPayInfo,
	amountMsat: bigint,
	finalCltvExpiry: number,
	maxHops: number = DEFAULT_MAX_HOPS,
	excludedChannels?: Set<string>,
	missionControl?: MissionControl,
	localChannels?: ILocalChannelEdge[],
	maxCltvExpiry: number = DEFAULT_MAX_CLTV_EXPIRY,
	policyOverrides?: TPolicyOverrides,
	maxFeeMsat?: bigint
): IRoute | null {
	const hops = blindedPath.blindedHops;
	if (hops.length === 0) return null;

	// Aggregate fee charged across the blinded section, paid at the intro node.
	const blindedFeeMsat =
		BigInt(payInfo.feeBaseMsat) +
		(amountMsat * BigInt(payInfo.feeProportionalMillionths)) / 1_000_000n;
	const amountAtIntro = amountMsat + blindedFeeMsat;
	const cltvAtIntro = finalCltvExpiry + payInfo.cltvExpiryDelta;
	// The payinfo's htlc bounds are the blinded section's aggregate limits as
	// seen by the recipient, so they are judged on amountMsat and never on
	// the fee-inclusive amountAtIntro (see the doc comment). The decoder reads
	// both as plain u64s (there is no "absent" encoding), so a payee that
	// wrote a maximum of 0 admits nothing, as a relay with that policy would.
	if (
		amountMsat < payInfo.htlcMinimumMsat ||
		amountMsat > payInfo.htlcMaximumMsat
	) {
		return null;
	}

	const introNodeId = blindedPath.introductionNodeId;
	const sourceHex = source.toString('hex');
	const introHex = introNodeId.toString('hex');

	// Build the blinded tail: the introduction-node hop carries the path's
	// blinding point + its own encrypted data; later blinded hops carry only
	// their encrypted data. The recipient (last hop) gets exactly amountMsat.
	const tail: IRouteHop[] = hops.map((hop, i) => ({
		pubkey: hop.blindedNodeId,
		shortChannelId: Buffer.alloc(8), // blinded hops route via encrypted data
		amountToForwardMsat: i === 0 ? amountAtIntro : amountMsat,
		outgoingCltvValue: i === 0 ? cltvAtIntro : finalCltvExpiry,
		cltvExpiryDelta: 0,
		feeBaseMsat: 0,
		feeProportionalMillionths: 0,
		encryptedRecipientData: hop.encryptedData,
		...(i === 0 ? { blindingPoint: blindedPath.blindingPoint } : {})
	}));

	// If source IS the introduction node, the route is just the blinded tail,
	// but the intro hop's real pubkey is known (it's us routing onward).
	if (sourceHex === introHex) {
		// The blinded tail is the whole route, so the CLTV budget applies to
		// the introduction hop's delta the same way findRoute applies it to a
		// routed first hop (issue #737: a caller's absolute expiry ceiling).
		if (cltvAtIntro > maxCltvExpiry) return null;
		tail[0].pubkey = introNodeId;
		return {
			hops: tail,
			totalAmountMsat: amountAtIntro,
			totalCltvDelta: cltvAtIntro,
			totalFeeMsat: blindedFeeMsat
		};
	}

	// Otherwise route to the introduction node carrying amountAtIntro, then graft
	// the blinded tail on. The intro node is reached as a normal hop; we overlay
	// its blinded fields onto that final routed hop and append hops[1..].
	const routeToIntro = findRoute(
		graph,
		source,
		introNodeId,
		amountAtIntro,
		cltvAtIntro,
		maxHops - (hops.length - 1),
		excludedChannels,
		missionControl,
		maxCltvExpiry,
		undefined,
		undefined,
		// Use our local channel edges so a direct channel to the introduction node
		// is usable even when it isn't in the public gossip graph (interop, private).
		localChannels,
		policyOverrides,
		// The public hops may spend what the blinded section leaves of the cap.
		maxFeeMsat === undefined ? undefined : maxFeeMsat - blindedFeeMsat
	);
	if (!routeToIntro) return null;

	const introHop = routeToIntro.hops[routeToIntro.hops.length - 1];
	introHop.encryptedRecipientData = hops[0].encryptedData;
	introHop.blindingPoint = blindedPath.blindingPoint;

	const combinedHops = [...routeToIntro.hops, ...tail.slice(1)];

	// The fee is everything we send beyond what the recipient receives: the
	// public hops' fees (routeToIntro prices those against amountAtIntro) plus
	// the blinded section's own fee. Reporting only routeToIntro.totalFeeMsat
	// hid the payee-written part from every fee cap and every payment record
	// (a direct channel to the introduction node reported 0, issue #1001).
	return {
		hops: combinedHops,
		totalAmountMsat: routeToIntro.totalAmountMsat,
		totalCltvDelta: routeToIntro.totalCltvDelta,
		totalFeeMsat: routeToIntro.totalAmountMsat - amountMsat
	};
}
