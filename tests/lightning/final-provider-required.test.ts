/**
 * A final wallet that holds an asset does not start without the extension
 * that runs it, and one that holds none starts as before (#2403): its open
 * and its closed channels, and the refusal itself. The stops inside a
 * conversion are in final-provider-required-conversion.test.ts.
 */
import { expect } from 'chai';
import { mnemonicToSeedSync } from 'bip39';
import { Transaction } from 'bitcoinjs-lib';
import { join } from 'path';
import { CONVERSION_LOCK_TEXTS } from '../../src/lightning/channel/asset-conversion-lock';
import type { IAuxiliaryDualFunding } from '../../src/lightning/channel/asset-opening-provider';
import { bip32RootFromSeed } from '../../src/lightning/keys/wallet-keys';
import { AuxiliaryProviderRequiredError } from '../../src/lightning/node/types';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import {
	CONVERSION_HOST_KEYS,
	completeRecoveryHost
} from './helpers/asset-conversion-node';
import { CloseHostStub } from './helpers/asset-close-host';
import {
	SCRIPTS,
	closed,
	run as closeRun,
	start as startClose,
	type IRun
} from './helpers/asset-close-run';
import { chainOf } from './helpers/asset-payments-chain';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	outpointOf,
	payBalances,
	sponsorWorld
} from './helpers/asset-payments-sponsor';
import {
	setupAssetSpliceProofs,
	type AssetSpliceDevice
} from './helpers/asset-splice-proof-release';
import { TestChain, type TestChainBackend } from './helpers/auxiliary-chain';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { referenceProvider } from './helpers/auxiliary-pair';
import { plainTypePair, scratch } from './helpers/channel-type-pairs';
import { cancelPair } from './helpers/conversion-cancel';
import { kindsOf } from './helpers/conversion-funding';
import { lockRun, lockSide } from './helpers/conversion-lock';
import { PAIR_HEIGHT } from './helpers/conversion-managers';
import { diffDumps, dumpDb } from './helpers/conversion-restore';
import { plantConversionEvent } from './helpers/conversion-signing';
import { settleLong } from './helpers/conversion-two-exits';
import { generateFinalGeneration } from './helpers/final-generation';
import { boundParticipant } from './helpers/final-opening-signing';
import {
	refusedStart,
	startAnswer,
	startNode,
	type Auxiliary,
	type StartAnswer
} from './helpers/final-start';

type AssetGeneration = 3 | 4 | 5 | 6;
type Openings = ReturnType<typeof setupAssetSpliceProofs>;

const NO_CLOSE_HOST = 'Asset close confirmation requires its wallet host';

/** An extension with this wallet host, or with none. */
const extension = (host?: IAuxiliaryDualFunding): Auxiliary => ({
	provider: referenceProvider(),
	resolveIncoming: (): undefined => undefined,
	...(host && { dualFunding: host })
});

/** What `run` rejected with; '' when it did not. */
const rejection = (run: Promise<unknown>): Promise<string> =>
	run.then(
		(): string => '',
		(error: unknown): string => (error as Error).message
	);

/** `by`, 6 blocks deep, reported to side i as its chain watcher does. */
const confirmed = (r: IRun, i: 0 | 1, by: Transaction): Promise<void> =>
	r.p.managers[i].endAssetAnchorGroups(
		r.p.id,
		Buffer.from(by.ins[0].hash).reverse().toString('hex') +
			':' +
			by.ins[0].index,
		async (): Promise<Buffer> => by.toBuffer()
	);

async function until(what: string, done: () => boolean): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (done()) return;
		await new Promise((next): void => {
			setTimeout(next, 5);
		});
	}
	throw new Error('never happened: ' + what);
}

