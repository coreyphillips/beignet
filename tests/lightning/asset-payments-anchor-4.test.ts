/**
 * #2187 Step 6c4, contract section 11 with v1.1 (NIT-4, NIT-5, SHOULD-3):
 * the anchor child's guards, its count and the refusals, on the test chain
 * (helpers/asset-payments-anchor.ts) and 6c2's settle and forward worlds.
 * Carriers are 1,000 sat; the rate is 10 sat/vB.
 *
 * - G2 (v1.1 NIT-4): the switch on, CM's CPFP of a taproot (overlay)
 *   commitment, as FS-4 drives it: one child, CM's; a spy on CA's
 *   `assetAnchorClaim` reads no call. Red at base only for want of CA.
 * - G3 (guard, green at base; control N1): the switch on, S's own
 *   commitment in S's mempool whose only HTLC is S's own payment: two
 *   blocks, nothing spends S's anchor, `needed` 0, nothing held.
 * - C1 (5): the ledger: one decided HTLC 4; two 6; S's offered HTLC read
 *   as a forward's out, on S's side 4; S's own payments alone 0.
 * - C2 (6): across the first pass: 4 before the broadcast, 4 in the
 *   mempool while the selection is refused, 2 after child 0, and after
 *   the commitment is mined the claim's own count, 2.
 * - C3 (5, v1.1 NIT-5): `requireFeeCoinsToSettle` on a fresh channel: at
 *   ready 3 the HTLC is refused (`asset_settle_declined`, 6c2's settle
 *   text), at 4 taken; a second HTLC then needs 6, and at 5 it is refused,
 *   at 6 taken (a mutant pin).
 * - C4 (6): a forward across B, both legs on fresh channels of the
 *   profile: at ready 7 B refuses with T3 naming 7 and 8; at 8 it goes.
 * - C5 (5, v1.1 SHOULD-3): a part taken on a fresh channel, then its read
 *   faulting from the renewal on: its last good 0, the 2 taken and the
 *   child's 2; and in another world the whole read faulting: 4 again.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { internals } from './helpers/asset-payments-node';
import { pay } from './helpers/asset-payments-sponsor';

import {
	heldWorld,
	held,
	prune,
	status,
	turns,
	type IHeldWorld
} from './helpers/asset-payments-held';
import {
	T1 as SETTLE_T1,
	T3,
	declined,
	option,
	readyAt
} from './helpers/asset-payments-refusals';
import {
	TWO,
	acrossWorld,
	reasonsSince
} from './helpers/asset-payments-forward-across';
import {
	anchorKids,
	anchorModule,
	anchorOf,
	anchorSpends,
	block,
	inMempool,
	passes
} from './helpers/asset-payments-anchor';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { Channel } from '../../src/lightning/channel/channel';
import { createOpenerState } from '../../src/lightning/channel/channel-state';
import {
	ChannelState,
	DEFAULT_CHANNEL_CONFIG
} from '../../src/lightning/channel/types';
import { ChannelActionType } from '../../src/lightning/channel/channel-actions';
import { buildTaprootAnchorOutput } from '../../src/lightning/script/commitment-taproot';
import { FeatureFlags, Feature } from '../../src/lightning/features/flags';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import {
	derivePublicKey,
	perCommitmentPointFromSecret
} from '../../src/lightning/keys/derivation';
import { generateFromSeed } from '../../src/lightning/keys/shachain';
import { COMMIT_ALL } from './helpers/channel-persistence';
import type { ISpliceWalletInput } from '../../src/lightning/channel/channel';
import { getECPair } from '../../src/utils/ecc-apis';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const statusOf = (c: IHeldWorld, hash: Buffer): string | undefined =>
	internals(c.node(c.R)).payments.get(hash.toString('hex'))?.status;
const sha = (t: string): Buffer =>
	crypto.createHash('sha256').update(t).digest();

/** A P2WPKH wallet input of `value` (as FS-4 builds it). */
function walletInput(value: number, seed: string): ISpliceWalletInput {
	const network = bitcoin.networks.regtest;
	const keyPair = getECPair().fromPrivateKey(sha(seed), { network });
	const pubkey = Buffer.from(keyPair.publicKey);
	const script = bitcoin.payments.p2wpkh({ pubkey, network }).output!;
	const prevTx = new bitcoin.Transaction();
	prevTx.version = 2;
	prevTx.addInput(sha(seed + ' prev'), 0);
	prevTx.addOutput(script, value);
	const code = bitcoin.payments.p2pkh({ pubkey, network }).output!;
	return {
		prevTx: Buffer.from(prevTx.toBuffer()),
		prevOutputIndex: 0,
		value: BigInt(value),
		sequence: 0xfffffffd,
		confirmed: true,
		signWitness: (tx, n, v): Buffer[] => {
			const digest = tx.hashForWitnessV0(
				n,
				code,
				Number(v),
				bitcoin.Transaction.SIGHASH_ALL
			);
			const sig = Buffer.from(keyPair.sign(digest));
			return [
				bitcoin.script.signature.encode(sig, bitcoin.Transaction.SIGHASH_ALL),
				pubkey
			];
		}
	};
}

