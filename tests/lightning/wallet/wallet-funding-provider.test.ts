import { expect } from 'chai';
import { rejects } from 'assert';
import { opening } from '../helpers/final-opening';
import type { ISpliceSignatureRequest } from '../../../src/lightning/channel/final-splice-session';
import crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import {
	WalletFundingProvider,
	IWalletLike,
	type ISpliceUtxo
} from '../../../src/lightning/wallet/wallet-funding-provider';

bitcoin.initEccLib(ecc);

// ─────────────── Helpers ───────────────

/**
 * Build a fake funding transaction that pays to a given P2WSH address.
 * Returns the raw hex and the expected txid + output index.
 */
function buildFakeFundingTx(
	address: string,
	amountSats: number,
	network: bitcoin.Network
): { txHex: string; txid: Buffer; outputIndex: number } {
	const tx = new bitcoin.Transaction();
	// Dummy input
	tx.addInput(Buffer.alloc(32, 0xaa), 0);

	// Output 0: change output (P2WPKH-style with random hash)
	const changeScript = bitcoin.script.compile([
		bitcoin.opcodes.OP_0,
		crypto.randomBytes(20)
	]);
	tx.addOutput(changeScript, 50_000);

	// Output 1: the funding output
	const fundingScript = bitcoin.address.toOutputScript(address, network);
	tx.addOutput(fundingScript, amountSats);

	const txHex = tx.toHex();
	const txid = Buffer.from(tx.getHash());

	return { txHex, txid, outputIndex: 1 };
}

function mockOk(value: string): {
	isErr(): boolean;
	isOk(): boolean;
	value: string;
} {
	return { isErr: () => false, isOk: () => true, value };
}

function mockErr(message: string): {
	isErr(): boolean;
	isOk(): boolean;
	error: { message: string };
} {
	return { isErr: () => true, isOk: () => false, error: { message } };
}

function createMockWallet(
	sendResult: { txHex: string } | { error: string }
): IWalletLike {
	return {
		send: async () => {
			if ('error' in sendResult) {
				return mockErr(sendResult.error);
			}
			return mockOk(sendResult.txHex);
		},
		electrum: {
			broadcastTransaction: async () => {
				return mockOk('mock-txid-hex');
			}
		}
	};
}

// ─────────────── Tests ───────────────

