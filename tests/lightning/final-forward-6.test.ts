/**
 * #2187 Step 1 (P0), the diff review's pins: MUST-1, a staged add whose
 * signing throws behind an earlier waiting update, and its fix's add-only
 * rule, on real plain ledgers of generations 2 and 6; MUST-2, a forward in
 * over a shutting down F, in the three-node world; and NOTE-4, the final fail
 * gate that keeps an ordinary inbound's refusal quiet.
 */
import { expect } from 'chai';
import { ChannelState } from '../../src/lightning/channel/types';
import { sha256 } from '../../src/lightning/crypto/provider';
import { PaymentStatus } from '../../src/lightning/node/types';
import { scratch } from './helpers/channel-type-pairs';
import { conversionPair, PAIR_HEIGHT } from './helpers/conversion-managers';
import {
	field,
	finalForwardWorld,
	hopsFromWallet,
	member,
	pay,
	settle,
	type IWorld
} from './helpers/final-forward-world';

const WIRE_PREIMAGE = Buffer.alloc(32, 234);

describe('final forward 6: the diff review pins', function () {
	this.timeout(150_000);

	for (const generation of [2, 6] as const) {
		it(`O2b (generation ${generation}). a staged add whose signing throws behind an earlier waiting update answers withheld, not refused`, async () => {
			const s = scratch('ff6-o2b-');
			try {
				const p = await conversionPair(s, 'plain', {
					generations: [generation, generation]
				});
				const m = p.managers[0];
				const before = m.finalUpdateStatus(p.id)!.nextLocalHtlcId;
				// A signer fault after the stage, which reestablish recovers.
				(
					p.stores[0] as unknown as {
						signFinalUpdateCommitmentBatch: () => Buffer[];
					}
				).signFinalUpdateCommitmentBatch = (): Buffer[] => {
					throw new Error('signer unavailable');
				};
				for (const id of [before, before + 1n]) {
					const r = m.addHtlc(
						p.channelId,
						1_000_000n,
						sha256(WIRE_PREIMAGE),
						PAIR_HEIGHT + 100,
						Buffer.alloc(1366),
						undefined,
						undefined,
						{ expectedHtlcId: id }
					);
					expect(p.stores[0].loadFinalOfferedHtlc(p.id, id), 'staged ' + id).to
						.not.be.null;
					expect(r.ok, 'add ' + id).to.equal(true);
					expect(r.sendsWithheld, 'add ' + id).to.equal(true);
				}
			} finally {
				s.release();
			}
		});
	}

	for (const generation of [2, 6] as const) {
		it(`O2c (generation ${generation}). a removal refused before its stage answers refused, though this side offered an HTLC at the same id`, async () => {
			const s = scratch('ff6-o2c-');
			try {
				const p = await conversionPair(s, 'plain', {
					generations: [generation, generation]
				});
				const m = p.managers[0];
				const id = m.finalUpdateStatus(p.id)!.nextLocalHtlcId;
				const add = m.addHtlc(
					p.channelId,
					1_000_000n,
					sha256(WIRE_PREIMAGE),
					PAIR_HEIGHT + 100,
					Buffer.alloc(1366),
					undefined,
					undefined,
					{ expectedHtlcId: id }
				);
				expect(add.ok, 'add').to.equal(true);
				expect(p.stores[0].loadFinalOfferedHtlc(p.id, id), 'offered').to.not.be
					.null;
				// The peer offered nothing, so no received HTLC has this id: the
				// ledger refuses each removal before staging it.
				const removals = [
					m.fulfillHtlc(p.channelId, id, WIRE_PREIMAGE),
					m.failHtlc(p.channelId, id, Buffer.alloc(32))
				];
				for (const [i, r] of removals.entries()) {
					expect(r.ok, 'removal ' + i).to.equal(false);
					expect(r.sendsWithheld, 'removal ' + i).to.not.equal(true);
				}
			} finally {
				s.release();
			}
		});
	}

	describe('the world', () => {
		let w: IWorld | undefined;
		afterEach(() => {
			w?.close();
			w = undefined;
		});

		it('I3c. a forward in over F settles off the chain while F is shutting down', async () => {
			w = await finalForwardWorld({ tag: 'ff6-i3c', bOpens: true });
			const inv = w.A.createInvoice({
				amountMsat: 100_000n,
				description: 'i3c',
				hold: true
			});
			pay(
				w.C,
				hopsFromWallet(w, 'C', 100_000n),
				inv.paymentHash,
				inv.paymentSecret
			);
			await settle();
			expect(w.links()).to.deep.equal(['AB:offered-0 <- F:9']);
			// A shutdown either way: the close waits for the pending HTLC.
			w.F.state.B = ChannelState.SHUTTING_DOWN;
			expect(w.A.settleHeldHtlc(inv.paymentHash)).to.equal(true);
			await settle();
			expect(w.F.log).to.include('B fulfil F id=9');
			expect(w.C.getPayment(inv.paymentHash)?.status).to.equal(
				PaymentStatus.COMPLETED
			);
			expect(w.links()).to.deep.equal([]);
		});

		it('NOTE-4. a fail back to an ordinary inbound whose channel is gone is refused quietly, as before', async () => {
			w = await finalForwardWorld({ tag: 'ff6-gone' });
			const managerErrors: string[] = [];
			field<{
				on: (e: 'error', f: (id: Buffer, error: string) => void) => void;
			}>(w.B, 'channelManager').on('error', (_id, error): void => {
				managerErrors.push(error);
			});
			const failed = member<
				(
					outKey: string,
					forward: { inChannelId: Buffer; inHtlcId: bigint },
					outChannelId: Buffer,
					outHtlcId: bigint,
					reason: Buffer,
					preWrapped: boolean
				) => boolean
			>(w.B, 'failForwardUpstream')(
				w.F.id.toString('hex') + ':offered-4',
				{ inChannelId: Buffer.alloc(32, 7), inHtlcId: 77n },
				w.F.id,
				4n,
				Buffer.alloc(32),
				true
			);
			await settle();
			expect(failed).to.equal(false);
			expect(managerErrors).to.deep.equal([]);
			expect(w.errors).to.deep.equal([]);
		});
	});
});
