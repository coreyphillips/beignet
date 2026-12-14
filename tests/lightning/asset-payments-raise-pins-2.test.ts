/**
 * #2187 Step 6b2: pins of the diff review's fold, on the test chain
 * (helpers/asset-payments-raise.ts).
 *
 * - D1 (diff review MUST-1): K2's world with the wallet's server still
 *   serving child 1 after it left the mempool: since #2187 Step 6c1 the
 *   6,000 coin child 1 held stays held, so a selection for another spend D
 *   is refused and D cannot be built. K1's world is 6,000, 6,000 and 4,100
 *   since #2187 Step 6c3 (section 8's K1 recipe). Child 2 at h + 18 takes
 *   both 6,000 coins back, restored by name as this claim's held pledges,
 *   before the fresh coin (#2187 Step 6c3, 1.4; was the change and a fresh
 *   coin only): no other spend took them.
 * - D1b (6c1 diff review NOTE-6): D1's world, with the held 6,000 coin
 *   unfrozen by hand (a visible change: the next renewal comes too late)
 *   and spent by the user's D signed with the wallet's key: child 2 at
 *   h + 18 does not take D's coin back: it takes the change, the other
 *   6,000 coin (restored by name, #2187 Step 6c3, 1.4) and a fresh coin,
 *   and D stays in the mempool, so 6b2's MUST-1 stays pinned at the node.
 * - D2 (diff review NOTE-2): the backend refuses child 1, so child 0
 *   stands; 61 minutes on, at a pass that is not due, a direct selection
 *   (unconfirmed coins allowed) is not given child 0's output 0.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import {
	Transaction,
	networks,
	payments,
	script as bscript
} from 'bitcoinjs-lib';
import { getECPair } from '../../src/utils/ecc-apis';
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

describe('Routed asset payments: pins of the raise, the diff review (#2187 Step 6b2, D1, D1b, D2)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-raise-pins-2-');
	let c: IRaiseWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it('D1 (diff review MUST-1). the server still serves child 1 after the eviction: its 6,000 coin is held, so no selection gives it to D (#2187 Step 6c1); child 2 takes it back by name (#2187 Step 6c3)', async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [6_000, 6_000, 4_100] }
			});
			const R = c.R;
			const { claim, h } = await stalledClaim(c);
			await stall(c, h + 6, { skip: true });
			// #2187 Step 6c3 (1.5): the count falls a pass after child 0.
			await stall(c, h + 7);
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
			// #2187 Step 6c1 (2.2, 3.3): the 6,000 coin is held, so no other
			// spend can select it and D cannot be built.
			const got = await selectDirect(c, R, 2_000n, 2_500, {
				confirmedOnly: true
			});
			expect(got).to.deep.equal([
				'refused: insufficient wallet funds for fee-bump: need 3284 sats (amount + fee), have 0 sats in spendable P2WPKH UTXOs'
			]);
			expect(
				c.frozen(R, {
					txid: six.split(':')[0],
					index: Number(six.split(':')[1])
				})
			).to.equal(true);
			const fresh = c.fund(R, 20_000);
			await stall(c, h + 18, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(3);
			// #2187 Step 6c3 (1.4): the held coins of child 1, by name, first.
			expect(kids[2].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				six,
				pointOf(k1.ins[2]),
				`${fresh.getId()}:0`
			]);
		});
	});

	it("D1b (6c1 diff review NOTE-6). D1's world, the held 6,000 coin unfrozen by hand and spent by the user's D: child 2 does not take it back, D stays", async () => {
		await withPaymentsSwitch(async () => {
			c = await raiseWorld(s, {
				generation: 5,
				coins: { R: [6_000, 6_000, 4_100] }
			});
			const R = c.R;
			const { claim, h } = await stalledClaim(c);
			await stall(c, h + 6, { skip: true });
			// #2187 Step 6c3 (1.5): the count falls a pass after child 0.
			await stall(c, h + 7);
			await stall(c, h + 12, { skip: true });
			const [, k1] = children(c, R, claim);
			const six = pointOf(k1.ins[1]);
			const [sixTxid, sixIndex] = six.split(':');
			const electrum = (c.wallet[R].wallet as Any).electrum;
			const lookup = electrum.getTransactions.bind(electrum);
			electrum.getTransactions = async (a: Any): Promise<Any> => {
				const got = await lookup(a);
				for (const entry of got.value.data)
					if (!entry.result.hex && entry.data.tx_hash === k1.getId())
						entry.result.hex = k1.toHex();
				return got;
			};
			await selectDirect(c, R, 100_000n, 2_500, { confirmedOnly: true });
			c.drop(R, k1.getId());
			c.drop(R, claim.getId());
			const backend = (c.node(R) as Any)._chainBackend;
			await backend.broadcastTransaction(claim.toHex());
			// The user unfreezes the held coin by hand and spends it: D.
			const wallet = c.wallet[R].wallet as Any;
			await wallet.unfreezeUtxoIfTagged({
				txid: sixTxid,
				index: Number(sixIndex),
				tag: 'funding-pledge'
			});
			expect(c.frozen(R, { txid: sixTxid, index: Number(sixIndex) })).to.equal(
				false
			);
			const coin = c.wallet[R].coins().find(
				(u) => `${u.tx_hash}:${u.tx_pos}` === six
			)!;
			const owner = getECPair().fromWIF(
				wallet.getPrivateKey(coin.path),
				networks.regtest
			);
			const D = new Transaction();
			D.version = 2;
			D.addInput(
				Buffer.from(sixTxid, 'hex').reverse(),
				Number(sixIndex),
				0xfffffffd
			);
			D.addOutput(FOREIGN, coin.value - 1_500);
			const code = payments.p2pkh({ pubkey: Buffer.from(owner.publicKey) })
				.output!;
			const sig = owner.sign(
				D.hashForWitnessV0(0, code, coin.value, Transaction.SIGHASH_ALL)
			);
			D.setWitness(0, [
				bscript.signature.encode(Buffer.from(sig), Transaction.SIGHASH_ALL),
				Buffer.from(owner.publicKey)
			]);
			await backend.broadcastTransaction(D.toHex());
			expect(pooled(c, R, D), 'D in the mempool').to.equal(true);
			const fresh = c.fund(R, 20_000);
			await stall(c, h + 18, { skip: true });
			const kids = children(c, R, claim);
			expect(kids).to.have.length(3);
			// D's coin not taken back; the other held 6,000 coin reused by name
			// (#2187 Step 6c3, 1.4).
			expect(kids[2].ins.map(pointOf)).to.deep.equal([
				`${claim.getId()}:1`,
				pointOf(k1.ins[2]),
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
