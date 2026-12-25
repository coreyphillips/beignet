/**
 * #2283: what the wallet host is asked and told around a cooperative close
 * of an asset channel: `checkClose` before anything is on record, the
 * `shutdown` scripts in `proposeClose`, and `abandonClose` once another
 * transaction spent the funding output 6 deep.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { ChannelState } from '../../src/lightning/channel/types';
import { scratch } from './helpers/channel-type-pairs';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import { preimageOf, withPaymentsSwitch } from './helpers/asset-payments-round';
import { nextIdOf, profileAdd } from './helpers/asset-payments-outbox';
import { profileChainWorld } from './helpers/asset-payments-chain';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { CloseHostStub } from './helpers/asset-close-host';
import {
	SCRIPTS,
	blocks,
	closeOf,
	closed,
	run,
	start,
	stateOf,
	type IRun
} from './helpers/asset-close-run';

const FEE = 'the opener cannot pay the fee';
const REFUSED = 'Asset close refused by the peer: ' + FEE;

/** An HTLC of side `i` goes and is fulfilled: the channel still works. */
async function pays(r: IRun, i: 0 | 1, n: number): Promise<void> {
	const { p } = r;
	const id = nextIdOf(p.stores[i], p.id);
	expect(
		profileAdd(p.managers[i], p.channelId, id, n, {
			cltvExpiry: PAIR_HEIGHT + 400
		}).ok
	).to.equal(true);
	await settleLong(p);
	expect(
		p.managers[1 - i].fulfillHtlc(p.channelId, id, preimageOf(n)).ok
	).to.equal(true);
	await settleLong(p);
	expect(p.managers[i].finalOpeningInfo(p.channelId)[0].htlcCount).to.equal(0);
}

