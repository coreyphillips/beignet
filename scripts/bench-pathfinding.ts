/**
 * How often route selection finds a path that can carry the payment, with and
 * without liquidity estimates, over a real gossip graph.
 *
 *   npx ts-node scripts/bench-pathfinding.ts [snapshot file] [payments]
 *
 * Downloads the public Rapid Gossip Sync snapshot when no file is given. The
 * graph is real; channel balances are not public, so they are drawn at random
 * and only the simulated network reads them. Each payment retries as the node
 * does, leaving out the channels that refused it. "history" ranks by failure
 * history alone, as before liquidity estimates; both rankings see the same
 * balances, payees and amounts.
 */
import fs from 'fs';
import { MissionControl } from '../src/lightning/gossip/mission-control';
import { NetworkGraph } from '../src/lightning/gossip/network-graph';
import {
	edgeDirection,
	findRoute,
	ILocalChannelEdge
} from '../src/lightning/gossip/pathfinding';
import {
	applyRapidGossipSnapshot,
	fetchRapidGossipSnapshot
} from '../src/lightning/gossip/rapid-sync';
import { encodeShortChannelId } from '../src/lightning/gossip/types';

const ATTEMPTS = 4;
const AMOUNTS_SAT = [1_000, 10_000, 100_000, 1_000_000];
type Ranking = 'history' | 'liquidity';
type Balances = 'bimodal' | 'uniform';

function prng(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Balance of direction 0 as a share of the channel. */
function drawShare(rand: () => number, balances: Balances): number {
	if (balances === 'uniform') return rand();
	// Exponential fall-off from a random end: not the density the estimator
	// assumes, so the comparison does not hand it its own prior.
	const fromEnd = Math.min(1, -Math.log(1 - rand()) * 0.15);
	return rand() < 0.5 ? fromEnd : 1 - fromEnd;
}

interface IChannelState {
	capacity: number;
	balance: [number, number];
}

function drawNetwork(
	graph: NetworkGraph,
	balances: Balances,
	capacityFactor: number
): Map<string, IChannelState> {
	const rand = prng(7);
	const network = new Map<string, IChannelState>();
	for (const channel of graph.getAllChannels()) {
		const advertised = Math.max(
			Number(channel.update1?.htlcMaximumMsat ?? 0n),
			Number(channel.update2?.htlcMaximumMsat ?? 0n)
		);
		const capacity = advertised * capacityFactor;
		const first = capacity * drawShare(rand, balances);
		network.set(channel.shortChannelId.toString('hex'), {
			capacity,
			balance: [first, capacity - first]
		});
	}
	return network;
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? NaN;
}

function simulate(
	graph: NetworkGraph,
	source: Buffer,
	localChannels: ILocalChannelEdge[],
	payees: Buffer[],
	amountMsat: bigint,
	ranking: Ranking,
	network: Map<string, IChannelState>
): string {
	const history = new MissionControl(
		ranking === 'history'
			? { liquidityPenaltyMsat: 0, liquidityPenaltyAmountMsat: 0 }
			: undefined
	);
	const own = new Set(
		localChannels.map((c) => c.shortChannelId.toString('hex'))
	);
	let first = 0;
	let paid = 0;
	let attempts = 0;
	let searches = 0;
	let searchMs = 0;
	const feesPpm: number[] = [];
	for (const payee of payees) {
		const excluded = new Set<string>();
		for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
			const started = process.hrtime.bigint();
			const route = findRoute(
				graph,
				source,
				payee,
				amountMsat,
				40,
				20,
				excluded,
				history,
				undefined,
				undefined,
				undefined,
				localChannels
			);
			searchMs += Number(process.hrtime.bigint() - started) / 1e6;
			searches++;
			if (!route) break;
			attempts++;
			const legs = route.hops.map((hop, i) => ({
				scid: hop.shortChannelId.toString('hex'),
				direction: edgeDirection(
					(i === 0 ? source : route.hops[i - 1].pubkey).toString('hex'),
					hop.pubkey.toString('hex')
				),
				amount: hop.amountToForwardMsat
			}));
			const remote = legs.filter((leg) => !own.has(leg.scid));
			const refusedAt = remote.findIndex(
				(leg) =>
					network.get(leg.scid)!.balance[leg.direction] < Number(leg.amount)
			);
			if (refusedAt === -1) {
				for (const { scid, direction, amount } of remote) {
					const balance = network.get(scid)!.balance;
					balance[direction] -= Number(amount);
					balance[direction ^ 1] += Number(amount);
					history.recordSuccess(scid);
					if (ranking === 'liquidity') {
						history.recordSettled(scid, direction, amount);
					}
				}
				if (attempt === 0) first++;
				paid++;
				feesPpm.push((Number(route.totalFeeMsat) / Number(amountMsat)) * 1e6);
				break;
			}
			const refused = remote[refusedAt];
			excluded.add(refused.scid);
			if (ranking === 'liquidity') {
				for (const leg of remote.slice(0, refusedAt)) {
					history.recordForwarded(leg.scid, leg.direction, leg.amount);
				}
				history.recordRefused(refused.scid, refused.direction, refused.amount);
				history.recordFailure(refused.scid, refused.amount, refused.direction);
			} else {
				history.recordFailure(refused.scid);
			}
		}
	}
	const pct = (n: number): string =>
		((100 * n) / payees.length).toFixed(1).padStart(5) + '%';
	return [
		pct(first),
		pct(paid),
		(attempts / payees.length).toFixed(2).padStart(8),
		median(feesPpm).toFixed(0).padStart(10),
		(searchMs / Math.max(1, searches)).toFixed(1).padStart(9)
	].join('  ');
}

async function main(): Promise<void> {
	const [file, count] = process.argv.slice(2);
	const snapshot = file
		? fs.readFileSync(file)
		: await fetchRapidGossipSnapshot();
	const graph = new NetworkGraph();
	const applied = applyRapidGossipSnapshot(graph, snapshot);
	console.log(applied);

	const rand = prng(42);
	const nodes = graph.getAllNodeIds();
	const byDegree = [...nodes].sort(
		(a, b) =>
			graph.getNodeEdges(b.toString('hex')).length -
			graph.getNodeEdges(a.toString('hex')).length
	);
	// A wallet with three channels to well-connected peers.
	const source = Buffer.alloc(33, 1);
	source[0] = 2;
	const localChannels = [5, 20, 60].map((rank, i) => ({
		shortChannelId: encodeShortChannelId({
			block: 16_000_000 + i,
			txIndex: 1,
			outputIndex: 0
		}),
		peer: byDegree[rank],
		outboundMsat: 100_000_000_000n
	}));
	const payees = Array.from(
		{ length: Number(count ?? 500) },
		() => byDegree[Math.floor(rand() * Math.min(3_000, byDegree.length))]
	);

	console.log(
		'balances  capacity  amount(sat)  ranking     first   paid  attempts  fee(ppm)  ms/search'
	);
	for (const [balances, factor] of [
		['bimodal', 1],
		['uniform', 1],
		// Nodes that advertise under half their capacity as the maximum HTLC.
		['bimodal', 2.2]
	] as Array<[Balances, number]>) {
		for (const amountSat of AMOUNTS_SAT) {
			for (const ranking of ['history', 'liquidity'] as Ranking[]) {
				console.log(
					balances.padEnd(8),
					` x${factor}`.padEnd(9),
					String(amountSat).padStart(11),
					'',
					ranking.padEnd(9),
					simulate(
						graph,
						source,
						localChannels,
						payees,
						BigInt(amountSat) * 1000n,
						ranking,
						drawNetwork(graph, balances, factor)
					)
				);
			}
		}
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
