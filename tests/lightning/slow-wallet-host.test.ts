/**
 * A wallet host that needs a little more than three minutes to check a funding
 * in its block, as one does that reads a long history over a slow server. The
 * chain watcher checks the funding again every 60 seconds and at each block, so
 * several checks begin while the host works.
 *
 * The host's answer is about one block. It counts for a check that finds the
 * funding in that block, however many began meanwhile, and the host is not asked
 * for the block again while it works. Another block, a spent output and a close
 * end it. The host here reads `currentLock()` first and last, as a wallet host
 * does.
 *
 * The check itself waits for none of it: it ends once it has the chain's proof,
 * so what a check sends again at each tip goes whatever the host does.
 *
 * An asset splice and an opening run here; a conversion runs in
 * slow-wallet-host-conversion.test.ts. The chain watcher and the manager are the
 * engine's, on a clock that the test moves; the server is a tip and the block it
 * lists the funding in.
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
	ChainWatcher,
	computeScriptHash
} from '../../src/lightning/chain/chain-watcher';
import type { IAssetSpliceConfirmation } from '../../src/lightning/channel/asset-splice-confirmation';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import {
	ChannelManager,
	type IChannelManagerConfig
} from '../../src/lightning/channel/channel-manager';
import { encodeSpliceLockedMessage } from '../../src/lightning/message/splice';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';
import { TwoExitBackend } from './helpers/conversion-two-exits';
import { records } from './helpers/final-network';
import {
	LOCK_MOVED,
	SLOW,
	SlowHost,
	tick,
	TWO_TIPS
} from './helpers/slow-host';

/** The funding's block, at the lock depth of 3 under the first tip. */
const HEIGHT = 20;
const HERE = { height: HEIGHT, block: 'b0'.repeat(32) };
const ELSEWHERE = { height: HEIGHT, block: 'b1'.repeat(32) };
/** Back in the mempool, on a branch without its block. */
const UNMINED = { height: 0, block: '' };

