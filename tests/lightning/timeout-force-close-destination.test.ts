/**
 * Automatic timeout force closes sweep to the configured wallet destination
 * (issue #2247).
 *
 * The stuck-channel scan force closes a channel that waited too long to
 * reestablish, and one whose shutdown or closing negotiation stalled. Both
 * timeouts built P2WPKH(fundingPubkey) themselves and handed it to the close,
 * so the monitor that close made swept the delayed output to an address the
 * on-chain wallet does not scan, even with a wallet destination configured.
 * The other automatic closes already asked getSweepDestinationScript(), which
 * keeps the funding key only for a node with no destination. The fixture is
 * the stuck-channel scan of production-hardening-11.test.ts (1c): the channel
 * is set to the stalled state and the scan runs from height 100 through 112
 * with a timeout of ten blocks. Each case then confirms the commitment the
 * close published and reads the sweep the monitor publishes once the delay
 * has passed.
 *
 * And a close an earlier version already swept to the funding key: the
 * channel stays in pendingCloseBalanceSats until the wallet history holds the
 * existing fallback recovery that spends that sweep and pays the sats into
 * the wallet, so every figure counts them once and none hides them.
 */

import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { BeignetNode } from '../../src/cli/beignet-node';
import type { IChainBackend } from '../../src/lightning/chain/chain-watcher';
import {
	CommitmentType,
	OutputStatus,
	OutputType
} from '../../src/lightning/chain/types';
import type { ITrackedOutput } from '../../src/lightning/chain/types';
import { ChannelState } from '../../src/lightning/channel/types';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import type { INodeConfig } from '../../src/lightning/node/types';
import {
	connectNodes,
	createNode,
	openReadyChannel
} from './helpers/loopback-nodes';
import { writableState } from './helpers/writable-state';

bitcoin.initEccLib(ecc);

const TAG = 'timeout-force-close-destination';
const NETWORK = bitcoin.networks.regtest;
const TIMEOUT_BLOCKS = 10;
const CONFIRM_HEIGHT = 101;
/** A wallet-owned script: any script that is not the funding key's. */
const WALLET_SCRIPT = bitcoin.payments.p2wpkh({
	hash: Buffer.alloc(20, 0x5a)
}).output!;

const inputTxid = (input: bitcoin.TxInput): string =>
	Buffer.from(input.hash).reverse().toString('hex');

const scriptsOf = (tx: bitcoin.Transaction): string[] =>
	tx.outs.map((out): string => out.script.toString('hex'));

/** The funding-key fallback, P2WPKH(fundingPubkey). */
function fundingKeyScript(node: LightningNode): Buffer {
	return bitcoin.address.toOutputScript(node.getFundingAddress(), NETWORK);
}

/** Answers what the fallback recovery asks; records what it publishes. */
class FallbackBackend implements IChainBackend {
	published: string[] = [];
	unspent: Array<{
		txid: string;
		outputIndex: number;
		valueSat: number;
		height: number;
	}> = [];
	async subscribeToHeaders(): Promise<void> {}
	async subscribeToScriptHash(): Promise<void> {}
	async getScriptHashHistory(): Promise<
		Array<{ txid: string; height: number }>
	> {
		return [];
	}
	async getTransaction(): Promise<Buffer> {
		throw new Error('not needed');
	}
	async broadcastTransaction(hex: string): Promise<string> {
		this.published.push(hex);
		return bitcoin.Transaction.fromHex(hex).getId();
	}
	async listUnspent(): Promise<FallbackBackend['unspent']> {
		return this.unspent;
	}
}

interface IScene {
	alice: LightningNode;
	channelId: Buffer;
	/** Every transaction Alice's channel manager handed on to be published. */
	published: bitcoin.Transaction[];
	/** The node:error codes Alice emitted. */
	codes: string[];
	destroy: () => void;
}

