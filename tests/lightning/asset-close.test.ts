/**
 * #2226: the cooperative close of an asset channel of the private splice
 * profile, between two channel managers over enrolled stores.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { ChannelState } from '../../src/lightning/channel/types';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT, startConversion } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	neverOffered,
	nextIdOf,
	pendingOf,
	profileAdd
} from './helpers/asset-payments-outbox';
import { assetScript } from './helpers/asset-close-host';
import {
	decodeShutdownMessage,
	encodeShutdownMessage
} from '../../src/lightning/message/channel-close';
import { MessageType } from '../../src/lightning/message/types';
import {
	SCRIPTS,
	blocks,
	closeOf,
	closed,
	run,
	start,
	stateOf
} from './helpers/asset-close-run';

describe('Cooperative close of an asset channel of the splice profile (#2226)', function () {
	this.timeout(300000);
	const s = scratch('asset-close-');
	after(() => s.release());

	for (const kind of [5, 6, 'era'] as const)
		for (const by of ['opener', 'acceptor'] as const)
			it(`${
				kind === 'era' ? 'an asset era of a conversion' : 'generation ' + kind
			}: the ${by} closes; both sides hold the one signed transaction with both holders' units and proofs`, async () => {
				await withPaymentsSwitch(async () => {
					const r = await run(s, kind);
					const i = by === 'opener' ? r.O : r.A;
					expect(start(r, i)).to.deep.equal({ ok: true, actions: [] });
					await settleLong(r.p);
					const tx = closed(r);
					// The opener paid the fee; the acceptor has its balance exactly.
					const facts = r.hosts[r.O].facts!;
					const paid = (n: number, script: Buffer): number =>
						tx.outs
							.filter(
								(o) =>
									o.script.equals(script) || o.script.equals(assetScript(n))
							)
							.reduce((sum, o) => sum + o.value, 0);
					expect(BigInt(paid(r.A, facts.scripts[1]))).to.equal(
						facts.balances[1]
					);
					expect(
						BigInt(paid(r.O, facts.scripts[0])) < facts.balances[0]
					).to.equal(true);
					expect(facts.scripts[by === 'opener' ? 0 : 1]).to.deep.equal(
						SCRIPTS[i]
					);
					expect(
						tx.outs.filter(
							(o) =>
								o.script.equals(assetScript(0)) ||
								o.script.equals(assetScript(1))
						)
					).to.have.length(2);
					// The proofs are kept before the final acknowledgement goes.
					for (const h of r.hosts) {
						expect(h.retained).to.have.length(1);
						expect(h.retained[0].txid).to.equal(tx.getId());
						expect(h.abandoned).to.deep.equal([]);
					}
					expect(r.hosts[0].retained[0].finalDigest).to.equal(
						r.hosts[1].retained[0].finalDigest
					);
					expect(r.p.errors).to.deep.equal([[], []]);
				});
			});

	it('HTLCs of both sides drain first: no new add is taken, fulfils and fails go on, and the close pays the settled balances', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			const add = async (i: 0 | 1, n: number): Promise<bigint> => {
				const id = nextIdOf(p.stores[i], p.id);
				expect(
					profileAdd(p.managers[i], p.channelId, id, n, {
						cltvExpiry: PAIR_HEIGHT + 400,
						amountMsat: 2_000_000n
					}).ok
				).to.equal(true);
				await settleLong(p);
				return id;
			};
			const fromO = await add(O, 101),
				fromA = await add(A, 102);
			const before = p.managers[O].finalOpeningInfo(p.channelId)[0];
			expect(before.htlcCount).to.equal(2);
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			for (const i of [O, A] as const) {
				expect(stateOf(r, i)).to.equal(ChannelState.SHUTTING_DOWN);
				const refused = profileAdd(
					p.managers[i],
					p.channelId,
					nextIdOf(p.stores[i], p.id),
					103,
					{ cltvExpiry: PAIR_HEIGHT + 400 }
				);
				expect(refused.error).to.equal(
					'Asset channel is closing: no HTLC is added'
				);
			}
			expect(
				p.link.trace().filter((n) => n.includes('asset_close'))
			).to.deep.equal([]);
			expect(
				p.managers[A].fulfillHtlc(p.channelId, fromO, preimageOf(101)).ok
			).to.equal(true);
			await settleLong(p);
			expect(stateOf(r, O)).to.equal(ChannelState.SHUTTING_DOWN);
			expect(
				p.managers[O].failHtlc(p.channelId, fromA, Buffer.alloc(292, 9)).ok
			).to.equal(true);
			await settleLong(p);
			closed(r);
			const [opener, acceptor] = r.hosts[O].facts!.balances;
			expect(opener).to.equal(before.localBalanceMsat / 1000n);
			// The fulfilled HTLC went to the acceptor, the failed one back to it.
			expect(acceptor).to.equal(before.remoteBalanceMsat / 1000n + 4000n);
			expect(p.errors).to.deep.equal([[], []]);
		});
	});

	it("a round in flight finishes before this side's shutdown, and an add no round carries goes back", async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 6);
			const { p, O, A } = r;
			const events: string[] = [];
			neverOffered(p.managers[O], events);
			p.link.hold('asset_update');
			const first = nextIdOf(p.stores[O], p.id);
			const options = { cltvExpiry: PAIR_HEIGHT + 400 };
			profileAdd(p.managers[O], p.channelId, first, 111, options);
			await settleLong(p);
			profileAdd(p.managers[O], p.channelId, first + 1n, 112, options);
			await settleLong(p);
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			expect(events).to.deep.equal([p.id.slice(0, 8) + '/' + (first + 1n)]);
			expect(p.link.trace()).to.not.include(O + ':SHUTDOWN');
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			expect(p.link.trace()).to.include(O + ':SHUTDOWN');
			expect(pendingOf(p.stores[O], p.id)).to.deep.equal([]);
			expect(
				p.managers[A].fulfillHtlc(p.channelId, first, preimageOf(111)).ok
			).to.equal(true);
			await settleLong(p);
			closed(r);
		});
	});

	it('an add the peer offers after its shutdown is refused, and the close goes on', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			p.link.hold((m) => m.name.startsWith('asset_close'));
			expect(start(r, A).ok).to.equal(true);
			await settleLong(p);
			// A peer that forgot its own shutdown.
			Object.assign(
				(p.managers[A] as unknown as { assetUpdates: object }).assetUpdates,
				{ shutting: (): undefined => undefined }
			);
			const id = nextIdOf(p.stores[A], p.id);
			profileAdd(p.managers[A], p.channelId, id, 121, {
				cltvExpiry: PAIR_HEIGHT + 400
			});
			await settleLong(p);
			expect(p.errors[O].join()).to.contain('Asset channel is closing');
			expect(p.stores[O].assetSpliceUpdateHead(p.id).inProgress).to.equal(
				undefined
			);
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			blocks(r, 6);
			await settleLong(p);
			closed(r);
		});
	});

	it('is refused, with nothing recorded or sent, when either side does not close asset channels', async () => {
		await withPaymentsSwitch(async () => {
			for (const without of ['O', 'A'] as const) {
				const probe = await run(s, 5);
				const closeHosts: [object?, object?] = [...probe.hosts];
				closeHosts[probe[without]] = undefined;
				const r = await run(s, 5, { closeHosts });
				for (const i of [r.O, r.A]) {
					const result = start(r, i);
					expect(result.ok).to.equal(false);
					expect(result.error).to.contain('Force close it instead');
					expect(closeOf(r, i)).to.equal(null);
				}
				await settleLong(r.p);
				expect(r.p.link.trace().join()).to.not.contain('SHUTDOWN');
			}
		});
	});

	it('a splice in flight refuses a local start and delays the signing of a peer close; a started close refuses a splice and a conversion', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 6);
			const { p, O, A } = r;
			const splice = (
				p.managers[O] as unknown as {
					assetSplice: { negotiating(id: string): boolean };
				}
			).assetSplice;
			splice.negotiating = (): boolean => true;
			expect(start(r, O).error).to.contain(
				'a splice of the channel is in flight'
			);
			expect(closeOf(r, O)).to.equal(null);
			expect(start(r, A).ok).to.equal(true);
			await settleLong(p);
			expect(stateOf(r, O)).to.equal(ChannelState.SHUTTING_DOWN);
			expect(p.link.trace().join()).to.not.contain('asset_close');
			for (const m of p.managers) {
				let error = '';
				await m
					.startAssetSplice(p.channelId, {
						fundingFeeratePerkw: 1000,
						minimumDepth: 1
					} as never)
					.catch((e: Error) => (error = e.message));
				expect(error).to.contain('the channel is closing');
				await startConversion(m, p.channelId, {
					reference: Buffer.alloc(32, 7)
				}).then(
					() => expect.fail('a conversion started'),
					() => undefined
				);
			}
			delete (splice as Partial<typeof splice>).negotiating;
			blocks(r, 1);
			await settleLong(p);
			closed(r);
		});
	});

	it('fixes both shutdowns: another destination or a changed peer shutdown is refused', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			p.link.hold((m) => m.name.startsWith('asset_close'));
			expect(start(r, O).ok).to.equal(true);
			expect(start(r, O).ok).to.equal(true);
			expect(
				p.managers[O].initiateShutdown(p.channelId, SCRIPTS[A]).error
			).to.contain('already chosen');
			await settleLong(p);
			const theirs = closeOf(r, O)!.peerShutdown!;
			const changed = decodeShutdownMessage(Buffer.from(theirs, 'hex'));
			p.link.inject(
				A,
				MessageType.SHUTDOWN,
				encodeShutdownMessage({ ...changed, scriptPubkey: SCRIPTS[O] })
			);
			await settleLong(p);
			expect(p.errors[O].join()).to.contain('Peer changed an outstanding');
			expect(closeOf(r, O)!.peerShutdown).to.equal(theirs);
			p.link.clearRules();
			p.link.release();
			await settleLong(p);
			closed(r);
		});
	});

	for (const kind of [5, 6, 'era'] as const)
		it(`${kind}: the confirmed close lists CLOSED and reaches the host 6 deep, a commitment lists FORCE_CLOSED, and a start sends the close again`, async () => {
			await withPaymentsSwitch(async () => {
				const r = await run(s, kind);
				const { p, O } = r;
				expect(start(r, r.A).ok).to.equal(true);
				await settleLong(p);
				const tx = closed(r);
				const outpoint = {
					txid: Buffer.from(tx.ins[0].hash).reverse().toString('hex'),
					outputIndex: tx.ins[0].index
				};
				const spend = (by: Transaction): void => {
					for (const m of p.managers)
						m.handleFundingSpent(
							p.channelId,
							by,
							PAIR_HEIGHT + 1,
							SCRIPTS[0],
							10,
							undefined,
							undefined,
							undefined,
							outpoint
						);
				};
				for (const i of [0, 1] as const) {
					p.broadcasts[i].length = 0;
					p.managers[i].restoreFinalOpeningBroadcasts();
					expect(p.broadcasts[i].map(String)).to.include(String(tx.toBuffer()));
				}
				spend(tx);
				for (const i of [0, 1] as const)
					expect(stateOf(r, i)).to.equal(ChannelState.CLOSED);
				const end = (i: 0 | 1, raw: Buffer): Promise<void> =>
					p.managers[i].endAssetAnchorGroups(
						p.id,
						outpoint.txid + ':' + outpoint.outputIndex,
						async () => raw
					);
				r.hosts[O].fault = 'confirmClose';
				let thrown = '';
				await end(O, tx.toBuffer()).catch((e: Error) => (thrown = e.message));
				expect(thrown).to.equal('host fault in confirmClose');
				await end(O, tx.toBuffer());
				const { transaction, ...receipt } = r.hosts[O].confirmed[0];
				expect(receipt).to.deep.equal(r.hosts[O].retained[0]);
				expect(transaction.equals(tx.toBuffer())).to.equal(true);
				// Another spend of the funding is not the close.
				const other = Transaction.fromBuffer(tx.toBuffer());
				other.outs[0].value -= 1;
				await end(O, other.toBuffer());
				expect(r.hosts[O].confirmed).to.have.length(1);
				spend(other);
				for (const i of [0, 1] as const)
					expect(stateOf(r, i)).to.equal(ChannelState.FORCE_CLOSED);
			});
		});

	it('a force close stays available while the channel drains and after the close is signed', async () => {
		await withPaymentsSwitch(async () => {
			for (const signed of [false, true]) {
				const r = await run(s, 5);
				const { p, O, A } = r;
				if (!signed) p.link.hold((m) => m.name.startsWith('asset_close'));
				else p.link.drop({ from: A, name: 'asset_close:final' });
				expect(start(r, O).ok).to.equal(true);
				await settleLong(p);
				expect(!!closeOf(r, O)!.locked).to.equal(signed);
				expect(p.managers[O].forceClose(p.channelId, SCRIPTS[O]).ok).to.equal(
					true
				);
				expect(stateOf(r, O)).to.equal(ChannelState.FORCE_CLOSED);
				blocks(r, 7);
				await settleLong(p);
				expect(stateOf(r, O)).to.equal(ChannelState.FORCE_CLOSED);
			}
		});
	});
});
