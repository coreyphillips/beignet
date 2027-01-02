/**
 * A wallet that can hold assets and that was moved, or put back from a copy.
 * Without an open final channel it starts by itself. With one it asks for the
 * person's word that no other copy runs, and signs no exit by itself until the
 * peer has said that its data is the newest. What two copies could have used
 * twice is new after each such start.
 */
import fs from 'fs';
import path from 'path';
import { payments, Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { ChannelState } from '../../src/lightning/channel/types';
import { getPublicKey } from '../../src/lightning/crypto/ecdh';
import { MessageType } from '../../src/lightning/message/types';
import {
	PaymentStatus,
	type IChannelInfo
} from '../../src/lightning/node/types';
import type { FinalOpeningAuthority } from '../../src/lightning/storage/final-opening-authority';
import type { IFinalWalletBinding } from '../../src/lightning/storage/final-wallet-format';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	closed,
	closeOf as assetCloseOf,
	run,
	SCRIPTS,
	start as startClose,
	stateOf,
	blocks
} from './helpers/asset-close-run';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	existingNodes,
	existingWallet,
	type IExistingNodes
} from './helpers/existing-wallet';
import { reportedVolume } from './helpers/reported-volume';
import {
	copyWallet,
	otherProgram,
	rowsOf,
	SIGNER
} from './helpers/wallet-files';

const ELSEWHERE = payments.p2wpkh({
	pubkey: getPublicKey(Buffer.alloc(32, 99))
}).output!;

