/**
 * #2187 Step 6b2, contract section 3 with v1.1 MUST-1 and SHOULD-2: the
 * wallet provider restores a coin its own unconfirmed transaction spends,
 * when the caller names that transaction (`spentBy`), so the caller can sign
 * a replacement of it. The real `WalletFundingProvider` over a wallet on the
 * test chain (`chainWallet`), which judges every transaction.
 *
 * - P1: coin X spent by A in the mempool, a selection's prune since:
 *   restored with `spentBy: [A]`; a replacement B signed with it is taken.
 * - P2: `spentBy` naming a transaction the server does not know: refused
 *   with the base's text; with A named too, restored.
 * - P3: a listed coin no named transaction spends, not pledged: refused;
 *   X in its own call restored.
 * - P4: `spentBy` naming a known transaction that does not spend X:
 *   refused; with A named too, restored.
 * - P5 (guard, green at base; control P1): X without options, or with an
 *   empty `spentBy`, refused as at the base; an owned pledge with an empty
 *   `spentBy` restored as at the base.
 * - P6 (v1.1 SHOULD-2): after P1, A and B dropped (X listed again): the mode
 *   left no pledge, so a direct selection takes X.
 * - P7 (v1.1 SHOULD-2): X listed and an owned pledge, `spentBy` naming a
 *   transaction the server knows that spends it: refused (the mode takes
 *   only coins the wallet does not list); restored without options.
 * - P8: X spent by A whose output pays a foreign P2WPKH: refused; W spent
 *   by A2 paying the wallet, beside it: restored.
 * - P9 (pin): X with two outputs, A spending X:0 and B X:1: X:1 with
 *   `spentBy: [A]` refused; with B, restored.
 * - P10 (pin): a wallet that lists nothing: refused, then restored once it
 *   lists again.
 * - P11 (pin): the server's lookup refused: the base's text.
 * - P12 (pin, the 6b2 diff review's MUST-1): X spent by A, A gone from the
 *   mempool but still served (a server's transaction cache), X spent by D
 *   since: refused, so a replacement of A cannot evict D.
 * - P13 (pin, the 6b2 diff review's NOTE-6): X spent by A in the mempool,
 *   `spentBy` naming only Y's funding, the server's answer carrying A as
 *   well: refused; A named, restored.
 * - P14: P1's coin, restored over the real `Wallet`, a class whose methods
 *   need their object.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import net from 'net';
import tls from 'tls';
import { expect } from 'chai';
import { address, networks, Transaction } from 'bitcoinjs-lib';
import { EAddressType, EAvailableNetworks, ok, Wallet } from '../../../src';
import { WalletFundingProvider } from '../../../src/lightning/wallet/wallet-funding-provider';
import { TestChain, TestChainBackend } from '../helpers/auxiliary-chain';
import {
	chainWallet,
	type IChainWallet
} from '../helpers/auxiliary-fee-wallet';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const NOT_OWNED = 'Replacement fee input is not an owned pledge';
const RBF = 0xfffffffd;
/** A foreign P2WPKH script. */
const FOREIGN = Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 9)]);

interface IWorld {
	chain: TestChain;
	backend: TestChainBackend;
	w: IChainWallet;
	p: Any;
	/** Transactions the wallet's server answers for beyond the chain's. */
	known: Map<string, string>;
}

function world(tag: string): IWorld {
	const chain = new TestChain();
	const backend = new TestChainBackend(chain);
	const w = chainWallet(chain, tag);
	w.attach(backend);
	const known = new Map<string, string>();
	const electrum = w.wallet.electrum as Any;
	const lookup = electrum.getTransactions.bind(electrum);
	electrum.getTransactions = async (a: {
		txHashes: { tx_hash: string }[];
	}): Promise<Any> => {
		const got = await lookup(a);
		for (const entry of got.value.data)
			if (!entry.result.hex && known.has(entry.data.tx_hash))
				entry.result.hex = known.get(entry.data.tx_hash);
		return got;
	};
	return { chain, backend, w, p: w.provider(), known };
}

const specOf = (
	prev: Transaction,
	index: number
): { prevTx: Buffer; prevOutputIndex: number; sequence: number } => ({
	prevTx: prev.toBuffer(),
	prevOutputIndex: index,
	sequence: RBF
});

/** A spend of `prev`'s output 0 to `script`, paying `fee`. */
function spendOf(prev: Transaction, fee: number, script: Buffer): Transaction {
	const t = new Transaction();
	t.version = 2;
	t.addInput(prev.getHash(), 0, RBF);
	t.addOutput(script, prev.outs[0].value - fee);
	return t;
}

