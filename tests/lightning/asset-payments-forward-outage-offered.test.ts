/**
 * Issue #2404: what a node passes over after a long outage of its chain
 * server is only an add that was never offered. Here the forward's outgoing
 * add was, or may have been: the incoming channel goes to the chain in the
 * block that finds it at its margin, as before, since the payee may still
 * be paid by it.
 *
 * An add counts from the round record that carries it, written before the
 * round's first byte goes out, whatever becomes of the round. The last cases
 * are of adds never offered that are closed for all the same: nothing says
 * that a pass will close them, or the HTLC is the node's own to claim.
 */
import { expect } from 'chai';
import { ChannelState } from '../../src/lightning/channel/types';
import { scratch } from './helpers/channel-type-pairs';
import {
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { withAssetForwards, withAssetOpens } from './helpers/auxiliary-nodes';
import { writableState } from './helpers/writable-state';
import { pendingOf } from './helpers/asset-payments-outbox';
import {
	INCOMING,
	MARGIN,
	expectNeverOffered,
	forwardCloses,
	neverOffered,
	openRound,
	outageWorld,
	refuseCloses,
	roundsWith,
	stopAnswers,
	type IOutageWorld,
	type Incoming
} from './helpers/asset-payments-outage';

/** The payee's messages in one round: its ack, three objects, its batch and its revocation. */
const MESSAGES = 7;

describe('A forward whose add was or may have been offered, and one header after an outage (#2404)', function () {
	this.timeout(120000);
	withAssetOpens();
	withAssetForwards();

	const s = scratch('asset-payments-forward-outage-offered-');
	let o: IOutageWorld | undefined;
	afterEach(() => {
		o?.close();
		o = undefined;
		s.release();
	});

	/**
	 * B's round carries the payer's payment, and the payee's messages stop
	 * after `n`. The answer is the incoming expiry.
	 */
	const offered = async (kind: Incoming, n: number): Promise<number> => {
		o = await outageWorld(s, kind);
		const answers = stopAnswers(o, n);
		const expiry = await o.pay();
		expect(answers(), "the payee's messages").to.equal(n);
		expect(roundsWith(o, 0n), 'in a round').to.equal(1);
		expect(expiry - o.w.tip()).to.equal(INCOMING);
		return expiry;
	};
	/** B went to the chain with the incoming HTLC, once. */
	const expectClosed = (): void => {
		expect(o!.closed(), 'the incoming channel').to.equal(true);
		if (o!.kind !== 'profile')
			expect(forwardCloses(o!), 'said once').to.have.length(1);
		expect(o!.payer()).to.equal('pending');
	};

	for (const [kind, stops] of [
		['asset', [0, 1, 2, 3, 4, 5, 6, MESSAGES]],
		['bitcoin', [0, 1, MESSAGES]],
		['profile', [0, 1, MESSAGES]]
	] as const)
		for (const n of stops)
			it(`O2 (${kind}). its round has ${n} of the payee's ${MESSAGES} messages: closed in that block`, async () => {
				await withPaymentsSwitch(async () => {
					const expiry = await offered(kind, n);
					await o!.hear(expiry - MARGIN[kind]);
					expectClosed();
				});
			});

	for (const kind of ['asset', 'bitcoin'] as const)
		it(`O2 (${kind}). its round was sent and not answered, and the header comes 6 before the incoming expiry`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await offered(kind, 0);
				await o!.hear(expiry - 6);
				expectClosed();
			});
		});

	for (const n of [0, MESSAGES])
		it(`O2. the payee is away since message ${n} of its round`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await offered('asset', n);
				o!.away('payee');
				await o!.hear(expiry - MARGIN.asset);
				expectClosed();
			});
		});

	for (const [kind, n] of [
		['asset', 0],
		['asset', 1],
		['asset', MESSAGES],
		['profile', MESSAGES]
	] as const)
		it(`O2 (${kind}). a restart after message ${n} of its round: closed by the new process's first header`, async () => {
			await withPaymentsSwitch(async () => {
				const expiry = await offered(kind, n);
				await o!.crash({ height: expiry - MARGIN[kind], alone: true });
				expect(o!.closed()).to.equal(true);
				expect(o!.payer()).to.equal('pending');
			});
		});

	it('O2 (bitcoin). a restart after its round: closed at the first header with the payer back', async () => {
		await withPaymentsSwitch(async () => {
			const expiry = await offered('bitcoin', MESSAGES);
			// Judged only once the channel is reestablished, as before.
			await o!.crash({ height: expiry - MARGIN.bitcoin });
			await o!.hear(expiry - MARGIN.bitcoin + 1);
			expectClosed();
		});
	});

	it("O2. the payee, whose own chain server is well, refused its round for another HTLC's window: pending again, still closed for", async () => {
		await withPaymentsSwitch(async () => {
			o = await outageWorld(s, 'asset');
			const { w } = o;
			// It holds F's payment, near its expiry at the payee's height.
			const held = w.invoice({ hold: true });
			w.lane.add({
				scid: w.alias(),
				hash: held.paymentHash,
				secret: held.paymentSecret,
				outgoingCltv: w.tip() + 125
			});
			await o.settle();
			w.C.node.handleNewBlock(w.tip() + 119);
			const expiry = await o.pay();
			expect(roundsWith(o, 1n)).to.equal(1);
			expect(pendingOf(w.B.store, o.out.id)).to.deep.equal(['add 1']);
			expect(neverOffered(o)).to.deep.equal([]);
			await o.hear(expiry - MARGIN.asset);
			expectClosed();
		});
	});

	it('O2. one HTLC was offered and the next was not, on the same incoming channel: closed for the first', async () => {
		await withPaymentsSwitch(async () => {
			const expiry = await offered('asset', 0);
			await o!.pay();
			expectNeverOffered(o!, 1n);
			await o!.hear(expiry - MARGIN.asset);
			expectClosed();
		});
	});

	for (const kind of ['asset', 'profile'] as const)
		it(`O2 (${kind}). a journal that cannot be read in that block says nothing: closed for`, async () => {
			await withPaymentsSwitch(async () => {
				o = await outageWorld(s, kind);
				await openRound(o);
				const expiry = await o.pay();
				expectNeverOffered(o, 1n);
				const store = o.w.B.store as unknown as Record<
					string,
					(...a: unknown[]) => unknown
				>;
				const read = store.readAssetSpliceJournal.bind(o.w.B.store);
				store.readAssetSpliceJournal = (id: unknown): unknown => {
					if (id === o!.out.id) throw new Error('test: unreadable');
					return read(id);
				};
				const block = o.hear(expiry - MARGIN[kind]);
				const closed = o.closed();
				delete store.readAssetSpliceJournal;
				await block;
				expect(closed, 'in the block itself').to.equal(true);
			});
		});

	it('O2. the payments switch is off, so no pass runs: closed for', async () => {
		let expiry = 0;
		await withPaymentsSwitch(async () => {
			o = await outageWorld(s, 'asset');
			await openRound(o);
			expiry = await o.pay();
			expectNeverOffered(o, 1n);
		});
		await withPaymentsSwitchOff(async () => {
			await o!.hear(expiry - MARGIN.asset);
			expectClosed();
		});
	});

	for (const kind of ['asset', 'bitcoin'] as const)
		it(`O2 (${kind}). a failed incoming channel carries no fail: closed for, though never offered`, async () => {
			await withPaymentsSwitch(async () => {
				o = await outageWorld(s, kind);
				await openRound(o);
				const expiry = await o.pay();
				expectNeverOffered(o, 1n);
				writableState(o.w.B.manager.getChannel(o.incoming)!).state =
					ChannelState.ERRORED;
				await o.hear(expiry - MARGIN[kind]);
				expect(o.closed()).to.equal(true);
			});
		});

	it('O2. never offered, but its preimage is known here and the payer is away: claimed on the chain, so closed for', async () => {
		await withPaymentsSwitch(async () => {
			o = await outageWorld(s, 'asset');
			await openRound(o);
			const expiry = await o.pay();
			expectNeverOffered(o, 1n);
			const known = (side: { node: unknown }): Map<string, Buffer> =>
				(side.node as { preimages: Map<string, Buffer> }).preimages;
			for (const [hash, preimage] of known(o.w.C))
				known(o.w.B).set(hash, preimage);
			o.away('payer');
			await o.hear(expiry - MARGIN.asset);
			expectClosed();
		});
	});

	it('O2. never offered and not due either, on a node whose safety margin judges it 80 blocks before the expiry: closed for', async () => {
		await withPaymentsSwitch(async () => {
			o = await outageWorld(s, 'bitcoin');
			(
				o.w.B.node as unknown as { htlcSafetyMargin: number }
			).htlcSafetyMargin = 40;
			await openRound(o);
			const expiry = await o.pay();
			expectNeverOffered(o, 1n);
			await o.hear(expiry - 81);
			expect(o.closed()).to.equal(false);
			await o.hear(expiry - 80);
			expect(neverOffered(o), 'no pass closes it yet').to.deep.equal([]);
			expectClosed();
		});
	});

	// The one way from passed over to offered: the store refuses the pass of
	// that block, and the chain then goes back below the add's due height.
	for (const kind of ['asset', 'bitcoin', 'profile'] as const)
		it(`O2 (${kind}). passed over, then offered after a rollback: closed for at the next jump`, async () => {
			await withPaymentsSwitch(async () => {
				o = await outageWorld(s, kind);
				const start = o.book.tip;
				await openRound(o);
				const expiry = await o.pay();
				expectNeverOffered(o, 1n);
				const store = refuseCloses(o);
				await o.hear(expiry - MARGIN[kind]);
				expect(store.refused).to.be.greaterThan(0);
				expect(o.closed(), 'passed over').to.equal(false);
				expectNeverOffered(o, 1n);
				store.lift();

				o.away('payee');
				await o.settle();
				const link = o.out.link as unknown as {
					rules: unknown[];
					held: unknown[];
				};
				link.rules.splice(0);
				link.held.splice(0);
				for (const chain of o.book.chains.values()) {
					chain.height = start + 2;
					chain.mine();
				}
				o.book.tip = start + 3;
				// The nodes with no chain of their own hear it here.
				await (o.w as unknown as { jump(to: number): Promise<void> }).jump(
					start + 3
				);
				await o.settle();
				expect(o.closed(), 'after the rollback').to.equal(false);
				await o.back('payee');
				await o.settle();
				expect(roundsWith(o, 1n), 'in a round now').to.equal(1);
				expect(neverOffered(o)).to.deep.equal([]);

				await o.hear(expiry - MARGIN[kind]);
				expectClosed();
			});
		});
});