describe('A wallet that was moved or put back from a copy', function () {
	this.timeout(240_000);
	let s: Scratch;
	const lives: IExistingNodes[] = [];
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('wallet-moved-');
	});
	afterEach((): void => {
		for (const live of lives.splice(0)) live.close();
		s.release();
	});

	const elsewhere = (): string => path.join(s.dir(), 'lightning.db');
	interface IKept {
		file: string;
		words: string;
		binding: IFinalWalletBinding;
	}
	const start = (
		{ binding }: IKept,
		file: string,
		onlyCopy?: boolean
	): SqliteStorage =>
		SqliteStorage.openFinalWallet(file, binding, { onlyCopy });
	/** How a start finds the signer. */
	const found = (kept: IKept, file: string, onlyCopy?: boolean): string => {
		const store = start(kept, file, onlyCopy);
		store.close();
		return store.signerAtStart;
	};
	const authority = (store: SqliteStorage): FinalOpeningAuthority =>
		(store as unknown as { openingAuthority: FinalOpeningAuthority })
			.openingAuthority;
	/** The rows of the database, and the bytes of its signer. */
	const inFiles = (file: string): unknown => [
		rowsOf(file),
		fs.existsSync(file + SIGNER) && fs.readFileSync(file + SIGNER, 'base64')
	];
	/** What a start of `file` is refused with. It changes nothing. */
	const refused = (
		kept: IKept,
		file: string,
		onlyCopy?: boolean
	): { code?: string; channelIds?: string[] } => {
		const before = inFiles(file);
		try {
			start(kept, file, onlyCopy).close();
		} catch (error) {
			expect(inFiles(file)).to.deep.equal(before);
			const { code, channelIds } = error as {
				code?: string;
				channelIds?: string[];
			};
			return { code, channelIds };
		}
		return {};
	};

	/** Ways a signer can be of no use, besides that it is gone. */
	const SIGNERS: [string, (file: string) => void][] = [
		['gone', (file): void => fs.rmSync(file + SIGNER)],
		['damaged', (file): void => fs.writeFileSync(file + SIGNER, 'no database')],
		[
			"another wallet's",
			(file): void => {
				const other = existingWallet(s);
				other.upgrade();
				fs.copyFileSync(other.file + SIGNER, file + SIGNER);
			}
		]
	];

	describe('without an open final channel', () => {
		const upgraded = (): IKept => {
			const wallet = existingWallet(s);
			wallet.store.saveMetadata('a-setting', 'kept');
			wallet.upgrade();
			return {
				file: wallet.file,
				words: wallet.mnemonic,
				binding: wallet.binding
			};
		};

		for (const [what, move] of [
			[
				'its folder has another name',
				(file: string): string => {
					const to = path.join(path.dirname(file) + '-new', 'lightning.db');
					fs.renameSync(path.dirname(file), path.dirname(to));
					s.closing(() =>
						fs.rmSync(path.dirname(to), { recursive: true, force: true })
					);
					return to;
				}
			],
			['it was copied', (file: string): string => copyWallet(file, elsewhere())]
		] as [string, (file: string) => string][])
			it(`is bound anew by itself: ${what}`, () => {
				const kept = upgraded();
				expect(found(kept, kept.file)).to.equal('kept');
				const file = move(kept.file);
				expect(found(kept, file)).to.equal('bound');
				expect(found(kept, file)).to.equal('kept');
				const store = start(kept, file);
				expect(store.loadMetadata('a-setting')).to.equal('kept');
				store.close();
			});

		for (const [what, spoil] of SIGNERS)
			it(`gets a new signer: the old one is ${what}`, () => {
				const kept = upgraded();
				const first = start(kept, kept.file);
				const used = first.allocateFinalChannelKeyIndex(1);
				first.close();
				spoil(kept.file);
				const store = start(kept, kept.file);
				expect(store.signerAtStart).to.equal('made');
				expect(store.loadMetadata('a-setting')).to.equal('kept');
				expect(store.allocateFinalChannelKeyIndex(1)).to.be.greaterThan(used);
				store.close();
				expect(found(kept, kept.file)).to.equal('kept');
			});

		it('goes on where two copies cannot meet', () => {
			const kept = upgraded();
			const key = Buffer.alloc(32, 1);
			const original = start(kept, kept.file);
			const own = authority(original).nonceContext(key).toString('hex');
			const close = authority(original).closeNonceContext(key).toString('hex');
			expect(close).to.equal(own);
			original.close();
			// A newer state than the copies have: the original goes on alone.
			const copies = [elsewhere(), elsewhere()];
			for (const to of copies) copyWallet(kept.file, to);
			const again = start(kept, kept.file);
			const indexes = [again.allocateFinalChannelKeyIndex(1)];
			again.close();
			const roots = [close];
			for (const file of copies) {
				const store = start(kept, file);
				indexes.push(store.allocateFinalChannelKeyIndex(1));
				roots.push(authority(store).closeNonceContext(key).toString('hex'));
				// This side's own commitments go on under the nonces they have.
				expect(authority(store).nonceContext(key).toString('hex')).to.equal(
					own
				);
				store.close();
				// It stays so at the next start, and a second move makes it new again.
				const next = start(kept, file);
				expect(authority(next).closeNonceContext(key).toString('hex')).to.equal(
					roots[roots.length - 1]
				);
				next.close();
				const third = start(kept, copyWallet(file, elsewhere()));
				indexes.push(third.allocateFinalChannelKeyIndex(1));
				roots.push(authority(third).closeNonceContext(key).toString('hex'));
				third.close();
			}
			expect(new Set(roots).size, 'close roots').to.equal(5);
			expect(new Set(indexes).size, 'key indexes').to.equal(5);
		});

		it('starts from a backup of its database, which never has a signer', async () => {
			const kept = upgraded();
			const store = start(kept, kept.file);
			const copy = elsewhere();
			await store.backup(copy);
			store.close();
			expect(fs.existsSync(copy + SIGNER)).to.equal(false);
			expect(found(kept, copy)).to.equal('made');
			expect(found(kept, copy)).to.equal('kept');
			const again = start(kept, copy);
			expect(again.loadMetadata('a-setting')).to.equal('kept');
			again.close();
		});

		it('is locked for every other program once it is bound', () => {
			const kept = upgraded();
			const file = copyWallet(kept.file, elsewhere());
			const store = start(kept, file);
			expect(store.signerAtStart).to.equal('bound');
			expect(otherProgram('write', file, kept.words).said).to.equal(
				'SQLITE_BUSY'
			);
			expect(otherProgram('write', file + SIGNER, kept.words).said).to.equal(
				'SQLITE_BUSY'
			);
			store.close();
			expect(otherProgram('start', file, kept.words).said).to.equal('done');
		});
	});

	describe('with an open final channel', () => {
		let world: Scratch;
		let kept: IKept;
		let id: string;
		/** The same wallet from before it had the channel. */
		let earlier: string;
		before(async (): Promise<void> => {
			world = scratch('wallet-moved-world-');
			const live = await existingNodes(world);
			live.upgrade(0);
			live.upgrade(1);
			live.change(0, ({ file }) => {
				earlier = copyWallet(file, path.join(world.dir(), 'lightning.db'));
			});
			await live.meet();
			id = await live.openFinal(600_000);
			live.close();
			const [wallet] = live.wallets;
			wallet.store.close();
			kept = {
				file: wallet.file,
				words: wallet.mnemonic,
				binding: wallet.binding
			};
		});
		after((): void => world.release());
		const unproven = (store: SqliteStorage): boolean =>
			store.loadMetadata('final-unproven/' + id) !== null;

		it('asks for the word once, and holds the channel until the peer speaks', () => {
			const file = copyWallet(kept.file, elsewhere());
			expect(refused(kept, file)).to.deep.equal({
				code: 'WALLET_MOVED',
				channelIds: [id]
			});
			expect(refused(kept, file, false).code).to.equal('WALLET_MOVED');
			const store = start(kept, file, true);
			expect(store.signerAtStart).to.equal('bound');
			expect(unproven(store)).to.equal(true);
			expect(() => store.requestFinalOpeningExit(id)).to.throw(
				'the channel closes once its peer has said'
			);
			store.close();
			const next = start(kept, file);
			expect(next.signerAtStart).to.equal('kept');
			expect(unproven(next), 'after a start without the peer').to.equal(true);
			next.proveFinalChannel(id);
			expect(unproven(next)).to.equal(false);
			next.close();
			// The word counts for one move.
			expect(refused(kept, copyWallet(file, elsewhere())).code).to.equal(
				'WALLET_MOVED'
			);
		});

		for (const [what, spoil] of SIGNERS)
			it(`does not start without its signer, which is ${what}`, () => {
				const file = copyWallet(kept.file, elsewhere());
				spoil(file);
				for (const word of [undefined, true])
					expect(refused(kept, file, word)).to.deep.equal({
						code: 'SIGNER_MISSING',
						channelIds: [id]
					});
			});

		it('does not start from a backup of its database either', async () => {
			const file = copyWallet(kept.file, elsewhere());
			const store = start(kept, file, true);
			const copy = elsewhere();
			await store.backup(copy);
			store.close();
			expect(refused(kept, copy, true)).to.deep.equal({
				code: 'SIGNER_MISSING',
				channelIds: [id]
			});
		});

		it('does not start from a database that lacks the channel, while its signer knows it', () => {
			const file = copyWallet(kept.file, elsewhere());
			fs.copyFileSync(earlier, file);
			for (const word of [undefined, true])
				expect(refused(kept, file, word)).to.deep.equal({
					code: 'WALLET_OUTDATED',
					channelIds: [id]
				});
			// Nothing of it stands in the way of the newer database.
			fs.copyFileSync(kept.file, file);
			expect(found(kept, file, true)).to.equal('bound');
			// Both files from then are an old copy, which cannot know.
			expect(found(kept, copyWallet(earlier, elsewhere()))).to.equal('bound');
		});

		it('is bound, or asks again, whenever the program dies', () => {
			const moved = (): string => copyWallet(kept.file, elsewhere());
			const { result, steps } = JSON.parse(
				otherProgram('bind', moved(), kept.words).said
			) as { result: string; steps: string[] };
			expect(result).to.equal('bound');
			const needs: boolean[] = [];
			for (const [n, name] of steps.entries()) {
				const file = moved();
				expect(otherProgram('bind', file, kept.words, n)).to.deep.equal({
					said: name,
					signal: 'SIGKILL'
				});
				const code = (() => {
					try {
						start(kept, file).close();
					} catch (error) {
						return (error as { code?: string }).code;
					}
					return undefined;
				})();
				needs.push(code === 'WALLET_MOVED');
				if (code !== undefined) expect(code).to.equal('WALLET_MOVED');
				const store = start(kept, file, true);
				expect(unproven(store), `step ${n}, ${name}`).to.equal(true);
				store.close();
			}
			expect(needs[0], 'before the binding').to.equal(true);
			// Once it is bound it stays so.
			expect(needs.slice(needs.indexOf(false))).to.not.include(true);
		});

		/**
		 * A volume without birth times, as `say` has the system tell it: over
		 * writes, restarts and a start under another device number.
		 */
		for (const [how, changeTime] of [
			['says so', false],
			['gives the change time in its place', true]
		] as [string, boolean][])
			it(`stays bound where the file system has no birth time and ${how}`, () => {
				const dir = s.dir();
				const file = copyWallet(kept.file, path.join(dir, 'lightning.db'));
				const volume = reportedVolume(dir);
				try {
					volume.mount(undefined, changeTime ? 'change time' : true);
					expect(refused(kept, file).code).to.equal('WALLET_MOVED');
					expect(found(kept, file, true)).to.equal('bound');
					for (let n = 0; n < 3; n++) {
						const store = start(kept, file);
						expect(store.signerAtStart, `start ${n}`).to.equal('kept');
						store.saveMetadata('a-setting', String(n));
						expect(store.allocateFinalChannelKeyIndex(1)).to.be.greaterThan(1);
						store.close();
						for (const each of [file, file + SIGNER])
							fs.utimesSync(each, new Date(), new Date(1e12 + n));
					}
					// The volume got another number: it costs the word once.
					volume.mount(volume.own + 7n, changeTime ? 'change time' : true);
					expect(refused(kept, file).code).to.equal('WALLET_MOVED');
					expect(found(kept, file, true)).to.equal('bound');
					expect(found(kept, file)).to.equal('kept');
				} finally {
					volume.restore();
				}
			});
	});

	describe('and its node', () => {
		const SATS = 1000n;
		/** Both kinds of channel, `sats` of the final one paid to side 1, and its ID. */
		const opened = async (
			sats = 350_000
		): Promise<[IExistingNodes, string]> => {
			const live = await existingNodes(s);
			lives.push(live);
			live.pay(0, 100_000);
			await live.pump();
			live.upgrade(0);
			live.upgrade(1);
			await live.meet();
			const id = await live.openFinal(600_000);
			if (sats) await paid(live, 0, sats);
			return [live, id];
		};
		const paid = async (
			live: IExistingNodes,
			from: 0 | 1,
			sats: number
		): Promise<void> => {
			const payment = live.pay(from, sats);
			await live.pump();
			expect(payment.status(), `${sats} from side ${from}`).to.equal(
				PaymentStatus.COMPLETED
			);
		};
		const channel = (
			live: IExistingNodes,
			i: 0 | 1,
			id: string
		): IChannelInfo => live.nodes[i].node.getChannel(Buffer.from(id, 'hex'))!;
		/** Side i goes on with `file`, or with a copy of its own, by the person's word. */
		const move = (live: IExistingNodes, i: 0 | 1, file?: string): void => {
			live.change(i, (wallet) => {
				wallet.file = file ?? copyWallet(wallet.file, elsewhere());
				wallet.onlyCopy = true;
			});
			expect(live.wallets[i].store.signerAtStart).to.equal('bound');
			live.wallets[i].onlyCopy = false;
		};
		/** Those of `txs` that spend the final channel's funding. */
		const closesOf = (
			live: IExistingNodes,
			id: string,
			txs: Transaction[]
		): Transaction[] => {
			const funding = Transaction.fromHex(
				live.wallets[1].store.loadFinalOpening(id)!.fundingTxHex
			).getHash();
			return txs.filter((tx) =>
				tx.ins.some(({ hash }) => hash.equals(funding))
			);
		};
		/** What closed the final channel on the chain. */
		const closeOf = (
			live: IExistingNodes,
			id: string
		): Transaction | undefined =>
			closesOf(
				live,
				id,
				[...live.chain.confirmed.values()].map(({ tx }) => tx)
			)[0];

		const TOO_LATE =
			"This close was begun before the wallet was moved, and only this side's own proposal can end it";
		const closing = async (
			live: IExistingNodes,
			id: string,
			mover: 0 | 1,
			heard: number
		): Promise<void> => {
			const from = live.sent.length;
			live.nodes[0].node.closeChannel(Buffer.from(id, 'hex'), ELSEWHERE);
			await live.pump((): boolean => live.sent.length - from > heard);
			move(live, mover);
			await live.meet();
			await live.mine(8);
		};

		it('pays both ways again once the peer has spoken', async () => {
			const [live, id] = await opened();
			move(live, 0);
			expect(channel(live, 0, id).restoreRecencyUnproven).to.equal(true);
			expect(channel(live, 0, live.id)).to.not.have.property(
				'restoreRecencyUnproven'
			);
			await live.meet();
			expect(channel(live, 0, id)).to.not.have.property(
				'restoreRecencyUnproven'
			);
			await paid(live, 0, 2_000);
			await paid(live, 1, 300_000);
			live.restart(0);
			expect(live.wallets[0].store.signerAtStart).to.equal('kept');
			await live.meet();
			await paid(live, 0, 301_000);
			live.agree();
		});

		it('knows that it is old by the word of its peer, and is paid by its close', async () => {
			const [live, id] = await opened();
			let copies: string[] = [];
			live.change(0, ({ file }) => {
				copies = [elsewhere(), elsewhere()].map((to) => copyWallet(file, to));
			});
			await live.meet();
			await paid(live, 1, 300_000);
			const had = channel(live, 1, id).remoteBalanceMsat / SATS;
			for (const [n, file] of copies.entries()) {
				move(live, 0, file);
				await live.meet();
				const info = channel(live, 0, id);
				expect(info.localDataLoss, `copy ${n}`).to.equal(true);
				expect(info).to.not.have.property('restoreRecencyUnproven');
			}
			await live.mine(8);
			const exit = closeOf(live, id)!;
			// By the peer's commitment, which pays what was side 0's in the newest state.
			const own = exit.outs.findIndex(
				({ value }) => Number(had) - value >= 0 && Number(had) - value < 3_000
			);
			expect(own, String(exit.outs.map((o) => o.value))).to.be.at.least(0);
			live.chain.advance(144);
			await live.pump();
			expect(
				live.chain.output(exit.getId(), own),
				'what side 0 is paid is claimed'
			).to.equal(undefined);
			await paid(live, 0, 1_000);
		});

		it('takes what an older database lacks from its newer signer', async () => {
			for (const word of [undefined, true]) {
				const [live, id] = await opened(0);
				let older = '';
				live.change(0, ({ file }) => {
					older = copyWallet(file, elsewhere());
				});
				await live.meet();
				await paid(live, 0, 400_000);
				await paid(live, 1, 320_000);
				live.change(0, (wallet) => {
					// Written over in its place, it is still the file that the signer is bound to.
					if (word) fs.rmSync(wallet.file);
					fs.writeFileSync(wallet.file, fs.readFileSync(older));
					wallet.onlyCopy = word;
				});
				expect(live.wallets[0].store.signerAtStart).to.equal(
					word ? 'bound' : 'kept'
				);
				expect(channel(live, 0, id).localBalanceMsat).to.equal(520_000n * SATS);
				await live.meet();
				expect(channel(live, 0, id)).to.not.have.property('localDataLoss');
				await paid(live, 0, 500_000);
				await paid(live, 1, 310_000);
				live.agree();
			}
		});

		it('leaves no channel by itself before the peer has spoken', async () => {
			for (const moved of [false, true]) {
				const [live, id] = await opened(0);
				const held = live.pay(0, 350_000, true);
				await live.pump();
				const waits: unknown[] = [];
				if (moved) move(live, 0);
				else live.restart(0);
				const { node } = live.nodes[0];
				node
					.getChannelManager()
					.on('final:exit-waits', (_id, ...wait) => waits.push(wait));
				await node.startChainWatcher();
				const [{ cltvExpiry }] =
					live.wallets[0].store.loadFinalUpdateStatus(id)!.htlcs;
				// The peer is away: nothing of side 0 arrives.
				while (live.chain.height < cltvExpiry + 30) {
					live.chain.mine();
					for (let n = 0; n < 4; n++)
						await new Promise<void>((done) => setImmediate(done));
				}
				const exits = closesOf(
					live,
					id,
					live.backends[0].published.map((hex) => Transaction.fromHex(hex))
				);
				if (!moved) {
					expect(exits, 'the exit at the time limit').to.have.length(1);
					continue;
				}
				expect(exits).to.deep.equal([]);
				expect(waits).to.deep.equal([['peer', 'until the peer has spoken']]);
				expect(channel(live, 0, id).restoreRecencyUnproven).to.equal(true);
				await live.meet();
				expect(held.status()).to.equal(PaymentStatus.FAILED);
				expect(channel(live, 0, id).localBalanceMsat).to.equal(600_000n * SATS);
				await paid(live, 0, 350_000);
			}
		});

		it('is not made old by a claim without proof, and closes on the word of the person', async () => {
			const [live, id] = await opened();
			move(live, 0);
			for (const { node } of live.nodes) await node.startChainWatcher();
			const from = live.sent.length;
			live.reconnect();
			// The peer names a later revocation than there ever was, and shows a secret that is none of ours.
			const said = new Set<unknown>();
			await live.pump((): boolean => {
				for (const message of live.sent.slice(from)) {
					const { from: side, type, payload } = message;
					if (
						side !== 1 ||
						type !== MessageType.CHANNEL_REESTABLISH ||
						payload.subarray(0, 32).toString('hex') !== id ||
						said.has(message)
					)
						continue;
					said.add(message);
					payload.writeBigUInt64BE(payload.readBigUInt64BE(40) + 5n, 40);
					payload.fill(3, 48, 80);
				}
				return false;
			});
			expect(said.size).to.be.greaterThan(0);
			const info = channel(live, 0, id);
			expect(info.restoreRecencyUnproven).to.equal(true);
			expect(info).to.not.have.property('localDataLoss');
			expect(live.chain.mempool.size).to.equal(0);
			const close = (): { ok: boolean; error?: string } =>
				live.nodes[0].node.forceCloseChannel(Buffer.from(id, 'hex'), ELSEWHERE);
			const refusal = close();
			expect(refusal.ok).to.equal(false);
			expect(refusal.error).to.contain(
				'the channel closes once its peer has said'
			);
			expect(live.chain.mempool.size).to.equal(0);
			live.wallets[0].store.proveFinalChannel(id);
			expect(close().ok).to.equal(true);
			await live.pump();
			await live.mine(2);
			expect(closeOf(live, id), 'the exit').to.not.equal(undefined);
		});

		/**
		 * `option_simple_close` of the final channel, begun by side 0. The side
		 * that moves does so after `heard` messages of it. The nonce that its
		 * shutdown promised is from before the move, so it cannot answer the
		 * proposal of the other side: it says so, and its own proposal ends the
		 * close, which it has where its balance pays the fee of one.
		 */
		for (const mover of [0, 1] as const)
			for (const heard of [0, 1, 2, 4])
				it(`ends a close that was begun before side ${mover} moved, after message ${heard}`, async () => {
					const [live, id] = await opened();
					await closing(live, id, mover, heard);
					// Side 1 proposes first, and its own close is on the chain before it reads the other one.
					expect(live.nodes[mover].errors.splice(0)).to.deep.equal(
						mover === 0 && heard < 4 ? [TOO_LATE] : []
					);
					for (const i of [0, 1] as const)
						expect(channel(live, i, id).state).to.equal(ChannelState.CLOSED);
					expect(live.nodes.map(({ errors }) => errors)).to.deep.equal([
						[],
						[]
					]);
				});

		it('leaves a close open that only the side that moved could end, and has nothing in it', async () => {
			const [live, id] = await opened(0);
			await closing(live, id, 1, 1);
			expect(live.nodes[1].errors.splice(0)).to.deep.equal([TOO_LATE]);
			for (const i of [0, 1] as const)
				expect(channel(live, i, id).state).to.equal(
					ChannelState.NEGOTIATING_CLOSING
				);
			expect(closeOf(live, id)).to.equal(undefined);
			live.nodes[0].node.forceCloseChannel(Buffer.from(id, 'hex'), ELSEWHERE);
			await live.pump();
			await live.mine(2);
			expect(
				closeOf(live, id),
				'the exit of the side that has all'
			).to.not.equal(undefined);
		});

		/**
		 * The close of an asset channel has one transaction, which its acceptor
		 * signs last, under the nonce that its shutdown promised.
		 */
		for (const acceptor of [false, true])
			it(`${
				acceptor ? 'signs no' : 'goes on with an'
			} asset close that was begun before the ${
				acceptor ? 'acceptor' : 'opener'
			} moved`, async () => {
				const r = await run(s, 6);
				const { p, O, A } = r;
				p.link.hold((m) => m.name.startsWith('asset_close'));
				expect(startClose(r, O).ok).to.equal(true);
				await settleLong(p);
				const mover = acceptor ? A : O;
				expect(assetCloseOf(r, mover)!.localShutdown).to.be.a('string');
				// As a start at another place does.
				const store = p.stores[mover] as unknown as {
					openingAuthority: FinalOpeningAuthority;
					freeChannelKeyIndex(): number;
				};
				store.openingAuthority.bind(store.freeChannelKeyIndex());
				p.link.clearRules();
				p.link.release();
				await settleLong(p);
				if (!acceptor) {
					blocks(r, 6);
					await settleLong(p);
					closed(r);
					return;
				}
				expect(p.errors[A].join()).to.contain(
					'This close was begun before the wallet was moved: force close the channel'
				);
				expect(assetCloseOf(r, A)!.localReply).to.equal(undefined);
				expect(p.broadcasts).to.deep.equal([[], []]);
				expect(p.managers[A].forceClose(p.channelId, SCRIPTS[A]).ok).to.equal(
					true
				);
				expect(stateOf(r, A)).to.equal(ChannelState.FORCE_CLOSED);
			});
	});
});