/** Sign input 0 with `signer` and hand it to the chain. */
async function send(x: IWorld, t: Transaction, signer: Any): Promise<void> {
	t.setWitness(0, signer.signWitness(t, 0, signer.value));
	await x.backend.broadcastTransaction(t.toHex());
}

/** The base's own path: pledged, restored, then spent by A in the mempool to `script`. */
async function spentInPool(
	x: IWorld,
	coin: Transaction,
	script: Buffer,
	fee = 2_000
): Promise<Transaction> {
	const a = spendOf(coin, fee, script);
	await x.p.pledgeTransactionInputs(a.toHex());
	const [signer] = await x.p.restoreFeeBumpInputs([specOf(coin, 0)]);
	await send(x, a, signer);
	return a;
}

/** A selection's prune (any selection prunes first). */
const prune = (x: IWorld): Promise<unknown> =>
	x.p
		.selectFeeBumpInputs(1_000n, 2_500, { confirmedOnly: true })
		.catch((): undefined => undefined);

const refusal = (p: Promise<unknown>): Promise<string> =>
	p.then(
		(): string => 'restored',
		(e: Error): string => e.message
	);

describe("Wallet fee inputs: a coin the wallet's own unconfirmed transaction spends, restored for its replacement (#2187 Step 6b2, section 3 with v1.1, P1 to P8)", function () {
	this.timeout(20000);

	it('P1. X spent by A, a prune since: restored with spentBy [A]; the replacement B taken', async () => {
		const x = world('p1');
		const X = x.w.fund(20_000);
		x.w.fund(30_000);
		const A = await spentInPool(x, X, x.w.script);
		await prune(x);
		expect(x.p.pledged.has(`${X.getId()}:0`)).to.equal(false);
		const [signer] = await x.p.restoreFeeBumpInputs([specOf(X, 0)], {
			spentBy: [A.getId()]
		});
		expect(signer.prevOutputIndex).to.equal(0);
		const B = spendOf(X, 3_000, x.w.script);
		await send(x, B, signer);
		expect(x.chain.mempool.has(B.getId())).to.equal(true);
		expect(x.chain.mempool.has(A.getId())).to.equal(false);
	});

	it("P2. spentBy naming a transaction the server does not know: refused with the base's text; with A named too, restored", async () => {
		const x = world('p2');
		const X = x.w.fund(20_000);
		x.w.fund(30_000);
		const A = await spentInPool(x, X, x.w.script);
		await prune(x);
		const unknown = 'ab'.repeat(32);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 0)], { spentBy: [unknown] })
			)
		).to.equal(NOT_OWNED);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 0)], {
					spentBy: [unknown, A.getId()]
				})
			)
		).to.equal('restored');
	});

	it('P3. a listed coin no named transaction spends, not pledged: refused; X in its own call restored', async () => {
		const x = world('p3');
		const X = x.w.fund(20_000);
		const Y = x.w.fund(30_000);
		// The prune's selection takes the largest coin, so Y stays unpledged.
		x.w.fund(40_000);
		const A = await spentInPool(x, X, x.w.script);
		await prune(x);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(Y, 0)], { spentBy: [A.getId()] })
			)
		).to.equal(NOT_OWNED);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 0)], { spentBy: [A.getId()] })
			)
		).to.equal('restored');
	});

	it('P4. spentBy naming a known transaction that does not spend X: refused; with A named too, restored', async () => {
		const x = world('p4');
		const X = x.w.fund(20_000);
		const Y = x.w.fund(30_000);
		const A = await spentInPool(x, X, x.w.script);
		await prune(x);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 0)], { spentBy: [Y.getId()] })
			)
		).to.equal(NOT_OWNED);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 0)], {
					spentBy: [Y.getId(), A.getId()]
				})
			)
		).to.equal('restored');
	});

	it('P5 (guard; control P1). X without options or with an empty spentBy refused as at the base; an owned pledge with an empty spentBy restored', async () => {
		const x = world('p5');
		const X = x.w.fund(20_000);
		const Y = x.w.fund(30_000);
		await spentInPool(x, X, x.w.script);
		await prune(x);
		expect(await refusal(x.p.restoreFeeBumpInputs([specOf(X, 0)]))).to.equal(
			NOT_OWNED
		);
		expect(
			await refusal(x.p.restoreFeeBumpInputs([specOf(X, 0)], { spentBy: [] }))
		).to.equal(NOT_OWNED);
		const draft = spendOf(Y, 1_000, x.w.script);
		await x.p.pledgeTransactionInputs(draft.toHex());
		expect(
			await refusal(x.p.restoreFeeBumpInputs([specOf(Y, 0)], { spentBy: [] }))
		).to.equal('restored');
	});

	it('P6 (v1.1 SHOULD-2). after P1, A and B dropped: the mode left no pledge, so a direct selection takes X', async () => {
		const x = world('p6');
		const X = x.w.fund(40_000);
		x.w.fund(10_000);
		const A = await spentInPool(x, X, x.w.script);
		await prune(x);
		const [signer] = await x.p.restoreFeeBumpInputs([specOf(X, 0)], {
			spentBy: [A.getId()]
		});
		const B = spendOf(X, 3_000, x.w.script);
		await send(x, B, signer);
		const chain = x.chain as Any;
		chain.mempool.delete(B.getId());
		chain.spentBy.delete(`${X.getId()}:0`);
		expect(x.w.coins().map((u) => `${u.tx_hash}:${u.tx_pos}`)).to.include(
			`${X.getId()}:0`
		);
		expect(x.p.pledged.has(`${X.getId()}:0`)).to.equal(false);
		const took = await x.p.selectFeeBumpInputs(1_000n, 2_500, {
			confirmedOnly: true
		});
		expect(
			took.inputs.map(
				(i: Any) =>
					`${Transaction.fromBuffer(i.prevTx).getId()}:${i.prevOutputIndex}`
			)
		).to.deep.equal([`${X.getId()}:0`]);
	});

	it('P7 (v1.1 SHOULD-2). X listed and an owned pledge, spentBy naming a known transaction that spends it: refused; restored without options', async () => {
		const x = world('p7');
		const X = x.w.fund(20_000);
		x.w.fund(30_000);
		const A = spendOf(X, 2_000, x.w.script);
		await x.p.pledgeTransactionInputs(A.toHex());
		x.known.set(A.getId(), A.toHex());
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 0)], { spentBy: [A.getId()] })
			)
		).to.equal(NOT_OWNED);
		expect(await refusal(x.p.restoreFeeBumpInputs([specOf(X, 0)]))).to.equal(
			'restored'
		);
	});

	it('P8. X spent by A paying a foreign P2WPKH: refused; W spent by A2 paying the wallet: restored', async () => {
		const x = world('p8');
		const X = x.w.fund(20_000);
		const W = x.w.fund(25_000);
		x.w.fund(30_000);
		const A = await spentInPool(x, X, FOREIGN);
		const A2 = await spentInPool(x, W, x.w.script);
		await prune(x);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 0)], {
					spentBy: [A.getId(), A2.getId()]
				})
			)
		).to.equal(NOT_OWNED);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(W, 0)], {
					spentBy: [A.getId(), A2.getId()]
				})
			)
		).to.equal('restored');
	});

	it('P9 (pin). X:1 with spentBy [A] where A spends X:0 only: refused; with B, restored', async () => {
		const x = world('p9');
		x.w.fund(30_000);
		const X = new Transaction();
		X.version = 2;
		X.addInput(Buffer.alloc(32, 9), 0);
		X.addOutput(x.w.script, 20_000);
		X.addOutput(x.w.script, 21_000);
		x.chain.seed(X);
		const spend = async (index: number): Promise<Transaction> => {
			const t = new Transaction();
			t.version = 2;
			t.addInput(X.getHash(), index, RBF);
			t.addOutput(x.w.script, X.outs[index].value - 2_000);
			await x.p.pledgeTransactionInputs(t.toHex());
			const [signer] = await x.p.restoreFeeBumpInputs([specOf(X, index)]);
			await send(x, t, signer);
			return t;
		};
		const A = await spend(0);
		const B = await spend(1);
		await prune(x);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 1)], { spentBy: [A.getId()] })
			)
		).to.equal(NOT_OWNED);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 1)], { spentBy: [B.getId()] })
			)
		).to.equal('restored');
	});

	it('P10 (pin). a wallet that lists nothing: refused; listed again: restored', async () => {
		const x = world('p10');
		const X = x.w.fund(20_000);
		x.w.fund(30_000);
		const A = await spentInPool(x, X, x.w.script);
		await prune(x);
		const wallet = x.w.wallet as Any;
		const list = wallet.listUtxos;
		wallet.listUtxos = (): unknown[] => [];
		const empty = await refusal(
			x.p.restoreFeeBumpInputs([specOf(X, 0)], { spentBy: [A.getId()] })
		);
		wallet.listUtxos = list;
		expect(empty).to.equal(NOT_OWNED);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 0)], { spentBy: [A.getId()] })
			)
		).to.equal('restored');
	});

	it("P11 (pin). the server's lookup refused: the base's text", async () => {
		const x = world('p11');
		const X = x.w.fund(20_000);
		x.w.fund(30_000);
		const A = await spentInPool(x, X, x.w.script);
		await prune(x);
		(x.w.wallet.electrum as Any).getTransactions =
			async (): Promise<unknown> => ({
				isErr: (): boolean => true,
				isOk: (): boolean => false,
				error: { message: 'test: no lookup' }
			});
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 0)], { spentBy: [A.getId()] })
			)
		).to.equal(NOT_OWNED);
	});

	it('P12 (pin). X spent by A, A gone from the mempool but still served, X spent by D since: refused', async () => {
		const x = world('p12');
		const X = x.w.fund(20_000);
		x.w.fund(30_000);
		const A = await spentInPool(x, X, x.w.script);
		await prune(x);
		const chain = x.chain as Any;
		chain.mempool.delete(A.getId());
		chain.spentBy.delete(`${X.getId()}:0`);
		x.known.set(A.getId(), A.toHex());
		const D = await spentInPool(x, X, FOREIGN, 1_500);
		expect(x.chain.mempool.has(D.getId())).to.equal(true);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 0)], { spentBy: [A.getId()] })
			)
		).to.equal(NOT_OWNED);
	});

	it("P13 (pin). spentBy naming Y's funding only, the server's answer carrying A too: refused; A named, restored", async () => {
		const x = world('p13');
		const X = x.w.fund(20_000);
		const Y = x.w.fund(30_000);
		const A = await spentInPool(x, X, x.w.script);
		await prune(x);
		const electrum = x.w.wallet.electrum as Any;
		const lookup = electrum.getTransactions.bind(electrum);
		electrum.getTransactions = async (a: Any): Promise<Any> => {
			const got = await lookup(a);
			got.value.data.push({
				data: { tx_hash: A.getId() },
				result: { txid: A.getId(), hex: A.toHex() }
			});
			return got;
		};
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 0)], { spentBy: [Y.getId()] })
			)
		).to.equal(NOT_OWNED);
		expect(
			await refusal(
				x.p.restoreFeeBumpInputs([specOf(X, 0)], { spentBy: [A.getId()] })
			)
		).to.equal('restored');
	});

	it('P14. X spent by A: restored over the real `Wallet`', async () => {
		const created = await Wallet.create({
			mnemonic: 'abandon '.repeat(11) + 'about',
			network: EAvailableNetworks.regtest,
			addressType: EAddressType.p2wpkh,
			electrumOptions: { net, tls },
			remainOffline: true,
			disableRefreshOnCreate: true
		});
		if (created.isErr()) throw created.error;
		const wallet = created.value;
		try {
			await wallet.refreshWallet({});
			const [own] = Object.values(wallet.data.addresses.p2wpkh);
			const script = address.toOutputScript(own.address, networks.regtest);
			const X = new Transaction();
			X.addInput(Buffer.alloc(32, 7), 0);
			X.addOutput(script, 20_000);
			const A = spendOf(X, 2_000, script);
			const listed = await wallet.updateData({
				utxos: [
					{ ...own, tx_hash: A.getId(), tx_pos: 0, value: 18_000, height: 0 }
				]
			});
			if (listed.isErr()) throw listed.error;
			wallet.electrum.getTransactions = async (): Promise<Any> =>
				ok({
					data: [
						{
							data: { tx_hash: A.getId() },
							result: { txid: A.getId(), hex: A.toHex() }
						}
					]
				});
			const [signer] = await new WalletFundingProvider(
				wallet
			).restoreFeeBumpInputs([specOf(X, 0)], { spentBy: [A.getId()] });
			expect(signer.value).to.equal(20_000n);
			const [signature, key] = signer.signWitness(A, 0, signer.value);
			expect(signature.length).to.be.within(68, 73);
			expect(key.toString('hex')).to.equal(own.publicKey);
		} finally {
			await wallet.stop({ refreshTimeout: 1000 });
		}
	});
});
