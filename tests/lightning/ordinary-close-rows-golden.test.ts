/**
 * What the daemon says of an ordinary channel from its opening to the end of
 * its close: its row and every figure, the same bytes as before a closed final
 * channel had them (#2439). The golden (fixtures/ordinary-close-rows.json) was
 * captured from this file on the engine before that:
 * CAPTURE_ORDINARY_CLOSE_ROWS=1 captures it again. Since then every row has got
 * its `kind`, and nothing else.
 */
import fs from 'fs';
import path from 'path';
import { expect } from 'chai';
import { payments, Transaction } from 'bitcoinjs-lib';
import { BeignetNode } from '../../src/cli/beignet-node';
import {
	ChannelState,
	DEFAULT_CHANNEL_CONFIG
} from '../../src/lightning/channel/types';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { sha256 } from '../../src/lightning/crypto/provider';
import { Network } from '../../src/lightning/invoice/types';
import type { IChannelBasepoints } from '../../src/lightning/keys/derivation';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import { repeatable } from './helpers/final-life';
import { writableState } from './helpers/writable-state';

const FILE = path.join(__dirname, 'fixtures', 'ordinary-close-rows.json');

const secret = (label: string): Buffer => sha256(Buffer.from(label));

function nodeOf(name: string): LightningNode {
	const [funding, revocation, payment, delayed, htlc] = [0, 1, 2, 3, 4].map(
		(n) => secret(`${name}/${n}`)
	);
	const channelBasepoints: IChannelBasepoints = {
		fundingPubkey: getPublicKey(funding),
		revocationBasepoint: getPublicKey(revocation),
		paymentBasepoint: getPublicKey(payment),
		delayedPaymentBasepoint: getPublicKey(delayed),
		htlcBasepoint: getPublicKey(htlc),
		firstPerCommitmentPoint: Buffer.alloc(33)
	};
	const node = new LightningNode({
		nodePrivateKey: secret(`${name}/node`),
		network: Network.REGTEST,
		channelConfig: { ...DEFAULT_CHANNEL_CONFIG },
		channelBasepoints,
		perCommitmentSeed: secret(`${name}/seed`),
		fundingPrivkey: funding,
		revocationBasepointSecret: revocation,
		paymentBasepointSecret: payment,
		delayedPaymentBasepointSecret: delayed,
		htlcBasepointSecret: htlc
	});
	node.on('node:error', () => undefined);
	return node;
}

const scriptOf = (node: LightningNode): Buffer =>
	payments.p2wpkh({ pubkey: Buffer.from(node.getNodeId(), 'hex') }).output!;

/** Two nodes with a channel of 1,000,000 sats, 300,000 of them the peer's. */
class Pair {
	readonly nodes = [nodeOf('ours'), nodeOf('peer')] as const;
	readonly sent: Transaction[][] = [[], []];
	readonly id: Buffer;
	/** The wallets' transactions, by side. */
	readonly wallets: Record<string, object>[] = [{}, {}];
	readonly lines: string[] = [];
	private readonly last = ['', ''];

	constructor() {
		for (const [i, node] of this.nodes.entries()) {
			const other = this.nodes[1 - i];
			node.on('message:outbound', (to: string, type: number, raw: Buffer) => {
				if (to === other.getNodeId())
					other.handlePeerMessage(node.getNodeId(), type, raw);
			});
			node
				.getChannelManager()
				.on('broadcast:tx', (raw: Buffer) =>
					this.sent[i].push(Transaction.fromBuffer(raw))
				);
		}
		const [ours, peer] = this.nodes;
		this.id = ours.createFunding(
			ours.openChannel(peer.getNodeId(), 1_000_000n, 300_000_000n),
			secret('funding'),
			0,
			Buffer.alloc(64, 1)
		)!;
		for (const node of this.nodes) node.handleFundingConfirmed(this.id);
	}

	/** Both daemons' rows and figures, where they differ from the last look. */
	look(what: string): void {
		for (const [i, node] of this.nodes.entries()) {
			const daemon = Object.assign(Object.create(BeignetNode.prototype), {
				node,
				wallet: {
					getBalance: (): number => 25_000,
					transactions: this.wallets[i]
				}
			});
			const now = JSON.stringify({
				row: daemon.listChannels()[0],
				balance: daemon.getBalance(),
				pendingClose: daemon.getPendingCloseBalanceSats(),
				errored: daemon.getErroredBalanceSats(),
				splicing: daemon.getSplicingBalanceSats()
			});
			this.lines.push(
				`${what} | ${i ? 'peer' : 'ours'} ` +
					(now === this.last[i] ? 'as before' : now)
			);
			this.last[i] = now;
		}
	}