describe('WalletFundingProvider', () => {
	const network = bitcoin.networks.regtest;

	// Create a real P2WSH address for testing
	const pk1 = Buffer.alloc(33, 0x02);
	pk1[32] = 0x01;
	const pk2 = Buffer.alloc(33, 0x03);
	pk2[32] = 0x01;
	const witnessScript = bitcoin.script.compile([
		bitcoin.opcodes.OP_2,
		pk1,
		pk2,
		bitcoin.opcodes.OP_2,
		bitcoin.opcodes.OP_CHECKMULTISIG
	]);
	const p2wsh = bitcoin.payments.p2wsh({
		redeem: { output: witnessScript },
		network
	});
	const fundingAddress = p2wsh.address!;

	describe('buildFundingTransaction', () => {
		it('should parse tx hex and find the funding output', async () => {
			const {
				txHex,
				txid: expectedTxid,
				outputIndex: expectedIdx
			} = buildFakeFundingTx(fundingAddress, 100_000, network);

			const wallet = createMockWallet({ txHex });
			const provider = new WalletFundingProvider(wallet);

			const result = await provider.buildFundingTransaction(
				fundingAddress,
				100_000n
			);

			expect(result.txHex).to.equal(txHex);
			expect(result.txid.equals(expectedTxid)).to.be.true;
			expect(result.outputIndex).to.equal(expectedIdx);
		});

		it('should pass satsPerByte to wallet.send when provided', async () => {
			const { txHex } = buildFakeFundingTx(fundingAddress, 50_000, network);

			let capturedSatsPerByte: number | undefined;
			const wallet: IWalletLike = {
				send: async (params) => {
					capturedSatsPerByte = params.satsPerByte;
					return mockOk(txHex);
				},
				electrum: {
					broadcastTransaction: async () => mockOk('')
				}
			};

			const provider = new WalletFundingProvider(wallet);
			await provider.buildFundingTransaction(fundingAddress, 50_000n, 5);

			expect(capturedSatsPerByte).to.equal(5);
		});

		it('should send with broadcast=false and shuffleOutputs=true', async () => {
			const { txHex } = buildFakeFundingTx(fundingAddress, 50_000, network);

			let capturedBroadcast: boolean | undefined;
			let capturedShuffle: boolean | undefined;
			const wallet: IWalletLike = {
				send: async (params) => {
					capturedBroadcast = params.broadcast;
					capturedShuffle = params.shuffleOutputs;
					return mockOk(txHex);
				},
				electrum: {
					broadcastTransaction: async () => mockOk('')
				}
			};

			const provider = new WalletFundingProvider(wallet);
			await provider.buildFundingTransaction(fundingAddress, 50_000n);

			expect(capturedBroadcast).to.equal(false);
			expect(capturedShuffle).to.equal(true);
		});

		it('should throw when wallet send fails', async () => {
			const wallet = createMockWallet({ error: 'Insufficient funds' });
			const provider = new WalletFundingProvider(wallet);

			try {
				await provider.buildFundingTransaction(fundingAddress, 100_000n);
				expect.fail('Should have thrown');
			} catch (err) {
				expect((err as Error).message).to.include('Insufficient funds');
			}
		});

		it('should throw when funding output not found in tx', async () => {
			// Build a tx that doesn't contain the funding address
			const tx = new bitcoin.Transaction();
			tx.addInput(Buffer.alloc(32, 0xaa), 0);
			tx.addOutput(Buffer.alloc(22, 0x00), 50_000); // dummy output
			const txHex = tx.toHex();

			const wallet = createMockWallet({ txHex });
			const provider = new WalletFundingProvider(wallet);

			try {
				await provider.buildFundingTransaction(fundingAddress, 100_000n);
				expect.fail('Should have thrown');
			} catch (err) {
				expect((err as Error).message).to.include('Funding output not found');
			}
		});

		it('should return txid in internal byte order', async () => {
			const { txHex } = buildFakeFundingTx(fundingAddress, 100_000, network);
			const wallet = createMockWallet({ txHex });
			const provider = new WalletFundingProvider(wallet);

			const result = await provider.buildFundingTransaction(
				fundingAddress,
				100_000n
			);

			// Verify txid matches bitcoin.Transaction.getHash() (internal byte order)
			const tx = bitcoin.Transaction.fromHex(txHex);
			expect(result.txid.equals(Buffer.from(tx.getHash()))).to.be.true;
		});

		it('sweeps via sendMax (not send) when max is set', async () => {
			const { txHex } = buildFakeFundingTx(fundingAddress, 100_000, network);
			let sendCalled = false;
			let sendMaxCalled = false;
			let capturedRate: number | undefined;
			let capturedBroadcast: boolean | undefined;
			const wallet: IWalletLike = {
				send: async () => {
					sendCalled = true;
					return mockOk(txHex);
				},
				sendMax: async (p) => {
					sendMaxCalled = true;
					capturedRate = p.satsPerByte;
					capturedBroadcast = p.broadcast;
					return mockOk(txHex);
				},
				electrum: { broadcastTransaction: async () => mockOk('') }
			};
			const provider = new WalletFundingProvider(wallet);

			const res = await provider.buildFundingTransaction(
				fundingAddress,
				100_000n,
				7,
				true
			);
			expect(sendMaxCalled, 'used sendMax').to.be.true;
			expect(sendCalled, 'did not use fixed send').to.be.false;
			expect(capturedRate).to.equal(7);
			expect(capturedBroadcast).to.equal(false);
			expect(res.outputIndex).to.equal(1);
		});

		it('still uses fixed send when max is not set', async () => {
			const { txHex } = buildFakeFundingTx(fundingAddress, 100_000, network);
			let sendCalled = false;
			let sendMaxCalled = false;
			const wallet: IWalletLike = {
				send: async () => {
					sendCalled = true;
					return mockOk(txHex);
				},
				sendMax: async () => {
					sendMaxCalled = true;
					return mockOk(txHex);
				},
				electrum: { broadcastTransaction: async () => mockOk('') }
			};
			const provider = new WalletFundingProvider(wallet);

			await provider.buildFundingTransaction(fundingAddress, 100_000n);
			expect(sendCalled).to.be.true;
			expect(sendMaxCalled).to.be.false;
		});

		it('throws when the swept output does not match the committed amount', async () => {
			// The sweep produced 90k but the caller committed 100k as funding_satoshis
			// (balance changed between quote and funding): signing the commitment
			// against a mismatched output would break the channel, so it must fail.
			const { txHex } = buildFakeFundingTx(fundingAddress, 90_000, network);
			const wallet: IWalletLike = {
				send: async () => mockOk(txHex),
				sendMax: async () => mockOk(txHex),
				electrum: { broadcastTransaction: async () => mockOk('') }
			};
			const provider = new WalletFundingProvider(wallet);

			try {
				await provider.buildFundingTransaction(
					fundingAddress,
					100_000n,
					undefined,
					true
				);
				expect.fail('Should have thrown');
			} catch (err) {
				expect((err as Error).message).to.include(
					'does not match committed funding amount'
				);
			}
		});

		it('throws when a fixed-amount send comes back short of the committed amount', async () => {
			// Near the balance ceiling the wallet quietly REDUCES a fixed send
			// instead of failing when amount + fee exceeds the balance (observed
			// live: 499170 requested, 499004 funded, no change output). The
			// commitment is signed against the committed funding_satoshis, so a
			// short funding output produces a channel the peer's on-chain check
			// rejects; the provider must refuse rather than fund it.
			const { txHex } = buildFakeFundingTx(fundingAddress, 499_004, network);
			const wallet: IWalletLike = {
				send: async () => mockOk(txHex),
				electrum: { broadcastTransaction: async () => mockOk('') }
			};
			const provider = new WalletFundingProvider(wallet);

			try {
				await provider.buildFundingTransaction(
					fundingAddress,
					499_170n,
					2,
					false
				);
				expect.fail('Should have thrown');
			} catch (err) {
				expect((err as Error).message).to.include(
					'does not match committed funding amount'
				);
				expect((err as Error).message).to.include('altered the send amount');
			}
		});

		it('throws when max funding is requested but the wallet cannot sweep', async () => {
			const wallet = createMockWallet({ txHex: '' }); // legacy mock, no sendMax
			const provider = new WalletFundingProvider(wallet);

			try {
				await provider.buildFundingTransaction(
					fundingAddress,
					100_000n,
					undefined,
					true
				);
				expect.fail('Should have thrown');
			} catch (err) {
				expect((err as Error).message).to.include(
					'does not support max funding'
				);
			}
		});
	});

	describe('broadcastTransaction', () => {
		it('should broadcast via electrum and return txid', async () => {
			const wallet = createMockWallet({ txHex: '' });
			const provider = new WalletFundingProvider(wallet);

			const txid = await provider.broadcastTransaction('deadbeef');
			expect(txid).to.equal('mock-txid-hex');
		});

		it('should pass rawTx to electrum.broadcastTransaction', async () => {
			let capturedRawTx = '';
			const wallet: IWalletLike = {
				send: async () => mockOk(''),
				electrum: {
					broadcastTransaction: async (params) => {
						capturedRawTx = params.rawTx;
						return mockOk('txid123');
					}
				}
			};

			const provider = new WalletFundingProvider(wallet);
			await provider.broadcastTransaction('aabbccdd');

			expect(capturedRawTx).to.equal('aabbccdd');
		});

		it('should throw when broadcast fails', async () => {
			const wallet: IWalletLike = {
				send: async () => mockOk(''),
				electrum: {
					broadcastTransaction: async () => mockErr('Network error')
				}
			};

			const provider = new WalletFundingProvider(wallet);

			try {
				await provider.broadcastTransaction('deadbeef');
				expect.fail('Should have thrown');
			} catch (err) {
				expect((err as Error).message).to.include('Network error');
			}
		});
	});

	describe('selectSpliceInputs', () => {
		const { ECPairFactory } = require('ecpair');
		const ECPair = ECPairFactory(ecc);

		// The address and WIF parameters each wallet network really uses.
		const paramsByNetwork = {
			bitcoin: bitcoin.networks.bitcoin,
			testnet: bitcoin.networks.testnet,
			regtest: bitcoin.networks.regtest,
			signet: bitcoin.networks.testnet
		};

		interface IMockUtxoSetup {
			utxos: Array<{ valueSats: number; height?: number; nonP2wpkh?: boolean }>;
			walletNetwork?: keyof typeof paramsByNetwork;
		}

		function createSpliceMockWallet(setup: IMockUtxoSetup): {
			wallet: IWalletLike;
			changeAddress: string;
			txByHash: Map<string, { txid: string; hex: string }>;
		} {
			const walletNetwork = setup.walletNetwork ?? 'regtest';
			const params = paramsByNetwork[walletNetwork];
			const wifByPath = new Map<string, string>();
			const txByHash = new Map<string, { txid: string; hex: string }>();
			const utxos: any[] = [];

			setup.utxos.forEach((u, i) => {
				const priv = crypto
					.createHash('sha256')
					.update(`splice-utxo-${i}`)
					.digest();
				const keyPair = ECPair.fromPrivateKey(priv, { network: params });
				const pubkey = Buffer.from(keyPair.publicKey);
				const path = `m/84'/0'/0'/0/${i}`;
				wifByPath.set(path, keyPair.toWIF());

				const script = u.nonP2wpkh
					? bitcoin.payments.p2wsh({
							redeem: {
								output: bitcoin.script.compile([bitcoin.opcodes.OP_1])
							},
							network: params
					  }).output!
					: bitcoin.payments.p2wpkh({ pubkey, network: params }).output!;
				const address = bitcoin.address.fromOutputScript(script, params);

				const prevTx = new bitcoin.Transaction();
				prevTx.version = 2;
				prevTx.addInput(crypto.randomBytes(32), 0);
				prevTx.addOutput(script, u.valueSats);
				const txidDisplay = Buffer.from(prevTx.getHash())
					.reverse()
					.toString('hex');
				txByHash.set(txidDisplay, { txid: txidDisplay, hex: prevTx.toHex() });

				utxos.push({
					address,
					path,
					tx_hash: txidDisplay,
					tx_pos: 0,
					value: u.valueSats,
					height: u.height ?? 100,
					publicKey: pubkey.toString('hex')
				});
			});

			const changePriv = crypto
				.createHash('sha256')
				.update('splice-change')
				.digest();
			const changeKey = ECPair.fromPrivateKey(changePriv, { network: params });
			const changeAddress = bitcoin.payments.p2wpkh({
				pubkey: Buffer.from(changeKey.publicKey),
				network: params
			}).address!;

			const wallet: IWalletLike = {
				send: async () => mockOk(''),
				electrum: {
					broadcastTransaction: async () => mockOk(''),
					getTransactions: async ({ txHashes }) =>
						({
							isErr: () => false,
							isOk: () => true,
							value: {
								data: txHashes.map((h) => ({
									data: { tx_hash: h.tx_hash },
									result: txByHash.get(h.tx_hash) ?? {}
								}))
							}
						}) as any
				},
				listUtxos: () => utxos,
				getPrivateKey: (path: string) => wifByPath.get(path)!,
				getChangeAddress: async () =>
					({
						isErr: () => false,
						isOk: () => true,
						value: { address: changeAddress }
					}) as any,
				network: walletNetwork
			};

			return { wallet, changeAddress, txByHash };
		}

		function finalWalletInputFixture(): {
			provider: WalletFundingProvider;
			wallet: IWalletLike;
			candidate: ReturnType<typeof opening>;
			tx: bitcoin.Transaction;
			coin: ISpliceUtxo;
			other: ISpliceUtxo;
			descriptors: Map<
				string,
				Pick<ISpliceUtxo, 'address' | 'path' | 'publicKey'>
			>;
			changeScript: Buffer;
			freeze: { freezeTag: string };
			peer: bitcoin.Transaction;
			scriptHash: (s: Buffer) => string;
			prevouts: { scripts: Buffer[]; values: bigint[] };
		} {
			const { wallet, changeAddress, txByHash } = createSpliceMockWallet({
				utxos: [{ valueSats: 90_770 }, { valueSats: 240000 }]
			});
			const [coin, other] = wallet.listUtxos!();
			const candidate = opening();
			const local = bitcoin.Transaction.fromHex(
				txByHash.get(coin.tx_hash)!.hex
			);
			const peer = bitcoin.Transaction.fromHex(candidate.inputs[1].prevTxHex);
			const tx = bitcoin.Transaction.fromHex(candidate.fundingTxHex);
			tx.ins[0].hash = local.getHash();
			candidate.inputs[0].prevTxHex = local.toHex();
			const changeScript = bitcoin.address.toOutputScript(
				changeAddress,
				network
			);
			tx.addOutput(changeScript, 600);
			candidate.outputSerialIds.push('4');
			candidate.fundingTxHex = tx.toHex();
			const changePriv = crypto
				.createHash('sha256')
				.update('splice-change')
				.digest();
			const change = ECPair.fromPrivateKey(changePriv, { network });
			const changeDescriptor = {
				address: changeAddress,
				path: "m/84'/0'/0'/1/0",
				publicKey: Buffer.from(change.publicKey).toString('hex')
			};
			const scriptHash = (sig: Buffer): string =>
				bitcoin.crypto.sha256(sig).reverse().toString('hex');
			const descriptors = new Map<
				string,
				Pick<ISpliceUtxo, 'address' | 'path' | 'publicKey'>
			>([
				[scriptHash(local.outs[0].script), coin],
				[scriptHash(changeScript), changeDescriptor]
			]);
			wallet.getAddressFromScriptHash = (
				hash
			): ReturnType<NonNullable<IWalletLike['getAddressFromScriptHash']>> =>
				descriptors.get(hash);
			const originalKey = wallet.getPrivateKey!;
			wallet.getPrivateKey = (coinPath): string =>
				coinPath === changeDescriptor.path
					? change.toWIF()
					: originalKey(coinPath);
			const freeze = {
				tx_hash: coin.tx_hash,
				tx_pos: coin.tx_pos,
				freezeTag: 'funding-pledge',
				frozenAt: Date.now()
			};
			wallet.listFrozenUtxos = (): (typeof freeze)[] => [freeze];
			wallet.isUtxoFrozen = (hash, index): boolean =>
				hash === coin.tx_hash && index === coin.tx_pos;
			wallet.getChangeAddress = async (): Promise<never> => {
				throw new Error('unexpected change selection');
			};
			wallet.send = async (): Promise<never> => {
				throw new Error('unexpected reselection');
			};
			const provider = new WalletFundingProvider(wallet);
			return {
				provider,
				wallet,
				candidate,
				tx,
				coin,
				other,
				descriptors,
				changeScript,
				freeze,
				peer,
				scriptHash,
				prevouts: {
					scripts: [local.outs[0].script, peer.outs[0].script],
					values: [BigInt(local.outs[0].value), BigInt(peer.outs[0].value)]
				}
			};
		}

		it('resolves only the exact retained final opening inputs and binds all prevouts and change before signing', async () => {
			const { provider, wallet, candidate, tx, coin, other, prevouts } =
				finalWalletInputFixture();
			const sign = await provider.resolveFinalOpeningInputs(candidate);
			const [witness] = sign(tx, [0], prevouts);
			const decoded = bitcoin.script.signature.decode(witness[0]);
			const pubkey = Buffer.from(coin.publicKey, 'hex');
			expect(witness[1]).to.deep.equal(pubkey);
			expect(
				ecc.verify(
					tx.hashForWitnessV0(
						0,
						bitcoin.payments.p2pkh({ pubkey }).output!,
						Number(prevouts.values[0]),
						decoded.hashType
					),
					pubkey,
					decoded.signature
				)
			).to.equal(true);
			expect(() => sign(tx, [1], prevouts)).to.throw();
			expect(() =>
				sign(tx, [0], {
					...prevouts,
					values: [prevouts.values[0], prevouts.values[1] + 1n]
				})
			).to.throw();
			const changed = tx.clone();
			changed.outs[1].value++;
			expect(() => sign(changed, [0], prevouts)).to.throw();
			wallet.listUtxos = (): ISpliceUtxo[] => [other];
			expect(() => sign(tx, [0], prevouts)).to.throw();
			await rejects(provider.resolveFinalOpeningInputs(candidate));
		});

		it('signs for its own coin of a splice that was spent elsewhere, from the record of the splice, and only for one that it is told of', async () => {
			const f = finalWalletInputFixture();
			const { provider, wallet, coin, other, tx, peer, prevouts } = f;
			const change = tx.outs.at(-1)!;
			// The peer has signed for release, and the server names the inputs of `spent`.
			const request = (spent?: number[]): ISpliceSignatureRequest =>
				({
					candidate: {
						tx,
						localInputs: [0],
						scripts: prevouts.scripts,
						values: prevouts.values.map(Number)
					},
					intent: {
						localDelta: '1',
						inputs: [
							{
								prevTxHex: f.candidate.inputs[0].prevTxHex,
								vout: tx.ins[0].index,
								sequence: tx.ins[0].sequence
							}
						],
						outputs: [
							{
								value: String(change.value),
								script: change.script.toString('hex')
							}
						]
					},
					...(spent && { spent })
				}) as unknown as ISpliceSignatureRequest;
			const signs = async (spent?: number[]): Promise<string> => {
				const sign = await provider.resolveFinalSpliceInputs(request(spent));
				return sign(tx, [0], prevouts)[0]
					.map((b) => b.toString('hex'))
					.join();
			};
			const witness = await signs();
			// The wallet lists it no longer, and has let its pledge go.
			wallet.listUtxos = (): ISpliceUtxo[] => [other];
			wallet.listFrozenUtxos = (): never[] => [];
			wallet.isUtxoFrozen = (): boolean => false;
			await rejects(signs(), 'not told of any');
			await rejects(signs([1]), "told of the peer's");
			expect(await signs([0])).to.equal(witness);
			expect(await signs([0, 1])).to.equal(witness);

			const theirs = f.descriptors.get(f.scriptHash(peer.outs[0].script));
			expect(theirs).to.equal(undefined);
			f.descriptors.set(f.scriptHash(peer.outs[0].script), other);
			await rejects(signs([0, 1]), "the peer's input is the wallet's");
			f.descriptors.delete(f.scriptHash(peer.outs[0].script));
			f.descriptors.delete(f.scriptHash(prevouts.scripts[0]));
			await rejects(signs([0]), "the script is not the wallet's");
			f.descriptors.set(f.scriptHash(prevouts.scripts[0]), coin);
			prevouts.values[0] += 1n;
			await rejects(signs([0]), 'another amount than its record');
		});

		it('refuses stale amounts, foreign change, unowned pledges and a peer-designated wallet coin', async () => {
			for (const fault of [
				'amount',
				'change',
				'pledge',
				'peer',
				'descriptor',
				'withheld-change'
			]) {
				const {
					provider,
					wallet,
					candidate,
					coin,
					other,
					descriptors,
					freeze,
					peer,
					scriptHash,
					changeScript
				} = finalWalletInputFixture();
				if (fault === 'amount')
					wallet.listUtxos = (): ISpliceUtxo[] => [
						{ ...coin, value: coin.value - 1 },
						other
					];
				if (fault === 'change') descriptors.delete(scriptHash(changeScript));
				if (fault === 'pledge') freeze.freezeTag = 'user';
				if (fault === 'peer')
					descriptors.set(scriptHash(peer.outs[0].script), other);
				if (fault === 'descriptor')
					wallet.listUtxos = (): ISpliceUtxo[] => [
						{ ...coin, path: other.path },
						other
					];
				if (fault === 'withheld-change') {
					const withoutChange = bitcoin.Transaction.fromHex(
						candidate.fundingTxHex
					);
					withoutChange.outs.pop();
					candidate.fundingTxHex = withoutChange.toHex();
					candidate.outputSerialIds.pop();
				}
				await rejects(provider.resolveFinalOpeningInputs(candidate), fault);
			}
		});

		it('selects a single UTXO covering amount + fee and builds verifiable witnesses', async () => {
			const { wallet, changeAddress } = createSpliceMockWallet({
				utxos: [{ valueSats: 500_000 }]
			});
			const provider = new WalletFundingProvider(wallet);

			const { inputs, changeScript } = await provider.selectSpliceInputs(
				300_000n,
				253
			);
			expect(inputs.length).to.equal(1);
			expect(inputs[0].value).to.equal(500_000n);
			expect(inputs[0].sequence).to.equal(0xfffffffd);
			expect(
				changeScript.equals(
					bitcoin.address.toOutputScript(changeAddress, network)
				)
			).to.be.true;

			// The signWitness closure produces a valid P2WPKH witness.
			const prevTx = bitcoin.Transaction.fromBuffer(inputs[0].prevTx);
			const spend = new bitcoin.Transaction();
			spend.version = 2;
			spend.addInput(
				prevTx.getHash(),
				inputs[0].prevOutputIndex,
				inputs[0].sequence
			);
			spend.addOutput(Buffer.alloc(22, 0x01), 499_000);
			const witness = inputs[0].signWitness(spend, 0, inputs[0].value);
			expect(witness.length).to.equal(2); // [der-sig, pubkey]

			const pubkey = witness[1];
			const scriptCode = bitcoin.payments.p2pkh({ pubkey, network }).output!;
			const sighash = spend.hashForWitnessV0(
				0,
				scriptCode,
				Number(inputs[0].value),
				bitcoin.Transaction.SIGHASH_ALL
			);
			const decoded = bitcoin.script.signature.decode(witness[0]);
			expect(ecc.verify(sighash, pubkey, decoded.signature)).to.be.true;
		});

		it('adds a second UTXO when the first cannot also cover the fee', async () => {
			const { wallet } = createSpliceMockWallet({
				utxos: [{ valueSats: 100_000 }, { valueSats: 50_000 }]
			});
			const provider = new WalletFundingProvider(wallet);

			// 99_900 + fee(1 input) > 100_000 → iterative selection must add the 2nd.
			const { inputs } = await provider.selectSpliceInputs(99_900n, 253);
			expect(inputs.length).to.equal(2);
		});

		it('prefers confirmed UTXOs over unconfirmed', async () => {
			const { wallet } = createSpliceMockWallet({
				utxos: [
					{ valueSats: 900_000, height: 0 },
					{ valueSats: 200_000, height: 50 }
				]
			});
			const provider = new WalletFundingProvider(wallet);

			const { inputs } = await provider.selectSpliceInputs(100_000n, 253);
			expect(inputs.length).to.equal(1);
			expect(
				inputs[0].value,
				'picked the confirmed UTXO despite smaller value'
			).to.equal(200_000n);
		});

		it('skips non-P2WPKH UTXOs', async () => {
			const { wallet } = createSpliceMockWallet({
				utxos: [{ valueSats: 800_000, nonP2wpkh: true }, { valueSats: 300_000 }]
			});
			const provider = new WalletFundingProvider(wallet);

			const { inputs } = await provider.selectSpliceInputs(100_000n, 253);
			expect(inputs.length).to.equal(1);
			expect(inputs[0].value).to.equal(300_000n);
		});

		it('throws a clear error when wallet funds are insufficient', async () => {
			const { wallet } = createSpliceMockWallet({
				utxos: [{ valueSats: 10_000 }]
			});
			const provider = new WalletFundingProvider(wallet);

			try {
				await provider.selectSpliceInputs(50_000n, 253);
				expect.fail('Should have thrown');
			} catch (err) {
				expect((err as Error).message).to.include(
					'insufficient wallet funds for splice-in'
				);
			}
		});

		it('throws a capability error for wallets without UTXO/key access', async () => {
			const wallet = createMockWallet({ txHex: '' }); // legacy minimal mock
			const provider = new WalletFundingProvider(wallet);

			try {
				await provider.selectSpliceInputs(50_000n, 253);
				expect.fail('Should have thrown');
			} catch (err) {
				expect((err as Error).message).to.include('does not support splice-in');
			}
		});

		describe('quoteSpliceIn', () => {
			it('quotes a max the selection will actually fund', async () => {
				// The regression this guards: a UI computed its own "max" from the
				// total balance and an approximate fee, and the daemon then rejected
				// it as unfundable. The quoted max must round-trip through the real
				// selection.
				const { wallet } = createSpliceMockWallet({
					utxos: [{ valueSats: 60_000 }, { valueSats: 19_772 }]
				});
				const provider = new WalletFundingProvider(wallet);

				const q = provider.quoteSpliceIn(2500);
				expect(q.inputCount).to.equal(2);
				expect(q.spendableSats).to.equal(79_772n);
				expect(q.maxAmountSats).to.equal(q.spendableSats - q.feeSats);

				const { inputs } = await provider.selectSpliceInputs(
					q.maxAmountSats,
					2500
				);
				expect(inputs.length).to.equal(2);
			});

			it('excludes non-P2WPKH UTXOs from the spendable total', () => {
				const { wallet } = createSpliceMockWallet({
					utxos: [
						{ valueSats: 40_000 },
						{ valueSats: 100_000, nonP2wpkh: true }
					]
				});
				const provider = new WalletFundingProvider(wallet);

				const q = provider.quoteSpliceIn(253);
				expect(q.inputCount).to.equal(1);
				expect(q.spendableSats).to.equal(40_000n);
			});

			it('quotes zero max when the fee exceeds the balance', () => {
				const { wallet } = createSpliceMockWallet({
					utxos: [{ valueSats: 200 }]
				});
				const provider = new WalletFundingProvider(wallet);

				const q = provider.quoteSpliceIn(50_000);
				expect(q.maxAmountSats).to.equal(0n);
			});
		});

		describe('wallet network parameters', () => {
			for (const walletNetwork of [
				'bitcoin',
				'testnet',
				'regtest',
				'signet'
			] as const) {
				it(`counts a ${walletNetwork} P2WPKH UTXO as spendable`, () => {
					const { wallet } = createSpliceMockWallet({
						utxos: [{ valueSats: 100_000 }],
						walletNetwork
					});
					const provider = new WalletFundingProvider(wallet);

					const q = provider.quoteSpliceIn(1000);
					expect(q.spendableSats).to.equal(100_000n);
					expect(q.inputCount).to.equal(1);
				});
			}

			it('selects a signet UTXO and pays change to the signet change address', async () => {
				const { wallet, changeAddress } = createSpliceMockWallet({
					utxos: [{ valueSats: 100_000 }],
					walletNetwork: 'signet'
				});
				const provider = new WalletFundingProvider(wallet);

				const { inputs, changeScript } = await provider.selectSpliceInputs(
					50_000n,
					253
				);
				expect(inputs.length).to.equal(1);
				expect(changeAddress.startsWith('tb1')).to.be.true;
				expect(
					changeScript.equals(
						bitcoin.address.toOutputScript(
							changeAddress,
							bitcoin.networks.testnet
						)
					)
				).to.be.true;
			});

			it('does not count a regtest address on a signet wallet', () => {
				const { wallet } = createSpliceMockWallet({
					utxos: [{ valueSats: 100_000 }]
				});
				wallet.network = 'signet';
				const provider = new WalletFundingProvider(wallet);

				expect(provider.quoteSpliceIn(1000).inputCount).to.equal(0);
			});
		});

		describe('max dual-funded open (quote + selection)', () => {
			const {
				spliceFeeSats,
				dualFundingContributionWeight
			} = require('../../../src/lightning/channel/splice-weight');

			it('quotes the whole spendable balance minus the initiator fee share', () => {
				const { wallet } = createSpliceMockWallet({
					utxos: [{ valueSats: 60_000 }, { valueSats: 19_772 }]
				});
				const provider = new WalletFundingProvider(wallet);

				const q = provider.quoteDualFundingMax(2500);
				expect(q.inputCount).to.equal(2);
				expect(q.spendableSats).to.equal(79_772n);
				// The exact formula the channel's contribution computation uses,
				// so funding derives a change of exactly zero.
				expect(q.feeSats).to.equal(
					spliceFeeSats(dualFundingContributionWeight(2, true), 2500)
				);
				expect(q.fundingSatoshis).to.equal(q.spendableSats - q.feeSats);
			});

			it('selection returns EVERY spendable UTXO, matching the quote inputCount', async () => {
				const { wallet } = createSpliceMockWallet({
					utxos: [
						{ valueSats: 60_000 },
						{ valueSats: 19_772 },
						{ valueSats: 100_000, nonP2wpkh: true } // excluded, like the quote
					]
				});
				const provider = new WalletFundingProvider(wallet);

				const q = provider.quoteDualFundingMax(1000);
				const { inputs } = await provider.selectMaxDualFundingInputs();
				expect(inputs.length).to.equal(q.inputCount);
				expect(inputs.reduce((s, i) => s + i.value, 0n)).to.equal(
					q.spendableSats
				);
			});

			it('quotes zero funding when the fee exceeds the balance', () => {
				const { wallet } = createSpliceMockWallet({
					utxos: [{ valueSats: 200 }]
				});
				const provider = new WalletFundingProvider(wallet);

				const q = provider.quoteDualFundingMax(50_000);
				expect(q.fundingSatoshis).to.equal(0n);
			});

			it('selection with no spendable UTXOs throws a clear error', async () => {
				const { wallet } = createSpliceMockWallet({ utxos: [] });
				const provider = new WalletFundingProvider(wallet);

				try {
					await provider.selectMaxDualFundingInputs();
					expect.fail('Should have thrown');
				} catch (err) {
					expect((err as Error).message).to.include(
						'insufficient wallet funds for max-funded v2 open'
					);
				}
			});
		});

		describe('selectDualFundingInputs (issue #380)', () => {
			const {
				spliceFeeSats,
				estimateSpliceTxWeight,
				dualFundingContributionWeight
			} = require('../../../src/lightning/channel/splice-weight');

			/**
			 * The channel's own arithmetic, Channel._computeDualFundingContributions:
			 * change = inputs - contribution - fee(dualFundingContributionWeight).
			 * Negative is the `Dual-funding contribution underfunded` abort.
			 */
			function derivedChange(
				inputs: Array<{ value: bigint }>,
				contributionSats: bigint,
				feeratePerKw: number,
				initiator: boolean
			): bigint {
				return (
					inputs.reduce((s, i) => s + i.value, 0n) -
					contributionSats -
					spliceFeeSats(
						dualFundingContributionWeight(inputs.length, initiator),
						feeratePerKw
					)
				);
			}

			/**
			 * An amount a SPLICE-sized selection covers with exactly `count`
			 * equal UTXOs and zero overshoot, so nothing masks the weight
			 * difference. Derived from the formulas rather than hard-coded, so a
			 * change to either weight reshapes the fixture instead of silently
			 * unbuilding the reproduction.
			 */
			function amountSplicePaysWith(
				count: number,
				utxoValue: number,
				feeratePerKw: number
			): bigint {
				return (
					BigInt(count * utxoValue) -
					spliceFeeSats(
						estimateSpliceTxWeight({
							walletInputCount: count,
							changeScriptLen: 22
						}),
						feeratePerKw
					)
				);
			}

			// Past the crossover the splice estimate is the SMALLER of the two, so
			// a splice-sized selection no longer covers what the channel charges:
			// n >= 8 as initiator, n >= 13 as acceptor.
			[
				{ role: 'opener', initiator: true, shortCount: 12 },
				{ role: 'lease acceptor', initiator: false, shortCount: 14 }
			].forEach(({ role, initiator, shortCount }) => {
				it(`covers the channel fee where a splice-sized selection comes up short (${role})`, async () => {
					const utxoValue = 30_000;
					const feeratePerKw = 10_000;
					const amountSats = amountSplicePaysWith(
						shortCount,
						utxoValue,
						feeratePerKw
					);
					const utxos = Array.from({ length: 24 }, () => ({
						valueSats: utxoValue
					}));

					// Separate providers so the first selection's pledges cannot
					// influence the second.
					const spliceSized = await new WalletFundingProvider(
						createSpliceMockWallet({ utxos }).wallet
					).selectSpliceInputs(amountSats, feeratePerKw);
					expect(spliceSized.inputs.length).to.equal(shortCount);
					// The bug: the channel charges more than was reserved, so the
					// open aborts as underfunded after accept_channel2.
					expect(
						derivedChange(
							spliceSized.inputs,
							amountSats,
							feeratePerKw,
							initiator
						) < 0n
					).to.equal(true);

					const dualSized = await new WalletFundingProvider(
						createSpliceMockWallet({ utxos }).wallet
					).selectDualFundingInputs(amountSats, feeratePerKw, initiator);
					expect(dualSized.inputs.length).to.be.greaterThan(shortCount);
					expect(
						derivedChange(
							dualSized.inputs,
							amountSats,
							feeratePerKw,
							initiator
						) >= 0n
					).to.equal(true);
				});

				it(`selects to the channel's exact fee boundary (${role})`, async () => {
					const feeratePerKw = 253;
					const utxoValue = 500_000n;
					const exact =
						utxoValue -
						spliceFeeSats(
							dualFundingContributionWeight(1, initiator),
							feeratePerKw
						);
					const utxos = [
						{ valueSats: Number(utxoValue) },
						{ valueSats: Number(utxoValue) }
					];

					// Exactly affordable with one coin: the channel derives zero
					// change, which is the parity the contract requires.
					const tight = await new WalletFundingProvider(
						createSpliceMockWallet({ utxos }).wallet
					).selectDualFundingInputs(exact, feeratePerKw, initiator);
					expect(tight.inputs.length).to.equal(1);
					expect(
						derivedChange(tight.inputs, exact, feeratePerKw, initiator)
					).to.equal(0n);

					// One sat past it takes a second coin, so the boundary is the
					// channel's own and not a cushion hiding a mismatch.
					const overflowed = await new WalletFundingProvider(
						createSpliceMockWallet({ utxos }).wallet
					).selectDualFundingInputs(exact + 1n, feeratePerKw, initiator);
					expect(overflowed.inputs.length).to.equal(2);
					expect(
						derivedChange(
							overflowed.inputs,
							exact + 1n,
							feeratePerKw,
							initiator
						) >= 0n
					).to.equal(true);
				});
			});

			it('charges an RBF top-up only the marginal weight of its own coins', async () => {
				// A raise on a contribution that already holds one 120_000 input:
				// quoteV2RbfContributionChange prices the shortfall over THAT input,
				// so the fixed overhead is already inside topUpSats and the top-up
				// owes only its own per-input weight. At 2000 sat/kw a raise to
				// 150_000 needs exactly 32_040 from the wallet; charging a second
				// full initiator contribution would demand 32_800 and refuse a
				// wallet that can afford the raise.
				const feeratePerKw = 2000;
				const registered = 120_000n;
				const registeredCount = 1;
				const newFundingSatoshis = 150_000n;
				const topUpSats =
					newFundingSatoshis +
					spliceFeeSats(
						dualFundingContributionWeight(registeredCount, true),
						feeratePerKw
					) -
					registered;
				expect(topUpSats).to.equal(31_400n);

				// What the channel actually charges once the coin joins the set.
				const needed =
					newFundingSatoshis +
					spliceFeeSats(
						dualFundingContributionWeight(registeredCount + 1, true),
						feeratePerKw
					) -
					registered;
				expect(needed).to.equal(32_040n);

				const { wallet } = createSpliceMockWallet({
					utxos: [{ valueSats: Number(needed) }]
				});
				const { inputs } = await new WalletFundingProvider(
					wallet
				).selectDualFundingInputs(topUpSats, feeratePerKw, true, true);
				expect(inputs.length).to.equal(1);
				expect(inputs[0].value).to.equal(needed);
				// The combined set is exactly affordable, which is what
				// initiateTxRbf re-checks before the request reaches the wire.
				expect(
					registered +
						inputs[0].value -
						newFundingSatoshis -
						spliceFeeSats(
							dualFundingContributionWeight(registeredCount + 1, true),
							feeratePerKw
						)
				).to.equal(0n);
			});

			it('throws a clear error when the wallet cannot cover the contribution', async () => {
				const { wallet } = createSpliceMockWallet({
					utxos: [{ valueSats: 1_000 }]
				});
				const provider = new WalletFundingProvider(wallet);

				try {
					await provider.selectDualFundingInputs(500_000n, 253, true);
					expect.fail('Should have thrown');
				} catch (err) {
					expect((err as Error).message).to.include(
						'insufficient wallet funds for v2 open contribution'
					);
				}
			});
		});
	});

	describe('network detection', () => {
		it('should detect regtest from bcrt1 address', async () => {
			// The fundingAddress we created is regtest (bcrt1...)
			expect(fundingAddress).to.match(/^bcrt1/);

			const { txHex } = buildFakeFundingTx(fundingAddress, 50_000, network);
			const wallet = createMockWallet({ txHex });
			const provider = new WalletFundingProvider(wallet);

			// Should not throw (correct network detection)
			const result = await provider.buildFundingTransaction(
				fundingAddress,
				50_000n
			);
			expect(result.outputIndex).to.be.a('number');
		});
	});
});
