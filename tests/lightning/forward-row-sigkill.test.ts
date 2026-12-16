/**
 * Issue #2240: a forward's history row across the two windows it was lost in,
 * each with the forwarder's process killed by SIGKILL there
 * (helpers/forward-row-crash-child.ts) and every node started again from the
 * files it left.
 *
 * - The downstream preimage is committed, and the outgoing overlay entry is
 *   not on disk as fulfilled. The incoming leg settles from the preimage
 *   before the outgoing peer is back, and its fulfil then brings the row.
 * - The payer took the fulfil over a channel of the private splice profile,
 *   and the forward's link is still on disk.
 */

import { spawn } from 'child_process';
import { expect } from 'chai';
import fs from 'fs';
import path from 'path';
import { sha256 } from '../../src/lightning/crypto/provider';
import type { IForwardingEvent } from '../../src/lightning/storage/types';
import { ASSET, withPaymentsSwitch } from './helpers/asset-payments-round';
import { profileForwardWorld } from './helpers/asset-payments-forward';
import {
	FORWARD_CARRIER_MSAT,
	forwardChainWorld
} from './helpers/auxiliary-forward-world';
import {
	FORWARD_MSAT,
	INCOMING_UNITS,
	OUTGOING_UNITS,
	incomingWorth,
	listenBob,
	reopenScene,
	rounds,
	shapeName,
	type Shape
} from './helpers/auxiliary-forward-scene';
import { withAssetForwards, withAssetOpens } from './helpers/auxiliary-nodes';
import { reopenTypePair, scratch } from './helpers/channel-type-pairs';
import type {
	IOverlayCrash,
	IProfileCrash
} from './helpers/forward-row-crash-child';

const CHILD = path.join(__dirname, 'helpers', 'forward-row-crash-child.ts');

/** Run the child to its death, its temporary files under `dir`, and read what it left. */
async function killedIn<T>(dir: string, args: string[]): Promise<T> {
	const out = path.join(dir, 'left.json');
	const child = spawn(
		process.execPath,
		['-r', 'ts-node/register', CHILD, args[0], out, ...args.slice(1)],
		{
			cwd: path.join(__dirname, '..', '..'),
			env: { ...process.env, TMPDIR: dir },
			stdio: ['ignore', 'ignore', 'pipe']
		}
	);
	let said = '';
	child.stderr.on('data', (chunk) => (said += String(chunk)));
	const signal = await new Promise((resolve, reject) => {
		child.on('error', reject);
		child.on('close', (_code, by) => resolve(by));
	});
	expect(signal, said).to.equal('SIGKILL');
	return JSON.parse(fs.readFileSync(out, 'utf8')) as T;
}

describe("a forward's history row, its process killed before the row (issue #2240)", function () {
	this.timeout(480_000);
	withAssetOpens();
	withAssetForwards();
	const world = forwardChainWorld();
	const s = scratch('forward-row-sigkill-');
	afterEach(() => {
		world.dispose();
		s.release();
	});

	for (const shape of [
		['ordinary', 'asset'],
		['asset', 'ordinary'],
		['asset', 'asset']
	] as Shape[])
		it(`${shapeName(
			shape
		)}, killed once the downstream preimage is committed: the incoming leg settles before the outgoing peer is back, whose fulfil brings one row, also after one more stop between the two, and no more come after another restart`, async () => {
			const left = await killedIn<IOverlayCrash>(s.dir(), [
				'overlay',
				...shape
			]);
			const scene = await reopenScene(world, left.world);
			const { w } = scene;
			const rows = (): IForwardingEvent[] => w.hosts.bob.node.listForwards();
			const paid = (): boolean =>
				w.hosts.alice.node.getPayment(Buffer.from(left.paymentHash, 'hex'))
					?.status === 'COMPLETED';
			expect(paid()).to.equal(false);
			expect(rows()).to.deep.equal([]);

			await world.reconnect(w, 'in');
			await rounds('the settle reaches Alice', paid);
			expect(rows()).to.deep.equal([]);
			expect(scene.forwarded).to.deep.equal([]);
			// What the settle kept of the row is on disk too.
			await world.restartBob(w, left.world.tag, { reconnect: ['in'] });
			listenBob(scene);
			expect(rows()).to.deep.equal([]);

			await world.reconnect(w, 'out');
			await rounds('the row is written', () => rows().length > 0);
			expect(rows()).to.have.length(1);
			const [inKind, outKind] = shape;
			expect(rows()[0]).to.deep.include({
				auxiliary: true,
				inChannelId: left.world.inChannel,
				outChannelId: left.world.outChannel,
				amountInMsat: incomingWorth(shape),
				amountOutMsat: FORWARD_MSAT,
				feeMsat: incomingWorth(shape) - FORWARD_MSAT,
				...(inKind === 'asset' && {
					inAuxiliaryAmount: INCOMING_UNITS,
					inWireAmountMsat: FORWARD_CARRIER_MSAT
				}),
				...(outKind === 'asset' && {
					outAuxiliaryAmount: OUTGOING_UNITS,
					outWireAmountMsat: FORWARD_CARRIER_MSAT
				})
			});
			expect(scene.forwarded).to.have.length(1);

			await world.restartBob(w, left.world.tag);
			await world.mine(w, 1);
			expect(rows()).to.have.length(1);
		});

	it('profile in, plain final out, killed once the payer took the fulfil and before the link is deleted: the link goes with one row, and no more come after another restart', async () => {
		const left = await killedIn<IProfileCrash>(s.dir(), ['profile']);
		await withPaymentsSwitch(async () => {
			const preimage = Buffer.from(left.preimage, 'hex');
			const w = await profileForwardWorld(s, {
				generation: 5,
				typePair: reopenTypePair(s, left.pair),
				// The stand-in lane as the killed process had it: one add, fulfilled.
				outLane: (lane) => {
					lane.next = 1n;
					lane.ledger.set(sha256(preimage).toString('hex'), preimage);
				}
			});
			await w.block();
			expect(w.links()).to.deep.equal([]);
			expect(w.history()).to.have.length(1);
			expect(w.history()[0]).to.deep.include({
				auxiliary: true,
				inChannelId: w.p.id,
				outChannelId: w.outLane.id.toString('hex'),
				amountInMsat: 6_000n,
				amountOutMsat: 5_000n,
				feeMsat: 1_000n,
				inAllocations: [{ assetId: ASSET, units: 7n }]
			});
			expect(w.outLane.adds).to.deep.equal([]);
			expect(w.cFulfilled).to.deep.equal([]);

			await w.restart();
			await w.block();
			expect(w.history()).to.have.length(1);
			w.close();
		});
	});
});