	/** A payment to the peer that it holds. */
	pay(): void {
		const preimage = secret('preimage');
		const { bolt11 } = this.nodes[1].createInvoice({
			amountMsat: 100_000_000n,
			description: 'under way',
			hold: true,
			paymentHash: sha256(preimage)
		});
		this.nodes[0].sendPayment(bolt11);
	}

	settle(): void {
		const preimage = secret('preimage');
		this.nodes[1].settleHeldHtlc(sha256(preimage), preimage);
	}

	/** Both hear that `tx` spends the funding, at `height` or in the mempool. */
	spent(tx: Transaction, height: number): void {
		for (const node of this.nodes)
			node
				.getChannelManager()
				.handleFundingSpent(this.id, tx, height, scriptOf(node));
	}

	block(height: number): void {
		for (const node of this.nodes) node.handleNewBlock(height);
	}

	/** Side `i`'s wallet has what it sent since `from`. */
	receive(i: 0 | 1, from: number): void {
		for (const tx of this.sent[i].slice(from))
			this.wallets[i][tx.getId()] = {
				txid: tx.getId(),
				exists: true,
				vin: tx.ins.map(({ hash, index }) => ({
					txid: Buffer.from(hash).reverse().toString('hex'),
					vout: index
				}))
			};
	}
}

/** A close by force: `closer` is the side that has its commitment confirmed. */
const byForce =
	(closer: 0 | 1, held: boolean) =>
	(p: Pair): void => {
		if (held) p.pay();
		p.look('before');
		p.nodes[closer].forceCloseChannel(p.id, scriptOf(p.nodes[closer]));
		p.look('asked');
		const [commitment] = p.sent[closer];
		p.spent(commitment, 0);
		p.look('in the mempool');
		const before = p.sent.map(({ length }) => length);
		p.spent(commitment, 101);
		p.look('in a block');
		p.block(102);
		p.look('a block later');
		p.block(101 + DEFAULT_CHANNEL_CONFIG.toSelfDelay);
		p.look('the balance is due');
		for (const i of [0, 1] as const) p.receive(i, before[i]);
		p.look('the wallets have the sweeps');
		p.block(401);
		p.look('deep');
	};

const SCENES: Record<string, (p: Pair) => void> = {
	together: (p) => {
		p.pay();
		p.look('a payment is under way');
		p.nodes[0].closeChannel(p.id, scriptOf(p.nodes[0]));
		p.look('asked');
		p.settle();
		p.look('agreed');
		const [close] = p.sent[0];
		p.spent(close, 0);
		p.look('in the mempool');
		p.spent(close, 101);
		p.block(106);
		p.look('in a block');
		for (const i of [0, 1] as const) p.receive(i, 0);
		p.block(301);
		p.look('deep');
	},
	'by this side': byForce(0, false),
	'by this side, a payment under way': byForce(0, true),
	'by the peer, a payment under way': byForce(1, true),
	failed: (p) => {
		writableState(p.nodes[0].getChannelManager().getChannel(p.id)!).state =
			ChannelState.ERRORED;
		p.look('failed');
	}
};

it('A node without final channels has no word for a scan of a channel that it no longer has', () => {
	const manager = nodeOf('alone').getChannelManager();
	const errors: unknown[] = [];
	manager.on('error', (_id: Buffer | null, error: string) =>
		errors.push(error)
	);
	manager.handleFundingSpendAbsent(secret('gone'), {
		txid: 'ab'.repeat(32),
		outputIndex: 0
	});
	expect(errors).to.deep.equal([]);
});

describe("An ordinary channel's row and figures", function () {
	this.timeout(60_000);

	for (const [title, scene] of Object.entries(SCENES))
		it(`closed ${title}`, async () => {
			const lines = await repeatable('ordinary close/' + title, async () => {
				const p = new Pair();
				try {
					scene(p);
					return p.lines;
				} finally {
					for (const node of p.nodes) node.destroy();
				}
			});
			const goldens = fs.existsSync(FILE)
				? (JSON.parse(fs.readFileSync(FILE, 'utf8')) as Record<
						string,
						string[]
				  >)
				: {};
			if (process.env.CAPTURE_ORDINARY_CLOSE_ROWS) {
				goldens[title] = lines;
				fs.writeFileSync(FILE, JSON.stringify(goldens, null, '\t') + '\n');
			}
			expect(lines).to.deep.equal(goldens[title]);
		});
});