describe('A final wallet that holds an asset needs its extension to start (#2403)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('final-provider-required-');
	afterEach((): void => s.release());

	function walletOf(generation: 1 | 2 | AssetGeneration): AssetSpliceDevice {
		const fresh = generateFinalGeneration(generation);
		const seed = mnemonicToSeedSync(fresh.mnemonic);
		const file = join(s.dir(), 'wallet');
		const store = SqliteStorage.createFinalWallet(file, fresh.binding);
		s.closing((): void => store.close());
		return {
			party: boundParticipant(bip32RootFromSeed(seed), 1, fresh.binding),
			seed,
			mnemonic: fresh.mnemonic,
			file,
			store
		};
	}

	/** An agreed asset opening of a wallet of `generation`, which `fundOpening` signs. */
	function opening(
		generation: AssetGeneration,
		wallet = walletOf(generation),
		keyIndex = 1
	): Openings {
		const w = setupAssetSpliceProofs(
			s.dir(),
			undefined,
			// The fixture's own second wallet; generation 3 takes 4's channel type.
			generation === 3 ? 4 : generation,
			{
				device: {
					...wallet,
					party: boundParticipant(
						wallet.party.root,
						keyIndex,
						wallet.party.binding
					)
				},
				keyIndex
			}
		);
		s.closing((): void => w.devices[1].store.close());
		return w;
	}

	describe('open channels', (): void => {
		for (const g of [1, 2, 3, 4, 5, 6] as const)
			it(`generation ${g}: starts with no channel, and with a plain one`, (): void => {
				const empty = walletOf(g);
				expect(startAnswer(empty.store, empty.party.root)).to.equal('starts');
				const p = plainTypePair(s, 0, g);
				for (const [i, store] of p.stores.entries())
					expect(startAnswer(store, p.sides[i].root)).to.equal('starts');
			});

		for (const g of [3, 4, 5, 6] as const)
			it(`generation ${g}: an asset opening counts once its funding is complete here, not before`, (): void => {
				const w = opening(g);
				const answers: StartAnswer[][] = [[], []];
				const ask = (i: number): void => {
					const { store, party } = w.devices[i];
					answers[i].push(startAnswer(store, party.root));
				};
				for (const [i, { store }] of w.devices.entries()) {
					ask(i);
					const sign = store.storeAssetOpeningWitnesses.bind(store);
					store.storeAssetOpeningWitnesses = (
						...args
					): ReturnType<typeof sign> => {
						ask(i);
						const wire = sign(...args);
						ask(i);
						return wire;
					};
				}
				w.fundOpening();
				for (const i of [0, 1]) ask(i);
				expect(answers).to.deep.equal([
					// It signs first: the other may still give the opening up.
					['starts', 'starts', 'starts', 'refused'],
					// Its own signature completes the funding.
					['starts', 'starts', 'refused', 'refused']
				]);
				for (const { store, party } of w.devices)
					expect(
						startAnswer(store, party.root, extension(completeRecoveryHost()))
					).to.equal('starts');
			});
	});

	describe('closed channels', (): void => {
		for (const generation of [5, 6] as const)
			it(`generation ${generation}: a force close refuses the start until each side recovered its own`, async (): Promise<void> => {
				await withPaymentsSwitch(async (): Promise<void> => {
					const c = await sponsorWorld(s, { generation });
					try {
						payBalances(c);
						const { S, R } = c;
						const answers = (): StartAnswer[] =>
							[S, R].map(
								(i): StartAnswer => startAnswer(c.store(i), c.w.p.roots[i])
							);
						const parent = c.exit(S);
						const payout = (i: 0 | 1): { index: number; delay: number } => {
							const [own] = c
								.claimsOf(i, parent, 10)
								.filter((x): boolean => !!x.assetBalanceOutput);
							return { index: own.outputIndex, delay: own.relativeDelay };
						};
						const [mine, theirs] = [payout(S), payout(R)];
						expect(answers(), 'closing').to.deep.equal(['refused', 'refused']);
						const h = await c.mine(parent);
						const first = await c.mineSpend(
							R,
							outpointOf(parent, theirs.index)
						);
						await c.advanceTo(first + 5);
						expect(answers(), 'a block short').to.deep.equal([
							'refused',
							'refused'
						]);
						await c.advanceTo(first + 6);
						expect(answers(), "the peer's is home").to.deep.equal([
							'refused',
							'starts'
						]);
						await c.advanceTo(h + mine.delay - 1);
						const last = await c.mineSpend(S, outpointOf(parent, mine.index));
						await c.advanceTo(last + 5);
						expect(answers()).to.deep.equal(['refused', 'starts']);
						await c.advanceTo(last + 6);
						expect(answers(), 'both home').to.deep.equal(['starts', 'starts']);
					} finally {
						c.close();
					}
				});
			});

		for (const kind of [5, 6, 'era'] as const)
			it(`${kind}: a cooperative close refuses the start until this side's host took it`, async (): Promise<void> => {
				await withPaymentsSwitch(async (): Promise<void> => {
					const r = await closeRun(s, kind);
					const { p, O, A } = r;
					const answers = (): StartAnswer[] =>
						[O, A].map(
							(i): StartAnswer => startAnswer(p.stores[i], p.roots[i])
						);
					expect(answers(), 'open').to.deep.equal(['refused', 'refused']);
					expect(startClose(r, A).ok).to.equal(true);
					await settleLong(p);
					const tx = closed(r);
					expect(answers(), 'signed').to.deep.equal(['refused', 'refused']);
					// A commitment took the funding instead.
					const other = Transaction.fromBuffer(tx.toBuffer());
					other.outs[0].value -= 1;
					await confirmed(r, O, other);
					expect(answers(), 'another spend').to.deep.equal([
						'refused',
						'refused'
					]);
					r.hosts[O].fault = 'confirmClose';
					expect(await rejection(confirmed(r, O, tx))).to.equal(
						'host fault in confirmClose'
					);
					expect(answers(), 'the host failed').to.deep.equal([
						'refused',
						'refused'
					]);
					await confirmed(r, O, tx);
					expect(answers(), 'one host took it').to.deep.equal([
						'starts',
						'refused'
					]);
					// A host that lost its records is asked again.
					await confirmed(r, O, tx);
					expect(r.hosts[O].confirmed).to.have.length(2);
					await confirmed(r, A, tx);
					expect(answers(), 'both took it').to.deep.equal(['starts', 'starts']);
				});
			});

		for (const heard of [true, false])
			it(`a commitment that confirmed over an agreed close: once its own part is home, a wallet starts without its extension, quietly, and with it ${
				heard
					? 'does not name the close again'
					: 'names the close once to a host that had not heard'
			}`, async (): Promise<void> => {
				await withPaymentsSwitch(async (): Promise<void> => {
					const c = await sponsorWorld(s, { generation: 5 });
					try {
						const { S, R } = c;
						const { p } = c.w;
						const hosts = [new CloseHostStub(0), new CloseHostStub(1)];
						for (const i of [0, 1] as const) {
							Object.assign(p.dualFunding[i], hosts[i]);
							p.inits[i].setBit(467);
							await c.restart(i);
						}
						payBalances(c);
						await c.w.settle();
						p.link.drop({ from: S, name: 'asset_close:final' }, true);
						expect(c.node(S).closeChannel(p.channelId, SCRIPTS[S]).ok).to.equal(
							true
						);
						await c.w.settle();
						expect(hosts[R].retained).to.have.length(1);
						// As under a release that tells nobody.
						if (!heard)
							delete (p.dualFunding[R] as unknown as { abandonClose?: unknown })
								.abandonClose;
						const parent = c.exit(S);
						const [own] = c
							.claimsOf(R, parent, 10)
							.filter((x): boolean => !!x.assetBalanceOutput);
						await c.mine(parent);
						const home = await c.mineSpend(
							R,
							outpointOf(parent, own.outputIndex)
						);
						await c.advanceTo(home + 6);
						await c.w.settle();
						expect(hosts[R].abandoned).to.have.length(heard ? 1 : 0);

						// Its next start, with no extension to tell.
						const chain = chainOf(c.node(R));
						const start = async (auxiliary?: Auxiliary): Promise<unknown[]> => {
							const node = await startNode(
								c.store(R),
								p.roots[R],
								auxiliary,
								chain
							);
							await settleLong(p);
							chain.advance(1);
							await settleLong(p);
							node.close();
							return node.errors;
						};
						expect(await start()).to.deep.equal([]);
						expect(hosts[R].abandoned).to.have.length(heard ? 1 : 0);
						// Then two with it, by a host object that only they have.
						const host = Object.assign(
							Object.create(p.dualFunding[R]) as IAuxiliaryDualFunding,
							hosts[R]
						);
						for (let n = 0; n < 2; n++) {
							expect(await start(extension(host))).to.deep.equal([]);
							expect(hosts[R].abandoned).to.have.length(1);
						}
						expect(hosts[R].abandoned[0].reason).to.contain(parent.getId());
					} finally {
						c.close();
					}
				});
			});

		it('a wallet that closed under an earlier release starts once with its extension, and without it from then on, quietly', async (): Promise<void> => {
			await withPaymentsSwitch(async (): Promise<void> => {
				const r = await closeRun(s, 6);
				const { p, O } = r;
				expect(startClose(r, O).ok).to.equal(true);
				await settleLong(p);
				const tx = closed(r);
				// Earlier releases asked the host and kept no record of its answer.
				const chain = new TestChain();
				chain.height = PAIR_HEIGHT - 10;
				chain.seed(
					Transaction.fromBuffer(p.stores[O].loadFinalFundingTransaction(p.id)!)
				);
				chain.height = PAIR_HEIGHT;
				chain.mine(tx);
				chain.advance(6);
				const start = (auxiliary?: Auxiliary): ReturnType<typeof startNode> =>
					startNode(p.stores[O], p.roots[O], auxiliary, chain);
				const host = r.hosts[O].confirmed;

				expect(await rejection(start())).to.contain('asset channel(s)');
				const first = await start(extension(p.dualFunding[O]));
				await until(
					'the host took the close',
					(): boolean => host.length === 1
				);
				await settleLong(p);
				first.close();

				const alone = await start();
				chain.advance(1);
				await settleLong(p);
				chain.advance(1);
				await settleLong(p);
				alone.close();
				expect(alone.errors).to.deep.equal([]);

				const again = await start(extension(p.dualFunding[O]));
				await until(
					'the host is asked again',
					(): boolean => host.length === 2
				);
				again.close();
			});
		});
	});

	describe('the refusal', (): void => {
		it('comes before a row is written, the extension is given the node or the chain is asked; the same store starts with the extension', async (): Promise<void> => {
			// Stopped before its release: a start that goes on drops the attempt.
			const x = await cancelPair(s, 'asset', {}, { shape: 'unreleased' });
			const store = x.p.stores[x.K];
			const chain = new TestChain();
			const backends: TestChainBackend[] = [];
			const attach = chain.attach.bind(chain);
			chain.attach = (backend): void => {
				backends.push(backend);
				attach(backend);
			};
			let given = 0;
			const begin = (auxiliary?: Auxiliary): ReturnType<typeof startNode> =>
				startNode(store, x.p.roots[x.K], auxiliary, chain, {
					beforeRestore: (): void => {
						given++;
					}
				});
			const before = dumpDb(store);
			let refusal: unknown;
			await begin().catch((error): void => {
				refusal = error;
			});
			expect(refusal).to.be.instanceOf(AuxiliaryProviderRequiredError);
			expect(diffDumps(before, dumpDb(store))).to.deep.equal({
				content: [],
				rowids: []
			});
			expect(given).to.equal(0);
			expect(backends).to.have.length(1);
			const { headers, scripts } = backends[0] as unknown as {
				headers: unknown[];
				scripts: Map<string, unknown>;
			};
			expect([headers.length, scripts.size]).to.deep.equal([0, 0]);
			expect(backends[0].published).to.deep.equal([]);

			const node = await begin(extension(x.p.dualFunding[x.K]));
			expect(given).to.equal(1);
			expect(kindsOf(x.p, x.K)).to.include('conversion-dropped');
			node.close();
		});

		it('names the channels, in the words of an ordinary wallet', (): void => {
			const one = opening(6);
			one.fundOpening();
			const two = opening(6, one.devices[0], 2);
			// Agreed, not signed: it is not one of them yet.
			const { store, party } = one.devices[0];
			expect(refusedStart(store, party.root).channelIds).to.deep.equal([
				one.id
			]);
			two.fundOpening();
			const ids = [one.id, two.id].sort();
			const refusal = refusedStart(store, party.root);
			expect(refusal.code).to.equal('AUXILIARY_PROVIDER_REQUIRED');
			expect(refusal.channelIds).to.deep.equal(ids);
			expect(refusal.unreadable.size).to.equal(0);
			expect(refusal.message).to.equal(
				new AuxiliaryProviderRequiredError(ids).message
			);
			expect(refusal.message).to.equal(
				`Storage holds 2 asset channel(s) (${ids.join(', ')}) and no ` +
					'auxiliaryChannels provider is configured; refusing to start ' +
					'without it'
			);
		});

		it('names a channel whose records do not read, with the reason, and does not count it as one that holds an asset', (): void => {
			const w = opening(6);
			const { store, party } = w.devices[0];
			const p = plainTypePair(s, 0, 6);
			// The rows of a release this one does not know authenticate and do not parse.
			plantConversionEvent(p.stores[0], p.id, { kind: 'conversion-later' });
			const alone = refusedStart(p.stores[0], p.sides[0].root);
			expect(alone.channelIds).to.deep.equal([]);
			expect([...alone.unreadable]).to.deep.equal([
				[p.id, 'Invalid conversion exits']
			]);
			expect(alone.message).to.equal(
				'Storage holds 1 channel(s) whose records do not read, so whether ' +
					`they hold an asset is not known: ${p.id} (Invalid conversion ` +
					'exits); refusing to start without an auxiliaryChannels provider'
			);
			// Beside an asset channel, neither hides the other.
			w.fundOpening();
			const two = opening(6, w.devices[0], 2);
			two.fundOpening();
			plantConversionEvent(store, two.id, { kind: 'conversion-later' });
			const both = refusedStart(store, party.root);
			expect(both.channelIds).to.deep.equal([w.id]);
			expect([...both.unreadable.keys()]).to.deep.equal([two.id]);
			expect(both.message).to.contain(w.id).and.to.contain(two.id);
			// With its extension the wallet starts as before.
			expect(
				startAnswer(store, party.root, extension(completeRecoveryHost()))
			).to.equal('starts');
		});
	});

	describe('an extension that is there but cannot run them', (): void => {
		const answers = (
			generation: AssetGeneration,
			without: readonly string[]
		): StartAnswer => {
			const w = opening(generation);
			w.fundOpening();
			const { store, party } = w.devices[0];
			return startAnswer(
				store,
				party.root,
				extension(completeRecoveryHost([], without))
			);
		};

		it('is refused as none is when it has no wallet host, and says so', (): void => {
			const w = opening(6);
			w.fundOpening();
			const { store, party } = w.devices[0];
			const refusal = refusedStart(store, party.root, extension());
			expect(refusal.channelIds).to.deep.equal([w.id]);
			expect(refusal.message).to.equal(
				`Storage holds 1 asset channel(s) (${w.id}) and the configured ` +
					'auxiliaryChannels provider cannot run them; refusing to start ' +
					'without one that can'
			);
		});

		for (const [generation, member, answer] of [
			[6, 'recoverHtlc', 'refused'],
			[5, 'recoverHtlc', 'refused'],
			[5, 'signAssetUpdateViews', 'refused'],
			[4, 'recoverHtlc', 'starts'],
			[4, 'proposeSplice', 'refused'],
			[3, 'proposeSplice', 'starts'],
			[3, 'recoverOutput', 'refused']
		] as const)
			it(`generation ${generation}: a wallet host without ${member}: ${answer}`, (): void => {
				expect(answers(generation, [member])).to.equal(answer);
			});

		it('starts with a wallet host that lacks only the conversion or the close part, which say so themselves', async (): Promise<void> => {
			expect(answers(6, CONVERSION_HOST_KEYS)).to.equal('starts');
			const lock = await lockRun(s, 'asset');
			lock.p.crash(lock.K, { conversion: false });
			await lock.p.reconnect();
			await settleLong(lock.p);
			await lockSide(lock, lock.K);
			expect(lock.p.errors[lock.K]).to.include(
				'Asset conversion host verify failed: ' + CONVERSION_LOCK_TEXTS.noHost
			);
			await withPaymentsSwitch(async (): Promise<void> => {
				const r = await closeRun(s, 6);
				const { p, O } = r;
				expect(startClose(r, O).ok).to.equal(true);
				await settleLong(p);
				const tx = closed(r);
				const host = extension(completeRecoveryHost());
				expect(startAnswer(p.stores[O], p.roots[O], host)).to.equal('starts');
				(p.dualFunding[O] as { confirmClose?: unknown }).confirmClose =
					undefined;
				expect(await rejection(confirmed(r, O, tx))).to.equal(NO_CLOSE_HOST);
			});
		});
	});
});