describe('A slow wallet host', function () {
	this.timeout(60000);
	let dir: string, f: ReturnType<typeof setupAssetSpliceProofs>;
	let host: SlowHost, reports: string[];
	let manager: ChannelManager, watcher: ChainWatcher, backend: TwoExitBackend;
	/** The server's words. */
	let tip: number, listed: typeof HERE | undefined, spent: boolean;
	/** How many of its next answers are errors: the coins of a script, a block's proof. */
	let failing: number, unproved: number;
	/** What its answers on the coins of a script wait for, and those on a block's proof. */
	let held: Promise<void> | undefined, proving: Promise<void> | undefined;
	let watched: { txid: string; index: number; depth: number };
	/** What the wallet sent, each with the tip at which it did. */
	let sent: { tip: number; txid: string }[];

	/** A wallet's start: its manager and its watcher, over the store it has. */
	const start = async (): Promise<void> => {
		const { store, party } = f.devices[0];
		const dualFunding = {
			verifySpliceFunding: (ctx: IAssetSpliceConfirmation): Promise<void> =>
				host.answer('verify', ctx),
			confirmSpliceFunding: (ctx: IAssetSpliceConfirmation): Promise<void> =>
				host.answer('import', ctx),
			retractSpliceFunding: (ctx: IAssetSpliceConfirmation): Promise<void> =>
				host.answer('retract', ctx),
			confirmFunding: (): Promise<void> => host.answer('import'),
			retractFunding: (): Promise<void> => host.answer('retract')
		};
		manager = new ChannelManager({
			finalOpening: { storage: store, root: party.root, dualFunding },
			auxiliaryChannels: { dualFunding },
			verifyRemoteFundingInput: async (): Promise<string> => 'unspent',
			persistence: { persist: () => 'committed' }
		} as unknown as IChannelManagerConfig);
		manager.on('error', (_id, text): void => {
			reports.push(text);
		});
		manager.restoreAssetSpliceWatches(f.id);
		const { txid, index, depth } = watched;
		const e = f.evidence(0);
		const funding = [e.parent, e.candidate]
			.map((b): Transaction => Transaction.fromHex(b.funding.fundingTxHex))
			.find((tx): boolean => tx.getId() === txid)!;
		const out = funding.outs[index];
		backend = new TwoExitBackend();
		backend.setTransaction(funding);
		const ours = computeScriptHash(out.script);
		backend.getScriptHashHistory = async (
			hash
		): Promise<{ txid: string; height: number }[]> =>
			listed && hash === ours ? [{ txid, height: listed.height }] : [];
		backend.listUnspent = async (): Promise<
			{ txid: string; outputIndex: number; valueSat: number; height: number }[]
		> => {
			await held;
			if (failing) {
				failing--;
				throw new Error('The server is busy');
			}
			return listed && !spent
				? [
						{
							txid,
							outputIndex: index,
							valueSat: out.value,
							height: listed.height
						}
				  ]
				: [];
		};
		backend.getAssetSpliceInclusion = async (
			_txid,
			height
		): Promise<IAssetSpliceAnchor> => {
			await proving;
			if (unproved) {
				unproved--;
				throw new Error('The server is busy');
			}
			return {
				txid,
				blockHash: listed!.block,
				confirmations: tip - height + 1
			};
		};
		const take = backend.broadcastTransaction.bind(backend);
		backend.broadcastTransaction = async (hex): Promise<string> => {
			sent.push({ tip, txid: Transaction.fromHex(hex).getId() });
			return take(hex);
		};
		watcher = new ChainWatcher({ backend, channelManager: manager });
		watcher.on('error', (error: Error): void => {
			reports.push(error.message);
		});
		// As the node does.
		watcher.on('funding:depth-lost', (id: Buffer, lost?: string): void =>
			manager.forgetFinalFundingConfirmation(id, lost)
		);
		await watcher.start();
		backend.newBlock(tip);
		void watcher.watchFinalFundingOutput(
			Buffer.from(f.id, 'hex'),
			txid,
			index,
			depth,
			out.script,
			out.value,
			true
		);
		await tick();
	};
	/** The wallet stops in the middle and starts again over its store. */
	const restart = async (): Promise<void> => {
		watcher.stop();
		await start();
	};
	const block = async (linked: boolean, where = listed): Promise<void> => {
		tip++;
		listed = where;
		backend.newBlock(tip, linked);
		await tick();
	};
	const twoTips = (linked: [boolean, boolean]): void => {
		for (const l of linked) backend.newBlock(++tip, l);
	};
	/** The next block, whose check the server leaves waiting until the answer is called. */
	const heldBlock = async (): Promise<() => Promise<void>> => {
		let serve!: () => void;
		held = new Promise<void>((resolve): void => {
			serve = resolve;
		});
		await block(true);
		return async (): Promise<void> => {
			serve();
			await tick();
		};
	};

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slow-wallet-host-'));
		f = setupAssetSpliceProofs(dir);
		f.fundOpening();
		reports = [];
		tip = HEIGHT + 2;
		listed = HERE;
		spent = false;
		failing = unproved = 0;
		held = proving = undefined;
		sent = [];
		host = new SlowHost();
	});
	afterEach(() => {
		watcher?.stop();
		host.stop();
		for (const d of f.devices) d.store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const blocks = { here: HERE.block, elsewhere: ELSEWHERE.block };

	/** What can come while the host works and leaves the funding in its block. */
	const MEANWHILE: { [what: string]: () => Promise<void> } = {
		'nothing but rechecks': async (): Promise<void> => undefined,
		'a new block': (): Promise<void> => block(true),
		'two blocks, of which the wallet hears the second': (): Promise<void> =>
			block(false),
		'a recheck the server does not answer': async (): Promise<void> => {
			failing = 1;
		}
	};

	describe('of an asset splice', () => {
		let txid: string;
		beforeEach(() => {
			f.retain(0);
			f.sign(0, f.context(0));
			const { fundingTxid, outputIndex } = f.evidence(0).candidate;
			txid = fundingTxid;
			watched = { txid, index: outputIndex, depth: 3 };
		});
		const peerLock = (): Promise<boolean> =>
			manager.receiveAssetSpliceLocked(
				f.devices[1].party.binding.nodeId,
				encodeSpliceLockedMessage({
					channelId: Buffer.from(f.id, 'hex'),
					fundingTxid: Buffer.from(txid, 'hex').reverse()
				})
			);
		/** The lock's rows and the import's on disk, a lock of ours with its block. */
		const rows = (): string[] =>
			(
				f.devices[0].store.readAssetSpliceJournal(f.id) as {
					records: {
						kind: string;
						event?: { kind: string; blockHash?: string };
					}[];
				}
			).records.flatMap((r): string[] =>
				r.kind === 'asset-splice-lock'
					? [
							r.event!.kind === 'local' && r.event!.blockHash !== HERE.block
								? 'local elsewhere'
								: r.event!.kind
					  ]
					: r.kind === 'asset-splice-imported'
					? ['imported']
					: []
			);
		const available = (): boolean =>
			manager.isAssetSpliceFundingAvailable(f.id, txid);
		/** Whether the channel takes payments on it. */
		const open = (): boolean =>
			(
				manager as unknown as {
					finalTransport: { hasDepth(id: string): boolean };
				}
			).finalTransport.hasDepth(f.id);

		describe('that verifies the funding', () => {
			beforeEach(async () => {
				host.takes = { verify: SLOW };
			});

			for (const [what, happens] of Object.entries(MEANWHILE))
				it(`gets its answer in with ${what} meanwhile, asked once`, async () => {
					await start();
					await host.until(100);
					await happens();
					await host.until(200);
					expect(host.ends('verify', blocks)).to.deep.equal([
						'0 here: answered'
					]);
					expect(rows()).to.deep.equal(['local']);
				});

			it("gets its answer in with the peer's lock meanwhile, asked once, and the splice is adopted", async () => {
				await start();
				await host.until(100);
				void peerLock();
				await host.until(200);
				expect(host.ends('verify', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows()).to.deep.equal(['peer', 'local', 'adopt', 'imported']);
			});

			it('has an answer that comes while no check is current heard by the next, and by that one alone', async () => {
				await start();
				await host.until(170);
				failing = 1;
				await host.until(200);
				expect(host.ends('verify', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows(), 'before the next check').to.deep.equal([]);
				await host.until(250);
				expect(rows()).to.deep.equal(['local']);
				await host.until(310);
				expect(host.times('verify')).to.deep.equal([0, 300]);
			});

			it('has an answer that comes while the server keeps the newest check waiting heard by that one', async () => {
				await start();
				await host.until(185);
				const serve = await heldBlock();
				await host.until(200);
				expect(host.ends('verify', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows(), 'before the server answers').to.deep.equal([]);
				await serve();
				expect(rows()).to.deep.equal(['local']);
				expect(host.asked('verify')).to.have.length(1);
			});

			it('has its refusal reported, once, and is asked again at the next check', async () => {
				host.refuses = { verify: 'The proof does not verify' };
				await start();
				await host.until(230);
				expect(host.times('verify')).to.deep.equal([0]);
				expect(reports).to.deep.equal(['The proof does not verify']);
				host.refuses = {};
				await host.until(440);
				expect(host.times('verify')).to.deep.equal([0, 240]);
				expect(rows()).to.deep.equal(['local']);
			});

			it('is asked again at once when a new block came before its refusal', async () => {
				host.refuses = { verify: 'The block is not deep enough' };
				await start();
				await host.until(100);
				host.refuses = {};
				await block(true);
				await host.until(390);
				expect(reports).to.deep.equal([]);
				expect(host.times('verify')).to.deep.equal([0, 190]);
				expect(rows()).to.deep.equal(['local']);
			});

			it('is asked again once it has not answered for an hour, and its first answer does not count', async () => {
				host.takes = { verify: 3700 * 1000 };
				await start();
				await host.until(3590);
				expect(host.times('verify')).to.deep.equal([0]);
				await host.until(3750);
				expect(host.times('verify')).to.deep.equal([0, 3600]);
				expect(host.ends('verify', blocks)[0]).to.equal(
					'0 here: ' + LOCK_MOVED
				);
				expect(rows()).to.deep.equal([]);
			});

			it('is asked again at a start, and the answer to the wallet before it is nothing to the new one', async () => {
				await start();
				await host.until(100);
				await restart();
				await host.until(280);
				expect(rows(), 'the old answer came').to.deep.equal([]);
				await host.until(300);
				expect(host.times('verify')).to.deep.equal([0, 100]);
				expect(rows()).to.deep.equal(['local']);
			});

			it('does not lock on its answer for a block that was replaced meanwhile, and is asked for the new one at once', async () => {
				await start();
				await host.until(100);
				await block(false, ELSEWHERE);
				await host.until(280);
				expect(rows(), 'the old answer came').to.deep.equal([]);
				await host.until(295);
				expect(
					host.ends('verify', blocks).map((e) => e.split(':')[0])
				).to.deep.equal(['0 here', '100 elsewhere']);
				expect(rows()).to.deep.equal(['local elsewhere']);
			});

			for (const [what, linked] of Object.entries(TWO_TIPS))
				it(`does not lock on its answer for a block that ${what} replaced`, async () => {
					await start();
					await host.until(100);
					listed = ELSEWHERE;
					twoTips(linked);
					await tick();
					await host.until(280);
					expect(rows(), 'the old answer came').to.deep.equal([]);
					await host.until(295);
					expect(host.ends('verify', blocks)).to.deep.equal([
						'0 here: ' + LOCK_MOVED,
						'100 elsewhere: answered'
					]);
					expect(rows()).to.deep.equal(['local elsewhere']);
				});

			it('is asked again when the funding was in another block meanwhile, though it is in the first one again', async () => {
				await start();
				await host.until(100);
				await block(false, ELSEWHERE);
				await host.until(110);
				await block(false, HERE);
				await host.until(295);
				expect(rows(), 'the two old answers came').to.deep.equal([]);
				await host.until(305);
				expect(host.ends('verify', blocks)).to.deep.equal([
					'0 here: ' + LOCK_MOVED,
					'100 elsewhere: ' + LOCK_MOVED,
					'110 here: answered'
				]);
				expect(rows()).to.deep.equal(['local']);
			});

			it('gets its answer in when the funding was in no block meanwhile and is in that one again', async () => {
				await start();
				await host.until(100);
				await block(false, UNMINED);
				await host.until(130);
				await block(false, HERE);
				await host.until(200);
				expect(host.ends('verify', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows()).to.deep.equal(['local']);
			});

			it('has nothing locked by its answer while the funding is in no block', async () => {
				await start();
				await host.until(100);
				await block(false, UNMINED);
				await host.until(400);
				expect(host.ends('verify', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows()).to.deep.equal([]);
			});

			it('is asked again once the output is spent, and its first answer does not count', async () => {
				await start();
				await host.until(100);
				spent = true;
				await host.until(300);
				expect(rows(), 'the first answer came').to.deep.equal([]);
				await host.until(320);
				expect(host.times('verify')).to.deep.equal([0, 120]);
				expect(rows()).to.deep.equal(['local']);
			});

			it('does not lock a splice whose output a close spent meanwhile, and is asked no more', async () => {
				await start();
				await host.until(100);
				manager.handleFundingSpent(
					Buffer.from(f.id, 'hex'),
					Transaction.fromHex(f.evidence(0).candidate.remoteCommitment),
					tip,
					Buffer.alloc(0)
				);
				spent = true;
				await host.until(400);
				expect(host.asked('verify')).to.have.length(1);
				expect(rows()).to.deep.equal([]);
			});

			it('is asked again when the output was spent for a while', async () => {
				await start();
				await host.until(100);
				spent = true;
				unproved = 1;
				await host.until(130);
				spent = false;
				await host.until(400);
				expect(host.times('verify')).to.deep.equal([0, 180]);
				expect(rows()).to.deep.equal(['local']);
			});

			it('gets an answer in after the lock too, so the channel can pay', async () => {
				host.takes = {};
				await start();
				await peerLock();
				await tick();
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
				host.takes = { verify: SLOW };
				const pays = (): boolean =>
					(
						manager as unknown as {
							assetUpdateHeight(id: string): number | undefined;
						}
					).assetUpdateHeight(f.id) !== undefined;
				expect(pays(), 'before the slow checks').to.equal(true);
				let seconds = 0;
				await host.until(65);
				for (let t = 70; t <= 900; t += 10) {
					await host.until(t);
					if (pays()) seconds += 10;
				}
				expect(seconds, 'seconds it could pay').to.be.above(60);
				expect(available()).to.equal(true);
			});
		});

		describe('that never answers, or late', () => {
			/** Longer than the test, and no more than a timer takes. */
			const NEVER = 20 * 24 * 3600 * 1000;
			let checked: number[];
			beforeEach(() => {
				// The rules under which a check sends an exit again.
				records().turnOnMainnetRules(f.devices[0].store);
				checked = [];
			});
			const begin = async (): Promise<void> => {
				await start();
				watcher.on('final:checked', (): void => {
					checked.push(tip);
				});
			};
			/** This side's exit of the splice's funding, asked for now. */
			const exit = (): string => {
				const result = manager.forceClose(
					Buffer.from(f.id, 'hex'),
					Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 7)])
				);
				expect(result.error).to.equal(undefined);
				const [action] = result.actions as { tx: Buffer }[];
				return Transaction.fromBuffer(action.tx).getId();
			};
			/** The tips at which it went to the server. */
			const tipsOf = (id: string): number[] => [
				...new Set(sent.filter((s) => s.txid === id).map((s) => s.tip))
			];
			/** Blocks ten minutes apart, the first in ten minutes. */
			const blocksCome = async (count: number): Promise<number[]> => {
				const tips = [];
				for (let n = 0; n < count; n++) {
					await host.until(host.seconds + 600);
					await block(true);
					tips.push(tip);
				}
				return tips;
			};

			it('has an exit of the funding sent again at every tip', async () => {
				await begin();
				const id = exit();
				await tick();
				host.takes = { verify: NEVER };
				const first = tip;
				expect(tipsOf(id)).to.deep.equal([first]);
				const tips = await blocksCome(5);
				expect(tipsOf(id)).to.deep.equal([first, ...tips]);
			});

			it('has a close by force taken after a start, and its exit sent at every tip', async () => {
				host.takes = { verify: NEVER };
				await begin();
				const id = exit();
				await tick();
				const first = tip;
				const tips = await blocksCome(5);
				expect(tipsOf(id)).to.deep.equal([first, ...tips]);
				expect(rows(), 'without its answer').to.deep.equal([]);
			});

			it('has a check end at every tip while it takes an import back', async () => {
				await begin();
				await peerLock();
				await tick();
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
				host.takes = { retract: NEVER };
				listed = UNMINED;
				checked = [];
				const tips = await blocksCome(4);
				expect(rows().slice(-1)).to.deep.equal(['reconcile']);
				expect([...new Set(checked)]).to.include.members(tips);
				expect(open()).to.equal(false);
			});

			it('that answers after two blocks has the splice adopted once, though each check ended before it', async () => {
				host.takes = { verify: 1300 * 1000 };
				await begin();
				void peerLock();
				const tips = await blocksCome(2);
				expect(rows(), 'before its answer').to.deep.equal(['peer']);
				expect([...new Set(checked)]).to.include.members(tips);
				await host.until(1320);
				expect(rows()).to.deep.equal(['peer', 'local', 'adopt', 'imported']);
				await blocksCome(3);
				expect(rows()).to.deep.equal(['peer', 'local', 'adopt', 'imported']);
				expect(host.times('import')).to.deep.equal([1300]);
				expect(reports).to.deep.equal([]);
			});

			it('opens the channel for payments with its answer, not with the next check', async () => {
				await begin();
				await peerLock();
				await tick();
				expect(open()).to.equal(true);
				host.takes = { verify: SLOW };
				const at = host.seconds;
				await restart();
				await host.until(at + 185);
				expect(open(), 'before its answer').to.equal(false);
				await host.until(at + 192);
				expect(open()).to.equal(true);
			});

			it('closes the channel for payments with its refusal', async () => {
				await begin();
				await peerLock();
				await tick();
				host.takes = { verify: 20 * 1000 };
				host.refuses = { verify: 'The proof does not verify' };
				await host.until(host.seconds + 65);
				expect(open(), 'before its refusal').to.equal(true);
				await host.until(host.seconds + 20);
				expect(open()).to.equal(false);
				expect(reports).to.deep.equal(['The proof does not verify']);
			});

			it('counts as a check that runs until its answer, so a new splice waits for it', async () => {
				const runs = (): boolean =>
					(
						manager as unknown as {
							finalFundingChecks: Map<string, () => boolean>;
						}
					).finalFundingChecks.get(`${f.id}/${txid}:${watched.index}`)?.() ===
					true;
				await begin();
				await host.until(host.seconds + 65);
				expect(runs(), 'a quick host').to.equal(false);
				host.takes = { verify: 20 * 1000 };
				await host.until(host.seconds + 60);
				expect(runs()).to.equal(true);
				await host.until(host.seconds + 20);
				expect(runs()).to.equal(false);
			});

			it('says nothing of the funding with an answer that comes once that has left its block', async () => {
				host.takes = { verify: SLOW };
				await begin();
				const told: string[] = [];
				for (const event of ['funding:confirmed', 'funding:depth-lost'])
					watcher.on(event, (): void => {
						told.push(event);
					});
				await host.until(100);
				await block(false, UNMINED);
				await host.until(400);
				expect(host.ends('verify', blocks)).to.deep.equal(['0 here: answered']);
				expect(told).to.deep.equal(['funding:depth-lost']);
			});

			it('has a check run until the server proves the block, which says nothing once the funding has left that', async () => {
				let serve!: () => void;
				proving = new Promise<void>((resolve): void => {
					serve = resolve;
				});
				await begin();
				const told: string[] = [];
				watcher.on('funding:confirmed', (): void => {
					told.push('funding:confirmed');
				});
				await host.until(30);
				expect(checked, 'before the proof').to.deep.equal([]);
				await block(false, UNMINED);
				expect(checked).to.deep.equal([tip]);
				serve();
				await tick();
				expect(checked).to.deep.equal([tip]);
				expect(told).to.deep.equal([]);
			});
		});

		describe('that imports the funding', () => {
			beforeEach(() => {
				host.takes = { import: SLOW };
			});
			const adopt = async (): Promise<void> => {
				await start();
				void peerLock();
				await tick();
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt']);
			};

			for (const [what, happens] of Object.entries(MEANWHILE))
				it(`gets its answer in with ${what} meanwhile, asked once`, async () => {
					await adopt();
					await host.until(100);
					await happens();
					await host.until(250);
					expect(host.ends('import', blocks)).to.deep.equal([
						'0 here: answered'
					]);
					expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
					expect(available()).to.equal(true);
				});

			it('has an answer that comes while no check is current landed by the next', async () => {
				await adopt();
				await host.until(170);
				failing = 1;
				await host.until(200);
				expect(host.ends('import', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows(), 'before the next check').to.not.include('imported');
				await host.until(400);
				expect(host.asked('import')).to.have.length(1);
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
			});

			it('has an answer that comes while the server keeps the newest check waiting landed by that one', async () => {
				await adopt();
				await host.until(185);
				const serve = await heldBlock();
				await host.until(200);
				expect(host.ends('import', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows(), 'before the server answers').to.not.include('imported');
				await serve();
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
				expect(host.asked('import')).to.have.length(1);
			});

			it('gets its answer in though the last check got no proof', async () => {
				await adopt();
				await host.until(170);
				unproved = 1;
				await host.until(250);
				expect(host.ends('import', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
			});

			it('is not asked again when each check takes as long as the import', async () => {
				host.takes = { verify: SLOW, import: SLOW };
				await start();
				void peerLock();
				await host.until(200);
				expect(rows()).to.deep.equal(['peer', 'local', 'adopt']);
				await host.until(900);
				expect(host.asked('import')).to.have.length(1);
				expect(rows()).to.deep.equal(['peer', 'local', 'adopt', 'imported']);
			});

			it('is asked again at a start, and imports once', async () => {
				await adopt();
				await host.until(100);
				await restart();
				await host.until(280);
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt']);
				await host.until(300);
				expect(host.times('import')).to.deep.equal([0, 100]);
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
			});

			it('imports nothing at a block that was replaced meanwhile', async () => {
				await adopt();
				await host.until(100);
				await block(false, ELSEWHERE);
				await host.until(400);
				expect(host.ends('import', blocks)).to.deep.equal([
					'0 here: ' + LOCK_MOVED
				]);
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'reconcile']);
				expect(host.asked('retract')).to.have.length(1);
			});

			for (const [what, linked] of Object.entries(TWO_TIPS)) {
				it(`reads no lock after ${what}, until a check finds the funding in its block`, async () => {
					await adopt();
					await host.until(100);
					const [call] = host.asked('import');
					expect(call.holds(), 'before them').to.equal(true);
					unproved = 1;
					twoTips(linked);
					expect(call.holds(), 'in the same turn').to.equal(false);
					await host.until(110);
					expect(call.holds(), 'after a check without a proof').to.equal(false);
					await host.until(125);
					expect(call.holds(), 'after one with it').to.equal(true);
					await host.until(250);
					expect(host.ends('import', blocks)).to.deep.equal([
						'0 here: answered'
					]);
					expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
				});

				it(`reads no lock again after ${what} replaced the block`, async () => {
					await adopt();
					await host.until(100);
					const [call] = host.asked('import');
					listed = ELSEWHERE;
					twoTips(linked);
					expect(call.holds(), 'in the same turn').to.equal(false);
					await host.until(180);
					expect(call.holds(), 'after two checks').to.equal(false);
					await host.until(400);
					expect(host.ends('import', blocks)).to.deep.equal([
						'0 here: ' + LOCK_MOVED
					]);
					expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'reconcile']);
				});
			}

			it('imports nothing once the funding was in another block meanwhile, though it is in the first one again', async () => {
				await adopt();
				await host.until(100);
				const [call] = host.asked('import');
				await block(false, ELSEWHERE);
				await host.until(110);
				await block(false, HERE);
				expect(call.holds(), 'in its block again').to.equal(false);
				await host.until(400);
				expect(host.ends('import', blocks)).to.deep.equal([
					'0 here: ' + LOCK_MOVED
				]);
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'reconcile']);
				expect(host.asked('retract')).to.have.length(1);
			});

			for (const linked of [false, true])
				it(`gets its answer in when the server had the funding in no block meanwhile, at a tip that ${
					linked ? 'is' : 'may not be'
				} on the last one, and has it in that one again`, async () => {
					await adopt();
					await host.until(100);
					const [call] = host.asked('import');
					await block(linked, UNMINED);
					expect(call.holds(), 'in no block').to.equal(false);
					await host.until(130);
					await block(linked, HERE);
					expect(call.holds(), 'in its block again').to.equal(true);
					await host.until(250);
					expect(host.ends('import', blocks)).to.deep.equal([
						'0 here: answered'
					]);
					expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
				});

			for (const [what, where] of Object.entries({
				'in no block': UNMINED,
				'at another height, without a proof': { ...ELSEWHERE, height: 21 }
			}))
				it(`reads no lock once a check finds the funding ${what}, though no new tip was told`, async () => {
					await adopt();
					await host.until(100);
					const [call] = host.asked('import');
					expect(call.holds(), 'before it').to.equal(true);
					listed = where;
					unproved = 1;
					await host.until(125);
					expect(call.holds(), 'after it').to.equal(false);
					listed = HERE;
					unproved = 0;
					await host.until(250);
					expect(host.ends('import', blocks)).to.deep.equal([
						'0 here: answered'
					]);
					expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
				});

			it('reads no lock while only an older view has the funding in its block again', async () => {
				await adopt();
				await host.until(100);
				const [call] = host.asked('import');
				await block(true, UNMINED);
				listed = HERE;
				const newer = tip;
				for (const at of [newer - 1, newer]) {
					tip = at;
					backend.newBlock(tip);
					await tick();
					expect(call.holds(), 'at ' + at).to.equal(at === newer);
				}
				await host.until(250);
				expect(host.ends('import', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
			});

			it('has what it wrote as the tip changed counted by the next check that finds the funding in its block', async () => {
				await adopt();
				host.atWrite.import = (): void => {
					unproved = 1;
					backend.newBlock(++tip, false);
				};
				await host.until(200);
				expect(host.ends('import', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows(), 'before that check').to.not.include('imported');
				await host.until(400);
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
				expect(host.asked('import')).to.have.length(1);
				expect(host.asked('retract')).to.be.empty;
				expect([...host.kept]).to.deep.equal([HERE.block]);
			});

			it('has what it wrote as the funding left the block taken back', async () => {
				await adopt();
				host.atWrite.import = (): void => {
					listed = ELSEWHERE;
					backend.newBlock(++tip, false);
				};
				await host.until(400);
				expect(host.ends('import', blocks)).to.deep.equal(['0 here: answered']);
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'reconcile']);
				expect(host.ends('retract', blocks)).to.deep.equal([
					'190 here: answered'
				]);
				expect([...host.kept]).to.be.empty;
			});

			it('is asked again once the output is spent', async () => {
				await adopt();
				await host.until(100);
				spent = true;
				await host.until(400);
				expect(host.ends('import', blocks)).to.deep.equal([
					'0 here: ' + LOCK_MOVED,
					'190 here: answered'
				]);
				expect(rows()).to.deep.equal(['local', 'peer', 'adopt', 'imported']);
			});
		});
	});

	describe('of an opening', () => {
		beforeEach(() => {
			const { fundingTxid, outputIndex, minimumDepth } = f.evidence(0).parent;
			watched = { txid: fundingTxid, index: outputIndex, depth: minimumDepth };
			host.takes = { import: SLOW };
		});
		const ready = (): boolean =>
			(
				manager as unknown as {
					finalTransport: { hasDepth(id: string): boolean };
				}
			).finalTransport.hasDepth(f.id);

		for (const [what, happens] of Object.entries(MEANWHILE))
			it(`gets its answer in with ${what} meanwhile, asked once`, async () => {
				await start();
				await host.until(100);
				await happens();
				await host.until(200);
				expect(host.ends('import')).to.deep.equal(['0: answered']);
				await host.until(250);
				expect(ready()).to.equal(true);
			});

		it('is asked again at a start', async () => {
			await start();
			await host.until(100);
			await restart();
			await host.until(280);
			expect(ready()).to.equal(false);
			await host.until(300);
			expect(host.times('import')).to.deep.equal([0, 100]);
			expect(ready()).to.equal(true);
		});

		it('is asked again after a tip that took the place of the last one, and its first answer does not count', async () => {
			await start();
			await host.until(100);
			backend.newBlock(tip);
			await host.until(200);
			expect(ready(), 'the first answer came').to.equal(false);
			await host.until(400);
			expect(host.times('import')).to.deep.equal([0, 190]);
			expect(ready()).to.equal(true);
		});

		it('retracts once the funding is not listed', async () => {
			await start();
			await host.until(100);
			listed = undefined;
			await host.until(200);
			expect(ready()).to.equal(false);
			expect(host.asked('retract')).to.have.length(1);
		});
	});
});