/** Alice and Bob with a ready channel that Alice opened. */
function scene(seedId: number, extra: Partial<INodeConfig> = {}): IScene {
	const alice = createNode(TAG, seedId, undefined, {
		reestablishTimeoutBlocks: TIMEOUT_BLOCKS,
		...extra
	});
	const bob = createNode(TAG, seedId + 1);
	const codes: string[] = [];
	alice.on('node:error', (err: { code: string }): void => {
		codes.push(err.code);
	});
	bob.on('node:error', (): void => undefined);
	connectNodes(alice, bob);
	const channelId = openReadyChannel(alice, bob);
	const published: bitcoin.Transaction[] = [];
	alice.getChannelManager().on('broadcast:tx', (tx: Buffer): void => {
		published.push(bitcoin.Transaction.fromBuffer(tx));
	});
	return {
		alice,
		channelId,
		published,
		codes,
		destroy: (): void => {
			alice.destroy();
			bob.destroy();
		}
	};
}

function stall(fx: IScene, state: ChannelState, prior?: ChannelState): void {
	const channel = fx.alice.getChannelManager().getChannel(fx.channelId)!;
	writableState(channel).state = state;
	if (prior !== undefined) writableState(channel).preReestablishState = prior;
}

/** The scan of production-hardening-11 (1c): heights 100 through 112. */
function scanPastTimeout(alice: LightningNode): void {
	const node = alice as unknown as {
		scanStuckChannels(height: number): void;
	};
	for (let height = 100; height <= 112; height++) {
		node.scanStuckChannels(height);
	}
}

interface IMaturedSweep {
	commitment: bitcoin.Transaction;
	toLocal: ITrackedOutput;
	sweep: bitcoin.Transaction;
	height: number;
}

/**
 * The commitment the close published confirms at CONFIRM_HEIGHT, reported
 * as the chain watcher reports it (with the node's own destination), and
 * the chain reaches the delayed output's maturity: the sweep the monitor
 * then publishes.
 */
function maturedSweep(fx: IScene): IMaturedSweep {
	const cm = fx.alice.getChannelManager();
	expect(fx.published.length, 'the close published its commitment').to.equal(1);
	const commitment = fx.published[0];
	cm.handleFundingSpent(
		fx.channelId,
		commitment,
		CONFIRM_HEIGHT,
		fx.alice.getSweepDestinationScript()
	);
	const toLocal = cm
		.getMonitor(fx.channelId)!
		.getTrackedOutputs()
		.find(
			(output): boolean =>
				output.txid === commitment.getId() &&
				output.outputType === OutputType.TO_LOCAL &&
				!output.isSecondLevelHtlc
		);
	expect(toLocal, 'our delayed output is tracked').to.not.equal(undefined);
	const height = toLocal!.maturityHeight!;
	expect(height, 'held for its delay').to.be.greaterThan(CONFIRM_HEIGHT);
	const before = fx.published.length;
	cm.handleNewBlock(height);
	const sweep = fx.published
		.slice(before)
		.find((tx): boolean =>
			tx.ins.some(
				(input): boolean =>
					inputTxid(input) === commitment.getId() &&
					input.index === toLocal!.outputIndex
			)
		);
	expect(sweep, 'the matured sweep is published').to.not.equal(undefined);
	return { commitment, toLocal: toLocal!, sweep: sweep!, height };
}