describe("Routed asset payments: the anchor child's guards, count and refusals (#2187 Step 6c4, section 11 with v1.1, G2, G3, C1 to C5)", function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-anchor-4-');
	let c: IHeldWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("G2 (v1.1 NIT-4). the switch on: CM's CPFP of a taproot commitment as at the base, one child; CA's claim never built", async () => {
		const mod = anchorModule();
		const was = mod.assetAnchorClaim;
		let calls = 0;
		mod.assetAnchorClaim = (...a: Any[]): unknown => {
			calls++;
			return was(...a);
		};
		try {
			await withPaymentsSwitch(async () => {
				const delayedSecret = sha('6c4-g2-delayed');
				const p = (t: string): Buffer => getPublicKey(sha('6c4-g2-' + t));
				const basepoints = {
					fundingPubkey: p('funding'),
					revocationBasepoint: p('revocation'),
					paymentBasepoint: p('payment'),
					delayedPaymentBasepoint: getPublicKey(delayedSecret),
					htlcBasepoint: p('htlc'),
					firstPerCommitmentPoint: p('first')
				};
				const seed = sha('6c4-g2-seed');
				const cm = new ChannelManager({
					localBasepoints: basepoints,
					localPerCommitmentSeed: seed,
					localFundingPrivkey: sha('6c4-g2-node-funding'),
					delayedPaymentBasepointSecret: delayedSecret,
					persistence: COMMIT_ALL
				} as Any);
				cm.on('error', () => undefined);
				const changeScript = bitcoin.payments.p2wpkh({
					pubkey: getPublicKey(sha('6c4-g2-change')),
					network: bitcoin.networks.regtest
				}).output!;
				cm.setFundingProvider({
					selectFeeBumpInputs: async () => ({
						inputs: [walletInput(200_000, '6c4-g2-wallet')],
						changeScript
					})
				} as Any);
				const state = createOpenerState({
					temporaryChannelId: sha('6c4-g2-temp'),
					fundingSatoshis: 1_000_000n,
					pushMsat: 0n,
					localConfig: DEFAULT_CHANNEL_CONFIG,
					localBasepoints: basepoints,
					localPerCommitmentSeed: seed
				});
				state.state = ChannelState.NORMAL;
				state.channelId = sha('6c4-g2-channel');
				const flags = FeatureFlags.empty();
				flags.setCompulsory(Feature.OPTION_TAPROOT);
				state.channelType = flags.toBuffer();
				cm.restoreChannel(new Channel(state), 'ab'.repeat(33));
				const point = perCommitmentPointFromSecret(
					generateFromSeed(seed, 0xffffffffffffn - state.localCommitmentNumber)
				);
				const anchor = buildTaprootAnchorOutput(
					derivePublicKey(basepoints.delayedPaymentBasepoint, point)
				);
				const commitment = new bitcoin.Transaction();
				commitment.version = 2;
				commitment.addInput(sha('6c4-g2-funding'), 0);
				commitment.addOutput(changeScript, 900_000);
				commitment.addOutput(anchor.output, 330);
				const broadcasts: Buffer[] = [];
				cm.on('broadcast:tx', (tx: Buffer) => broadcasts.push(tx));
				(cm as Any)._maybeCpfpAnchorCommitment(
					state.channelId,
					state,
					[{ type: ChannelActionType.BROADCAST_TX, tx: commitment.toBuffer() }],
					20
				);
				await new Promise((r) => setTimeout(r, 30));
				expect(broadcasts, "one child, CM's").to.have.length(1);
				const child = bitcoin.Transaction.fromBuffer(broadcasts[0]);
				expect(
					Buffer.from(child.ins[0].hash).reverse().toString('hex')
				).to.equal(commitment.getId());
				expect(child.ins[0].index).to.equal(1);
			});
		} finally {
			mod.assetAnchorClaim = was;
		}
		expect(calls, "CA's claim never built").to.equal(0);
	});

	it("G3 (guard, green at base; control N1). the switch on: S's own commitment whose only HTLC is S's own payment: nothing spends the anchor, needed 0, nothing held", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { S: [50_000], R: [50_000] }
			});
			const S = c.S;
			c.refuseFulfils(c.R);
			await pay(c, 0);
			const parent = await inMempool(c, S, S);
			const { index } = anchorOf(c, S, parent);
			await block(c, c.book.tip + 1);
			await block(c, c.book.tip + 1);
			expect(anchorSpends(c, S, parent, index)).to.deep.equal([]);
			expect(status(c, S).needed).to.equal(0);
			await prune(c, S);
			expect([...held(c, S)]).to.deep.equal([]);
		});
	});

	it("C1 (5). the ledger: one decided HTLC 4, two 6; a forward's out on S's side 4; S's own payments 0", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5 });
			const R = c.R;
			const S = c.S;
			c.refuseFulfils(R);
			await pay(c, 0);
			expect(status(c, R).needed, 'one decided').to.equal(4);
			await pay(c, 1);
			expect(status(c, R).needed, 'two').to.equal(6);
			expect(status(c, S).needed, "S's own payments").to.equal(0);
			// HTLC 0 read as a forward's outgoing leg on S's side.
			const map = (c.node(S) as Any).forwardedHtlcs as Map<string, unknown>;
			const has = map.has.bind(map);
			const key = c.w.p.id + ':offered-0';
			map.has = (k: string): boolean => k === key || has(k);
			try {
				expect(status(c, S).needed, "a forward's out").to.equal(4);
			} finally {
				map.has = has;
			}
		});
	});

	it('C2 (6). the count across the first pass: 4, 4 while the selection is refused, 2 after child 0, 2 once mined', async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, {
				generation: 6,
				coins: { R: [4_100, 4_100, 4_100, 4_100, 50_000] }
			});
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			expect(status(c, R).needed, 'before the broadcast').to.equal(4);
			c.failSelects[R] = 1;
			const parent = await inMempool(c, c.S);
			expect(anchorKids(c, R, parent)).to.deep.equal([]);
			expect(status(c, R).needed, 'the selection refused').to.equal(4);
			await block(c, c.book.tip + 1);
			expect(anchorKids(c, R, parent)).to.have.length(1);
			expect(status(c, R).needed, 'after child 0').to.equal(2);
			await c.mine(parent);
			await passes(c);
			expect(status(c, R).needed, 'mined').to.equal(2);
		});
	});

	it("C3 (5, v1.1 NIT-5). a fresh channel: at ready 3 refused with 6c2's settle text, at 4 taken; a second HTLC needs 6, refused at 5", async () => {
		await withPaymentsSwitch(async () => {
			c = await heldWorld(s, { generation: 5 });
			const R = c.R;
			const node = c.node(R);
			option(node, true);
			c.refuseFulfils(R);
			const reasons = declined(node, 'asset_settle_declined');
			readyAt(node, 3);
			const zero = await pay(c, 0);
			expect(reasons).to.deep.equal([SETTLE_T1]);
			expect(statusOf(c, zero.hash)).to.not.equal('COMPLETED');
			readyAt(node, 4);
			const one = await pay(c, 1);
			expect(reasons).to.deep.equal([SETTLE_T1]);
			expect(statusOf(c, one.hash)).to.equal('COMPLETED');
			expect(status(c, R).needed).to.equal(4);
			readyAt(node, 5);
			const two = await pay(c, 2);
			expect(reasons).to.deep.equal([SETTLE_T1, SETTLE_T1]);
			expect(statusOf(c, two.hash)).to.not.equal('COMPLETED');
			// A pin of the worker's mutant F-AGAIN: a channel that counts adds
			// no anchor coins again, so ready 6 takes it.
			readyAt(node, 6);
			const three = await pay(c, 3);
			expect(reasons).to.deep.equal([SETTLE_T1, SETTLE_T1]);
			expect(statusOf(c, three.hash)).to.equal('COMPLETED');
			expect(status(c, R).needed).to.equal(6);
		});
	});

	it('C4 (6). a forward across B, both legs fresh: at ready 7 refused with T3 (7 and 8), at 8 it goes', async () => {
		await withPaymentsSwitch(async () => {
			const w = await acrossWorld(s, { generation: 6 });
			try {
				readyAt(w.B.node, 7);
				const n0 = w.logs.length;
				w.cAdd({
					scid: w.second.alias(),
					preimage: preimageOf(71),
					allocations: TWO
				});
				await w.settle();
				expect(reasonsSince(w, n0)).to.deep.equal([T3(7, 8)]);
				expect(w.links()).to.deep.equal([]);
				readyAt(w.B.node, 8);
				const n1 = w.logs.length;
				w.cAdd({
					scid: w.second.alias(),
					preimage: preimageOf(72),
					allocations: TWO
				});
				await w.settle();
				expect(reasonsSince(w, n1)).to.deep.equal([]);
				expect(w.links()).to.have.length(1);
			} finally {
				w.close();
			}
		});
	});

	for (const whole of [false, true])
		it(`C5 (5, v1.1 SHOULD-3). a part taken on a fresh channel, then ${
			whole ? 'the whole read' : "the channel's read"
		} faulting: its last good 0, the 2 taken and the child's 2`, async () => {
			await withPaymentsSwitch(async () => {
				c = await heldWorld(s, {
					generation: 5,
					coins: { R: [50_000, 40_000, 30_000, 20_000] }
				});
				const R = c.R;
				const node = c.node(R) as Any;
				option(c.node(R), true);
				c.refuseFulfils(R);
				expect(status(c, R).needed, 'fresh').to.equal(0);
				let faulty = false;
				if (whole) {
					const store = node.channelManager['config'].finalOpening.storage;
					const load = store.loadFinalDaemonOpenings.bind(store);
					store.loadFinalDaemonOpenings = (): unknown => {
						if (faulty && (new Error().stack ?? '').includes('sponsorCount'))
							throw new Error('test: the openings read fails');
						return load();
					};
				} else {
					const count = node.sponsorChannelCount.bind(node);
					node.sponsorChannelCount = (...a: unknown[]): unknown => {
						if (faulty) throw new Error('test: the channel read fails');
						return count(...a);
					};
				}
				const renew = node.renewSponsorCoins.bind(node);
				node.renewSponsorCoins = (id: Buffer): void => {
					faulty = true;
					renew(id);
				};
				const zero = await pay(c, 0);
				await turns();
				expect(statusOf(c, zero.hash), 'taken').to.equal('COMPLETED');
				expect(faulty).to.equal(true);
				expect(status(c, R).needed, 'while the read faults').to.equal(4);
				faulty = false;
				expect(status(c, R).needed, 'the truth').to.equal(4);
			});
		});
});
