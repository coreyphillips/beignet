/**
 * #2187 Step 6b2: pins of the diff review's fold, on the test chain
 * (helpers/asset-payments-raise.ts).
 *
 * - D1 (diff review MUST-1): K2's world with the wallet's server still
 *   serving child 1 after it left the mempool, and another spend D of the
 *   6,000 coin child 1 held: child 2 at h + 18 does not take the coin back,
 *   and D stays in the mempool.
 * - D2 (diff review NOTE-2): the backend refuses child 1, so child 0
 *   stands; 61 minutes on, at a pass that is not due, a direct selection
 *   (unconfirmed coins allowed) is not given child 0's output 0.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	children,
	pointOf,
	pooled,
	raiseWorld,
	selectDirect,
	stall,
	stalledClaim,
	type IRaiseWorld
} from './helpers/asset-payments-raise';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** BIP 173's P2WPKH vector: a script the wallet does not derive. */
const FOREIGN = Buffer.from(
	'0014751e76e8199196d454941c45d1b3a323f1433bd6',
	'hex'
);

describe('Routed asset payments: pins of the raise, the diff review (#2187 Step 6b2, D1, D2)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-raise-pins-2-');
	let c: IRaiseWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it('D1 (diff review MUST-1). the server still serves child 1 after the eviction, D spends its 6,000 coin: child 2 does not take it back, D stays', async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [6_000, 6_000, 3_500] }
			});
			const R = c.R;
			const { claim, h } = await stalledClaim(c);
			await stall(c, h + 6, { skip: true });
			await stall(c, h + 12, { skip: true });
			const [, k1] = children(c, R, claim);
			const six = pointOf(k1.ins[1]);
			// The server keeps serving a transaction it once saw.
			const electrum = (c.wallet[R].wallet as Any).electrum;
			const lookup = electrum.getTransactions.bind(electrum);
			electrum.getTransactions = async (a: Any): Promise<Any> => {
				const got = await lookup(a);
				for (const entry of got.value.data)
					if (!entry.result.hex && entry.data.tx_hash === k1.getId())
						entry.result.hex = k1.toHex();
				return got;
			};
			// A prune while child 1 holds the coin, then the eviction.
			await selectDirect(c, R, 100_000n, 2_500, { confirmedOnly: true });
			c.drop(R, k1.getId());
			c.drop(R, claim.getId());
			const backend = (c.node(R) as Any)._chainBackend;
			await backend.broadcastTransaction(claim.toHex());
			// Another spend selects the 6,000 coin and spends it: D.
			const took = await (c.node(R) as Any).fundingProvider.selectFeeBumpInputs(
				2_000n,
				2_500,
				{ confirmedOnly: true }
			);
			const coin = took.inputs[0];
			const prev = Transaction.fromBuffer(coin.prevTx);
			expect(`${prev.getId()}:${coin.prevOutputIndex}`).to.equal(six);
			const D = new Transaction();
			D.version = 2;
			D.addInput(prev.getHash(), coin.prevOutputIndex, 0xfffffffd);
			D.addOutput(FOREIGN, prev.outs[coin.prevOutputIndex].value - 1_500);
			D.setWitness(0, coin.signWitness(D, 0, coin.value));
			await backend.broadcastTransaction(D.toHex());
			expect(pooled(c, R, D), 'D in the mempool').to.equal(true);
			const fresh = c.fund(R, 20_000);
			await stall(c, h + 18, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(3);
			expect(kids[2].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				`${fresh.getId()}:0`
			]);
			expect(pooled(c, R, D), 'D still in the mempool').to.equal(true);
		});
	});

	it("D2 (diff review NOTE-2). the backend refuses child 1, child 0 stands; 61 minutes on, at a pass not due, a direct selection is not given child 0's output 0", async () => {
		const realNow = Date.now;
		try {
			await withPaymentsSwitch(async () => {
				c = await raiseWorld(s, { generation: 5, coins: { R: [50_000] } });
				const R = c.R;
				const { claim, h } = await stalledClaim(c);
				await stall(c, h + 6, { skip: true });
				const [k0] = children(c, R, claim);
				expect(k0, 'child 0').to.not.equal(undefined);
				const backend = (c.node(R) as Any)._chainBackend;
				const send = backend.broadcastTransaction.bind(backend);
				backend.broadcastTransaction = async (hex: string): Promise<string> => {
					const tx = Transaction.fromHex(hex);
					if (
						tx.getId() !== k0.getId() &&
						tx.ins.some((i) => pointOf(i) === `${claim.getId()}:1`)
					)
						throw new Error('test: the backend refuses child 1');
					return send(hex);
				};
				await stall(c, h + 12, { skip: true });
				const kids = children(c, R, claim);
				expect(kids).to.have.length(2);
				expect(pooled(c, R, kids[1])).to.equal(false);
				expect(pooled(c, R, k0)).to.equal(true);
				Date.now = (): number => realNow() + 61 * 60_000;
				await stall(c, h + 13);
				const took = await selectDirect(c, R, 1_000n, 2_500);
				expect(took).to.have.length(1);
				expect(took[0]).to.match(/^refused: /);
			});
		} finally {
			Date.now = realNow;
		}
	});
});