describe('Automatic timeout force closes sweep to the configured wallet destination (#2247)', function () {
	this.timeout(30_000);

	it('the configured script is what getSweepDestinationScript() returns, not the funding key', () => {
		const fx = scene(10, { sweepDestinationScript: WALLET_SCRIPT });
		try {
			expect(fx.alice.getSweepDestinationScript()).to.deep.equal(WALLET_SCRIPT);
			expect(WALLET_SCRIPT.equals(fundingKeyScript(fx.alice))).to.equal(false);
		} finally {
			fx.destroy();
		}
	});

	it('the reestablishment timeout: the matured sweep pays the configured script', () => {
		const fx = scene(20, { sweepDestinationScript: WALLET_SCRIPT });
		try {
			stall(fx, ChannelState.AWAITING_REESTABLISH, ChannelState.NORMAL);
			scanPastTimeout(fx.alice);
			expect(fx.codes).to.include('REESTABLISH_TIMEOUT_FORCE_CLOSED');
			const { sweep } = maturedSweep(fx);
			expect(scriptsOf(sweep)).to.deep.equal([WALLET_SCRIPT.toString('hex')]);
		} finally {
			fx.destroy();
		}
	});

	it('the stalled shutdown timeout: the matured sweep pays the configured script', () => {
		const fx = scene(30, { sweepDestinationScript: WALLET_SCRIPT });
		try {
			stall(fx, ChannelState.SHUTTING_DOWN);
			scanPastTimeout(fx.alice);
			expect(fx.codes).to.include('STUCK_CHANNEL_FORCE_CLOSED');
			const { sweep } = maturedSweep(fx);
			expect(scriptsOf(sweep)).to.deep.equal([WALLET_SCRIPT.toString('hex')]);
		} finally {
			fx.destroy();
		}
	});

	it('the stalled closing negotiation: the matured sweep pays the configured script', () => {
		const fx = scene(40, { sweepDestinationScript: WALLET_SCRIPT });
		try {
			stall(fx, ChannelState.NEGOTIATING_CLOSING);
			scanPastTimeout(fx.alice);
			expect(fx.codes).to.include('STUCK_CHANNEL_FORCE_CLOSED');
			const { sweep } = maturedSweep(fx);
			expect(scriptsOf(sweep)).to.deep.equal([WALLET_SCRIPT.toString('hex')]);
		} finally {
			fx.destroy();
		}
	});

	it('the errored timeout of the same scan pays the configured script too (a pin)', () => {
		const fx = scene(50, { sweepDestinationScript: WALLET_SCRIPT });
		try {
			stall(fx, ChannelState.ERRORED);
			scanPastTimeout(fx.alice);
			expect(fx.codes).to.include('ERRORED_TIMEOUT_FORCE_CLOSED');
			const { sweep } = maturedSweep(fx);
			expect(scriptsOf(sweep)).to.deep.equal([WALLET_SCRIPT.toString('hex')]);
		} finally {
			fx.destroy();
		}
	});

	it('with no destination configured, a timeout close still sweeps to the funding key (a pin)', () => {
		for (const [seedId, state, prior, code] of [
			[
				60,
				ChannelState.AWAITING_REESTABLISH,
				ChannelState.NORMAL,
				'REESTABLISH_TIMEOUT_FORCE_CLOSED'
			],
			[70, ChannelState.SHUTTING_DOWN, undefined, 'STUCK_CHANNEL_FORCE_CLOSED']
		] as const) {
			const fx = scene(seedId);
			try {
				const fallback = fundingKeyScript(fx.alice);
				expect(fx.alice.getSweepDestinationScript()).to.deep.equal(fallback);
				stall(fx, state, prior);
				scanPastTimeout(fx.alice);
				expect(fx.codes).to.include(code);
				const { sweep } = maturedSweep(fx);
				expect(scriptsOf(sweep), code).to.deep.equal([
					fallback.toString('hex')
				]);
			} finally {
				fx.destroy();
			}
		}
	});
});

