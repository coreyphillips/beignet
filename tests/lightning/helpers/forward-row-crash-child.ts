/**
 * The forwarder that dies in each window of issue #2240. NOT a test file:
 * spawned by forward-row-sigkill.test.ts as
 *
 *   node -r ts-node/register forward-row-crash-child.ts <window> <out> [in] [out]
 *
 * It runs every node of the forward on database files, writes to <out> what
 * the parent needs to start them again, and kills itself with SIGKILL at the
 * window's boundary. Any other way out is an exit code the parent refuses.
 */

import fs from 'fs';
import {
	saveForwardWorld,
	forwardChainWorld,
	type ISavedForwardWorld
} from './auxiliary-forward-world';
import { openScene, rounds, type Shape } from './auxiliary-forward-scene';
import { profileForwardWorld, stopProfileB } from './asset-payments-forward';
import { preimageOf, withPaymentsSwitch } from './asset-payments-round';
import {
	saveTypePair,
	scratch,
	type ISavedTypePair
} from './channel-type-pairs';

/** What the `overlay` window leaves the parent. */
export interface IOverlayCrash {
	world: ISavedForwardWorld;
	paymentHash: string;
}
/** What the `profile` window leaves the parent. */
export interface IProfileCrash {
	pair: ISavedTypePair;
	preimage: string;
}

function die(): never {
	process.kill(process.pid, 'SIGKILL');
	for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
}

/** Window 1: right after the commit of the downstream preimage. */
async function overlay(out: string, shape: Shape): Promise<void> {
	const tag = `fwd-row-kill-${shape.join('-')}`;
	const s = await openScene(forwardChainWorld(), tag, shape, {
		world: { aliceOnFile: true, carolOnFile: true }
	});
	const left: IOverlayCrash = {
		world: saveForwardWorld(s.w, tag),
		paymentHash: s.held.paymentHash.toString('hex')
	};
	fs.writeFileSync(out, JSON.stringify(left));
	const { recovery } = s.w.hosts.bob.node as unknown as {
		recovery: {
			commit(input: { mutations: { type: string }[] }): { committed: boolean };
		};
	};
	const commit = recovery.commit.bind(recovery);
	recovery.commit = (input): { committed: boolean } => {
		const result = commit(input);
		if (
			result.committed &&
			input.mutations.some((m) => m.type === 'payment_preimage')
		)
			die();
		return result;
	};
	s.w.hosts.carol.node.settleHeldHtlc(s.held.paymentHash, s.held.preimage);
	await rounds('the preimage is committed', () => false);
}

/**
 * Window 2: the payer has taken the fulfil, and the delete of the forward's
 * link has not reached the disk.
 */
async function profile(out: string): Promise<void> {
	await withPaymentsSwitch(async () => {
		let pair: ISavedTypePair | undefined;
		const w = await profileForwardWorld(scratch('fwd-row-kill-'), {
			generation: 5,
			outLane: true,
			afterTypePair: (tp) => {
				pair = saveTypePair(tp);
			}
		});
		const preimage = preimageOf(40);
		w.cAdd({ scid: w.outLane.alias, preimage });
		await w.settle();
		const stop = stopProfileB(w, {
			commit: (types) => types.includes('delete_forwarded_htlc')
		});
		w.outLane.fulfil(0n, preimage);
		await w.settle();
		if (!stop.dead.value || w.cFulfilled.length !== 1)
			throw new Error('the payer has not taken the fulfil');
		const left: IProfileCrash = {
			pair: pair!,
			preimage: preimage.toString('hex')
		};
		fs.writeFileSync(out, JSON.stringify(left));
		die();
	});
}

async function main(): Promise<void> {
	const [window, out, ...shape] = process.argv.slice(2);
	if (window === 'overlay') await overlay(out, shape as unknown as Shape);
	else if (window === 'profile') await profile(out);
	else throw new Error('usage: forward-row-crash-child <window> <out>');
}

// Only as the entry point: the parent imports the types from here.
if (require.main === module)
	main().then(
		() => process.exit(3),
		(err) => {
			process.stderr.write(`${(err as Error).stack}\n`);
			process.exit(2);
		}
	);