describe('The wallet host of an asset channel close (#2283)', function () {
	this.timeout(300000);
	const s = scratch('asset-close-host-');
	afterEach(() => s.release());

	it('refuses a local start with nothing recorded, sent or ended, the channel still pays, and a later start closes it', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 6);
			const { p, O, A } = r;
			const ended: string[] = [];
			const conversion = (
				p.managers[O] as unknown as {
					assetConversion: { closed(id: string): void };
				}
			).assetConversion;
			conversion.closed = (id): void => void ended.push(id);
			const usable = stateOf(r, O);
			r.hosts[O].refusal = FEE;
			expect(start(r, O)).to.deep.equal({
				ok: false,
				actions: [],
				error: 'Error: ' + FEE
			});
			await settleLong(p);
			expect(ended, 'a conversion attempt is left alone').to.deep.equal([]);
			for (const i of [O, A] as const) {
				expect(closeOf(r, i)).to.equal(null);
				expect(stateOf(r, i)).to.equal(usable);
			}
			expect(p.link.trace().join()).to.not.contain('SHUTDOWN');
			await pays(r, O, 131);
			r.hosts[O].refusal = undefined;
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			closed(r);
			expect(p.errors).to.deep.equal([[], []]);
		});
	});

	for (const by of ['opener', 'acceptor'] as const)
		it(`is asked once a side with the channel's facts, and proposeClose gets both scripts, when the ${by} closes`, async () => {
			await withPaymentsSwitch(async () => {
				const r = await run(s, 5);
				const { p, O, A } = r;
				const i = by === 'opener' ? O : A;
				const j = (1 - i) as 0 | 1;
				p.link.cutAt({ from: O, name: 'asset_close:layout' });
				expect(start(r, i).ok).to.equal(true);
				await settleLong(p);
				// The repeated shutdowns ask nothing: the close is on record.
				await p.reconnect();
				await settleLong(p);
				closed(r);
				const inOrder = <T>(k: 0 | 1, ours: T, theirs: T): [T, T] =>
					k === O ? [ours, theirs] : [theirs, ours];
				for (const k of [i, j]) {
					const host = r.hosts[k];
					expect(host.asked).to.have.length(1);
					const { ctx, bitcoin } = host.asked[0];
					const {
						attempt: _a,
						currentParent: _c,
						...parent
					} = host.contexts[0];
					expect(ctx).to.deep.equal({
						...parent,
						startedBy: k === i ? 'local' : 'peer'
					});
					expect(bitcoin).to.deep.equal({
						...host.facts,
						scripts: inOrder(k, SCRIPTS[k], k === i ? undefined : SCRIPTS[i])
					});
					expect(host.proposed).to.deep.equal(host.facts);
					expect(host.proposed!.scripts).to.deep.equal(
						inOrder(O, SCRIPTS[O], SCRIPTS[A])
					);
				}
			});
		});

	it("refuses the peer's shutdown with nothing recorded, tells the peer why, and is asked again 6 blocks later", async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			const usable = stateOf(r, O);
			r.hosts[O].refusal = FEE;
			expect(start(r, A).ok).to.equal(true);
			await settleLong(p);
			expect(closeOf(r, O)).to.equal(null);
			expect(stateOf(r, O)).to.equal(usable);
			expect(stateOf(r, A)).to.equal(ChannelState.SHUTTING_DOWN);
			expect(p.link.trace()).to.not.include(O + ':SHUTDOWN');
			expect(p.errors[O]).to.deep.equal([FEE]);
			expect(p.errors[A]).to.deep.equal([REFUSED]);
			// The peer adds nothing more, and still takes this side's HTLCs.
			await pays(r, O, 141);
			r.hosts[O].refusal = undefined;
			blocks(r, 5);
			await settleLong(p);
			expect(r.hosts[O].asked).to.have.length(1);
			blocks(r, 1);
			await settleLong(p);
			expect(r.hosts[O].asked).to.have.length(2);
			closed(r);
		});
	});

	it("is asked again at the next connection, and a local start takes the peer's refused shutdown with it", async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			r.hosts[A].refusal = FEE;
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			p.disconnect();
			await p.reconnect();
			await settleLong(p);
			expect(r.hosts[A].asked).to.have.length(2);
			expect(closeOf(r, A)).to.equal(null);
			r.hosts[A].refusal = undefined;
			expect(start(r, A).ok).to.equal(true);
			await settleLong(p);
			const { ctx, bitcoin } = r.hosts[A].asked[2];
			expect(ctx.startedBy).to.equal('local');
			expect(bitcoin.scripts).to.deep.equal([SCRIPTS[O], SCRIPTS[A]]);
			// With no block and no other connection.
			closed(r);
		});
	});

	it('an answer that is not synchronous refuses, a host without the member is not asked, and an invalid destination or shutdown never reaches it', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			const host = p.dualFunding[O] as unknown as {
				checkClose?: () => unknown;
			};
			const own = host.checkClose;
			host.checkClose = async (): Promise<never> => {
				throw new Error('late');
			};
			expect(start(r, O).error).to.contain('must be synchronous');
			expect(closeOf(r, O)).to.equal(null);
			host.checkClose = own;
			expect(
				p.managers[O].initiateShutdown(p.channelId, Buffer.from('6a', 'hex'))
					.error
			).to.contain('Invalid local asset close destination');
			expect(r.hosts[O].asked).to.deep.equal([]);
			delete host.checkClose;
			expect(start(r, A).ok).to.equal(true);
			await settleLong(p);
			closed(r);
		});
	});

	it('releases the agreed close once another transaction spent its funding, again after a throw, and never the close itself', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			p.link.drop({ from: O, name: 'asset_close:final' }, true);
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			// The opener signed, the acceptor did not.
			expect(!!closeOf(r, O)!.locked).to.equal(true);
			expect(closeOf(r, A)!.locked).to.equal(undefined);
			const { attempt, transaction } = closeOf(r, A)!.asset!.agreed;
			const close = Transaction.fromHex(transaction);
			const outpoint =
				Buffer.from(close.ins[0].hash).reverse().toString('hex') +
				':' +
				close.ins[0].index;
			const other = Transaction.fromHex(transaction);
			other.outs[0].value -= 1;
			let reads = 0;
			const end = (i: 0 | 1, tx: Transaction, at = outpoint): Promise<void> =>
				p.managers[i].endAssetClose(p.id, at, async () => {
					reads++;
					return tx.toBuffer();
				});
			// Another output of the channel's, an older funding for one.
			await end(A, other, 'ab'.repeat(32) + ':0');
			expect(reads).to.equal(0);
			// The close itself, with no signature of this side on record.
			await end(A, close);
			// A transaction that does not spend the funding.
			const unrelated = Transaction.fromHex(transaction);
			unrelated.ins[0].index += 1;
			await end(A, unrelated);
			for (const h of r.hosts) expect(h.abandoned).to.deep.equal([]);
			r.hosts[A].fault = 'abandonClose';
			let thrown = '';
			await end(A, other).catch((e: Error) => (thrown = e.message));
			expect(thrown).to.equal('host fault in abandonClose');
			for (const i of [O, A] as const) {
				await end(i, other);
				expect(r.hosts[i].abandoned).to.deep.equal([
					{
						attempt,
						reason: `Asset close can no longer confirm: ${other.getId()} spent the funding output`
					}
				]);
				expect(r.hosts[i].confirmed).to.deep.equal([]);
			}
		});
	});

	describe('on the chain', () => {
		withAssetOpens();
		for (const holder of ['S', 'R'] as const)
			it(`a commitment of the ${
				holder === 'S' ? 'opener' : 'acceptor'
			} 6 deep releases the agreed close at both hosts, once, and not before`, async () => {
				await withPaymentsSwitch(async () => {
					const c = await profileChainWorld(s, { generation: 5 });
					try {
						const { p } = c.w;
						const hosts = [new CloseHostStub(0), new CloseHostStub(1)];
						for (const i of [0, 1] as const) {
							Object.assign(p.dualFunding[i], hosts[i]);
							p.inits[i].setBit(467);
							await c.restart(i);
						}
						await c.w.settle();
						p.link.drop({ from: c.S, name: 'asset_close:final' }, true);
						expect(
							c.node(c.S).closeChannel(p.channelId, SCRIPTS[c.S])
						).to.deep.equal({ ok: true });
						await c.w.settle();
						const { attempt } = c.store(c.R).loadFinalSimpleClose(p.id)!.asset!
							.agreed;
						const commitment = c.exit(c[holder]);
						const height = await c.mine(commitment);
						await c.w.settle();
						await c.advanceTo(height + 5);
						await c.w.settle();
						for (const h of hosts) expect(h.abandoned).to.deep.equal([]);
						await c.advanceTo(height + 6);
						await c.w.settle();
						await c.advanceTo(height + 8);
						await c.w.settle();
						for (const h of hosts) {
							expect(h.retained).to.have.length(1);
							expect(h.abandoned).to.deep.equal([
								{
									attempt,
									reason: `Asset close can no longer confirm: ${commitment.getId()} spent the funding output`
								}
							]);
							expect(h.confirmed).to.deep.equal([]);
						}
					} finally {
						c.close();
					}
				});
			});
	});
});