describe('A close already swept to the funding key is counted once (#2247)', function () {
	this.timeout(30_000);

	interface IWalletTx {
		txid: string;
		exists?: boolean;
		vin?: Array<{ txid: string; vout: number; sequence: number }>;
	}

	/** A wallet history entry as the wallet formats it: its inputs. */
	function walletEntry(tx: bitcoin.Transaction): IWalletTx {
		return {
			txid: tx.getId(),
			vin: tx.ins.map(
				(input): { txid: string; vout: number; sequence: number } => ({
					txid: inputTxid(input),
					vout: input.index,
					sequence: input.sequence
				})
			)
		};
	}

	/**
	 * The daemon's balance figures over the real node: a BeignetNode built on
	 * the prototype (the balance-visibility idiom) whose wallet holds the
	 * given history and on-chain balance.
	 */
	function daemonOver(alice: LightningNode): {
		wallet: { transactions: Record<string, IWalletTx>; balance: number };
		info: () => {
			onchainBalanceSats: number;
			lightningBalanceSats: number;
			pendingCloseBalanceSats: number;
		};
	} {
		const wallet = {
			transactions: {} as Record<string, IWalletTx>,
			balance: 0,
			getBalance: (): number => wallet.balance
		};
		const daemon = Object.assign(Object.create(BeignetNode.prototype), {
			node: alice,
			wallet,
			networkName: 'regtest'
		});
		return { wallet, info: () => daemon.getInfo() };
	}

	it('stays in pendingCloseBalanceSats when the sweep confirms, and leaves it when the fallback recovery brings the sats into the wallet', async () => {
		const backend = new FallbackBackend();
		const fx = scene(80, {
			sweepDestinationScript: WALLET_SCRIPT,
			chainBackend: backend
		});
		try {
			const cm = fx.alice.getChannelManager();
			const fallback = fundingKeyScript(fx.alice);
			// What an earlier version's timeout close made on a node with a
			// wallet destination: a close whose monitor sweeps to the funding
			// key. The close given that script directly stands in for it.
			const forced = fx.alice.forceCloseChannel(fx.channelId, fallback);
			expect(forced.ok, forced.error).to.equal(true);
			const { commitment, toLocal, sweep, height } = maturedSweep(fx);
			expect(scriptsOf(sweep)).to.deep.equal([fallback.toString('hex')]);
			const localSats = Number(
				fx.alice.getChannel(fx.channelId)!.localBalanceMsat / 1000n
			);
			expect(localSats).to.be.greaterThan(0);

			const { wallet, info } = daemonOver(fx.alice);

			// Published, not in a block: still on its way, pending close.
			let read = info();
			expect(read.pendingCloseBalanceSats).to.equal(localSats);
			expect(read.onchainBalanceSats).to.equal(0);

			// The sweep confirms. The wallet does not scan the funding key, so
			// its history never holds this sweep: the sats sit at the fallback
			// until the recovery, and the figure still shows them.
			cm.handleOutputSpent(
				commitment.getId(),
				toLocal.outputIndex,
				sweep,
				height + 1
			);
			expect(
				cm
					.getMonitor(fx.channelId)!
					.getTrackedOutputs()
					.find((output): boolean => output === toLocal)!.status
			).to.equal(OutputStatus.SPEND_CONFIRMED);
			read = info();
			expect(read.pendingCloseBalanceSats).to.equal(localSats);
			expect(read.onchainBalanceSats).to.equal(0);

			// The existing fallback recovery finds the swept output at the
			// funding key and pays it to the wallet destination.
			backend.unspent = [
				{
					txid: sweep.getId(),
					outputIndex: 0,
					valueSat: Number(sweep.outs[0].value),
					height: height + 1
				}
			];
			const recovered = await fx.alice.recoverFallbackFunds({
				feeRatePerVbyte: 2
			});
			expect(recovered, 'the fallback recovery ran').to.not.equal(null);
			// The watcher publishes the close's own transactions through the
			// same backend: the recovery is the one spending the sweep.
			const spendsOfSweep = backend.published
				.map((hex): bitcoin.Transaction => bitcoin.Transaction.fromHex(hex))
				.filter((tx): boolean =>
					tx.ins.some((input): boolean => inputTxid(input) === sweep.getId())
				);
			expect(spendsOfSweep.length).to.equal(1);
			const recovery = spendsOfSweep[0];
			expect(recovery.getId()).to.equal(recovered!.txid);
			expect(recovery.ins.map(inputTxid)).to.deep.equal([sweep.getId()]);
			expect(scriptsOf(recovery)).to.deep.equal([
				WALLET_SCRIPT.toString('hex')
			]);
			expect(recovered!.amountSat).to.be.lessThan(Number(sweep.outs[0].value));

			// The wallet counts the recovery from its mempool sighting on, and
			// that sighting ends the count: the sats are counted once.
			wallet.transactions[recovered!.txid] = walletEntry(recovery);
			wallet.balance = recovered!.amountSat;
			read = info();
			expect(read.pendingCloseBalanceSats).to.equal(0);
			expect(read.onchainBalanceSats).to.equal(recovered!.amountSat);
			expect(
				read.onchainBalanceSats +
					read.lightningBalanceSats +
					read.pendingCloseBalanceSats
			).to.equal(recovered!.amountSat);

			// The wallet drops the recovery again: the sats are back here.
			wallet.transactions[recovered!.txid].exists = false;
			wallet.balance = 0;
			read = info();
			expect(read.pendingCloseBalanceSats).to.equal(localSats);
			expect(read.onchainBalanceSats).to.equal(0);
			delete wallet.transactions[recovered!.txid].exists;
			wallet.balance = recovered!.amountSat;

			// The sweep reaching final depth changes nothing.
			cm.handleNewBlock(height + 1 + 100);
			expect(
				cm
					.getMonitor(fx.channelId)!
					.getTrackedOutputs()
					.find((output): boolean => output === toLocal)!.status
			).to.equal(OutputStatus.IRREVOCABLY_RESOLVED);
			read = info();
			expect(read.pendingCloseBalanceSats).to.equal(0);
			expect(read.onchainBalanceSats).to.equal(recovered!.amountSat);
		} finally {
			fx.destroy();
		}
	});

	it('with no destination configured, a timeout close swept to the funding key stays pending once the sweep confirms', () => {
		// An ordinary wallet with no address: its sweep pays the fallback and
		// no recovery can run, so the figure is the only place the sats show.
		const fx = scene(90);
		try {
			const cm = fx.alice.getChannelManager();
			stall(fx, ChannelState.AWAITING_REESTABLISH, ChannelState.NORMAL);
			scanPastTimeout(fx.alice);
			const { commitment, toLocal, sweep, height } = maturedSweep(fx);
			expect(scriptsOf(sweep)).to.deep.equal([
				fundingKeyScript(fx.alice).toString('hex')
			]);
			const localSats = Number(
				fx.alice.getChannel(fx.channelId)!.localBalanceMsat / 1000n
			);
			cm.handleOutputSpent(
				commitment.getId(),
				toLocal.outputIndex,
				sweep,
				height + 1
			);
			const read = daemonOver(fx.alice).info();
			expect(read.pendingCloseBalanceSats).to.equal(localSats);
			expect(read.onchainBalanceSats).to.equal(0);
		} finally {
			fx.destroy();
		}
	});

	describe('only a live wallet transaction that spends the balance sweep ends the count', () => {
		const channelId = Buffer.alloc(32, 7);
		const commitmentTxid = 'aa'.repeat(32);
		const recoveryTxid = 'cc'.repeat(32);
		const fundingAddress = bitcoin.payments.p2wpkh({
			hash: Buffer.alloc(20, 0x33),
			network: NETWORK
		}).address!;
		const fallback = bitcoin.address.toOutputScript(fundingAddress, NETWORK);
		const sweepAt = (value: number): bitcoin.Transaction => {
			const tx = new bitcoin.Transaction();
			tx.version = 2;
			tx.addInput(Buffer.from(commitmentTxid, 'hex').reverse(), 0);
			tx.addOutput(fallback, value);
			return tx;
		};
		// The sweep the monitor published, and the fee bump that rebuilt it.
		const sweep = sweepAt(9_000);
		const bumped = sweepAt(8_000);
		const recoveryOf = (
			txid: string,
			exists?: boolean
		): Record<string, IWalletTx> => ({
			[recoveryTxid]: {
				txid: recoveryTxid,
				vin: [{ txid, vout: 0, sequence: 0xffffffff }],
				...(exists === undefined ? {} : { exists })
			}
		});
		const pending = (
			balanceOutput: Partial<ITrackedOutput>,
			transactions: Record<string, IWalletTx> = {}
		): number => {
			const outputs = [
				{
					txid: commitmentTxid,
					outputIndex: 0,
					outputType: OutputType.TO_LOCAL,
					status: OutputStatus.SPEND_CONFIRMED,
					sweepTxHex: sweep.toHex(),
					...balanceOutput
				}
			];
			const daemon = Object.assign(Object.create(BeignetNode.prototype), {
				networkName: 'regtest',
				wallet: { transactions },
				node: {
					getFundingAddress: (): string => fundingAddress,
					listChannels: (): unknown[] => [
						{
							channelId,
							state: ChannelState.FORCE_CLOSED,
							localBalanceMsat: 10_000_000n
						}
					],
					getChannelManager: (): unknown => ({
						getMonitor: (): unknown => ({
							getFullState: (): unknown => ({
								commitmentBroadcast: {
									commitmentType: CommitmentType.OUR_COMMITMENT,
									txid: commitmentTxid
								}
							}),
							getTrackedOutputs: (): unknown[] => outputs
						})
					})
				}
			});
			return daemon.getPendingCloseBalanceSats();
		};

		it('our own sweep to the funding key in a block, with no recovery yet, is still pending', () => {
			// The sats sit at the fallback: in no other figure until the recovery.
			expect(pending({ resolutionTxid: sweep.getId() })).to.equal(10_000);
			expect(
				pending({
					status: OutputStatus.IRREVOCABLY_RESOLVED,
					resolutionTxid: sweep.getId()
				})
			).to.equal(10_000);
		});

		it('the recovery of the sweep ends the count, in a block or not, and a dropped one puts it back', () => {
			expect(
				pending({ resolutionTxid: sweep.getId() }, recoveryOf(sweep.getId()))
			).to.equal(0);
			expect(
				pending(
					{
						status: OutputStatus.IRREVOCABLY_RESOLVED,
						resolutionTxid: sweep.getId()
					},
					recoveryOf(sweep.getId())
				)
			).to.equal(0);
			expect(
				pending(
					{ resolutionTxid: sweep.getId() },
					recoveryOf(sweep.getId(), false)
				)
			).to.equal(10_000);
		});

		it('a recovery of a sweep still in the mempool ends the count (no double count)', () => {
			expect(
				pending(
					{ status: OutputStatus.SPEND_BROADCAST },
					recoveryOf(sweep.getId())
				)
			).to.equal(0);
		});

		it('a recovery of an earlier version that confirmed after a fee bump ends the count (no double count)', () => {
			expect(
				pending(
					{ sweepTxHex: bumped.toHex(), resolutionTxid: sweep.getId() },
					recoveryOf(sweep.getId())
				)
			).to.equal(0);
		});

		it('a wallet transaction that spends anything else does not', () => {
			expect(
				pending({ resolutionTxid: sweep.getId() }, recoveryOf('bb'.repeat(32)))
			).to.equal(10_000);
			// The spend the monitor saw is the sweep read, not the one it built.
			expect(
				pending(
					{ sweepTxHex: bumped.toHex(), resolutionTxid: sweep.getId() },
					recoveryOf(bumped.getId())
				)
			).to.equal(10_000);
			// No sweep yet: nothing to spend.
			expect(
				pending(
					{ status: OutputStatus.CONFIRMED, sweepTxHex: undefined },
					recoveryOf(sweep.getId())
				)
			).to.equal(10_000);
		});
	});
});
