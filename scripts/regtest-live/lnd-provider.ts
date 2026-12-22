/** Provider half of the disposable v1 opening. No payer or LND credentials. */
import assert from 'node:assert/strict';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { Transaction } from 'bitcoinjs-lib';
import { getPerCommitmentPoint } from '../../src/lightning/channel/channel-helpers';
import {
	buildLocalCommitment,
	signRemoteCommitment
} from '../../src/lightning/channel/commitment-builder';
import { ChannelState } from '../../src/lightning/channel/types';
import { validateFundingWitness } from '../../src/lightning/interactive-tx/funding-witness';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import { createFundingScript } from '../../src/lightning/script/funding';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';

export const balance = 100_000;
export const capacity = 150_000;
export const fee = 1_000;
export const providerTerms = {
	network: 'regtest',
	capacitySat: capacity,
	localBalanceSat: balance,
	providerSat: capacity - balance,
	feeSat: fee
} as const;
export type ProviderRpc = <T>(
	method: string,
	...params: string[]
) => Promise<T>;
export interface ICoin {
	txid: string;
	vout: number;
	scriptPubKey: string;
}
export interface IAgreement {
	terms: typeof providerTerms;
	requestId: string;
	provider: string;
	recipient: string;
	payer: ICoin;
	contribution: ICoin;
}
export interface IProviderOpening {
	recipient: string;
	provider: string;
	point: string;
	payerPoint: string;
	receiverCommitmentPoint: string;
	evidence: {
		fundingHex: string;
		providerFundingKey: string;
		commitmentHex: string;
		fundingSignedHex: string;
	};
}
export interface IProviderOffer extends IProviderOpening {
	providerSignedHex: string;
}

type Stage =
	| 'reserved'
	| 'negotiating'
	| 'prepared'
	| 'committed'
	| 'signing'
	| 'signed';
export interface IProviderRecord {
	agreement: IAgreement;
	stage: Stage;
	fundingHex?: string;
	opening?: IProviderOpening;
	providerSignedHex?: string;
}

const prefix = 'lnd-regtest-provider:';
const indexKey = prefix + 'requests';
const requestKey = (id: string): string => prefix + 'request:' + id;
export const outpoint = (coin: ICoin): string => coin.txid + ':' + coin.vout;
const coinKey = (coin: ICoin): string => prefix + 'coin:' + outpoint(coin);

// Only the harness provisioning a new disposable wallet may create its store.
export function providerStore(file: string, create: boolean): SqliteStorage {
	if (create) closeSync(openSync(file, 'wx', 0o600));
	const stat = lstatSync(file);
	assert(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0);
	if (!create) assert(stat.size > 0, 'Missing provider database');
	const store = new SqliteStorage(file);
	try {
		store.open({ synchronous: 'FULL' });
		if (create)
			store.transaction(() => {
				store.saveWalletData(prefix + 'version', '1');
				store.saveWalletData(indexKey, '[]');
			});
		assert.equal(
			store.loadWalletData(prefix + 'version'),
			'1',
			'Unknown provider database'
		);
		return store;
	} catch (err) {
		store.close();
		throw err;
	}
}

function readRecord(store: SqliteStorage, agreement: IAgreement): string {
	const { requestId, payer, contribution } = agreement;
	for (const coin of [payer, contribution])
		assert.equal(
			store.loadWalletData(coinKey(coin)),
			requestId,
			'Missing or changed provider reservation'
		);
	const raw = store.loadWalletData(requestKey(requestId));
	assert(raw, 'Missing provider request');
	return raw;
}

function checkAgreement(agreement: IAgreement): void {
	assert.deepEqual(agreement.terms, providerTerms);
	assert.match(agreement.requestId, /^[a-f0-9]{64}$/);
	for (const coin of [agreement.payer, agreement.contribution]) {
		assert.match(coin.txid, /^[a-f0-9]{64}$/);
		assert(
			Number.isInteger(coin.vout) && coin.vout >= 0 && coin.vout < 2 ** 32
		);
		assert.match(coin.scriptPubKey, /^0014[0-9a-f]{40}$/);
	}
	assert.notEqual(outpoint(agreement.payer), outpoint(agreement.contribution));
}

// A lost coin mapping must never make an indexed input available again.
export function providerAgreements(store: SqliteStorage): IAgreement[] {
	const raw = store.loadWalletData(indexKey);
	assert(raw, 'Missing provider index');
	const ids: string[] = JSON.parse(raw);
	assert(Array.isArray(ids) && new Set(ids).size === ids.length);
	return ids.map((id) => {
		assert.match(id, /^[a-f0-9]{64}$/);
		const saved = store.loadWalletData(requestKey(id));
		assert(saved, 'Missing provider request');
		const { agreement }: IProviderRecord = JSON.parse(saved);
		checkAgreement(agreement);
		assert.equal(agreement.requestId, id);
		readRecord(store, agreement);
		return agreement;
	});
}

/** A new invocation can only reserve unused inputs. A restart has no
 * transition back into this closure, even if the wallet appears unlocked. */
export function reserveProvider(
	store: SqliteStorage,
	agreement: IAgreement
): (next: IProviderRecord) => void {
	const { requestId, payer, contribution } = agreement;
	checkAgreement(agreement);
	const key = requestKey(requestId);
	let previous = JSON.stringify({ agreement, stage: 'reserved' });
	store.transaction(() => {
		const ids = providerAgreements(store).map((entry) => entry.requestId);
		for (const k of [key, coinKey(payer), coinKey(contribution)])
			assert.equal(
				store.loadWalletData(k),
				null,
				'Provider request or input already reserved'
			);
		store.saveWalletData(indexKey, JSON.stringify([...ids, requestId]));
		store.saveWalletData(key, previous);
		for (const coin of [payer, contribution])
			store.saveWalletData(coinKey(coin), requestId);
	});
	assert.equal(readRecord(store, agreement), previous);
	const steps: Stage[] = [
		'negotiating',
		'prepared',
		'committed',
		'signing',
		'signed'
	];
	let index = 0;
	return (next): void => {
		assert(
			index < steps.length && next.stage === steps[index],
			'Invalid provider transition'
		);
		assert.deepEqual(next.agreement, agreement);
		const value = JSON.stringify(next);
		store.transaction(() => {
			assert.equal(
				readRecord(store, agreement),
				previous,
				'Stale provider transition'
			);
			const indexed = providerAgreements(store);
			assert(
				indexed.some((entry) => entry.requestId === requestId),
				'Unindexed provider request'
			);
			// No asynchronous work between this comparison, committing the
			// signing intent and invoking the wallet.
			if (next.stage === 'signing') {
				assert(next.fundingHex && next.opening);
				assert.deepEqual(
					savedOpening(store, agreement, next.fundingHex),
					next.opening
				);
			}
			store.saveWalletData(key, value);
		});
		assert.equal(readRecord(store, agreement), value, 'Provider write lost');
		previous = value;
		index++;
	};
}

function makeFunding(agreement: IAgreement, script: Buffer): Transaction {
	const tx = new Transaction();
	tx.version = 2;
	for (const coin of [agreement.payer, agreement.contribution])
		tx.addInput(Buffer.from(coin.txid, 'hex').reverse(), coin.vout);
	tx.addOutput(script, capacity);
	return tx;
}

async function checkInputs(
	rpc: ProviderRpc,
	agreement: IAgreement
): Promise<void> {
	const { payer, contribution } = agreement;
	const chain = await rpc<{ chain: string; bestblockhash: string }>(
		'getblockchaininfo'
	);
	assert.equal(chain.chain, 'regtest');
	const locks = await rpc<ICoin[]>('listlockunspent');
	assert(
		locks.some((coin) => outpoint(coin) === outpoint(contribution)),
		'Provider lock missing'
	);
	for (const coin of [payer, contribution]) {
		const output = await rpc<{
			confirmations: number;
			value: number;
			bestblock: string;
			scriptPubKey: { hex: string };
		} | null>('gettxout', coin.txid, String(coin.vout));
		assert(
			output && output.confirmations > 0,
			'Provider opening input unavailable'
		);
		assert.equal(output.bestblock, chain.bestblockhash);
		assert.equal(
			Math.round(output.value * 1e8),
			coin === payer ? balance + fee : capacity - balance
		);
		assert.equal(output.scriptPubKey.hex, coin.scriptPubKey);
	}
}

function checkPartial(
	agreement: IAgreement,
	fundingHex: string,
	partial: string
): void {
	const tx = Transaction.fromHex(partial);
	assert.equal(tx.toHex(), partial);
	const witness = tx.ins[1].witness;
	tx.setWitness(1, []);
	assert.equal(
		tx.toHex(),
		fundingHex,
		'Provider changed the agreed transaction'
	);
	assert.equal(
		validateFundingWitness(tx, 1, witness, {
			scripts: [agreement.payer, agreement.contribution].map((c) =>
				Buffer.from(c.scriptPubKey, 'hex')
			),
			values: [BigInt(balance + fee), BigInt(capacity - balance)]
		}),
		null,
		'Invalid provider witness'
	);
}

// Reconstruct the evidence from the actual persisted, never-active channel.
// Never send private channel state to the owner.
function savedOpening(
	store: SqliteStorage,
	agreement: IAgreement,
	fundingHex: string
): IProviderOpening {
	const tx = Transaction.fromHex(fundingHex);
	const id = tx.getHash().toString('hex'); // output index zero
	const row = store.loadChannel(id);
	assert(row, 'Missing provider channel');
	assert.equal(row.peerPubkey, agreement.recipient);
	const { state } = row;
	assert.equal(state.state, ChannelState.AWAITING_FUNDING_CONFIRMED);
	assert.equal(state.channelId?.toString('hex'), id);
	assert.equal(state.fundingTxid?.toString('hex'), id);
	assert.equal(state.fundingOutputIndex, 0);
	assert.equal(state.localCommitmentNumber, 0n);
	assert.equal(state.remoteCommitmentNumber, 0n);
	assert.equal(state.fundingSatoshis, BigInt(capacity));
	assert.equal(state.pushMsat, BigInt(balance) * 1000n);
	assert(
		state.remoteBasepoints &&
			state.remoteCurrentPerCommitmentPoint &&
			state.remoteCommitmentSignature
	);
	const script = createFundingScript(
		state.localBasepoints.fundingPubkey,
		state.remoteBasepoints.fundingPubkey
	);
	assert.equal(makeFunding(agreement, script.p2wshOutput).toHex(), fundingHex);
	const first = getPerCommitmentPoint(state.localPerCommitmentSeed, 0n);
	const commitment = buildLocalCommitment(state, first, 0n);
	return {
		recipient: agreement.recipient,
		provider: agreement.provider,
		point: tx.getId() + ':0',
		payerPoint: outpoint(agreement.payer),
		receiverCommitmentPoint:
			state.remoteCurrentPerCommitmentPoint.toString('hex'),
		evidence: {
			fundingHex,
			providerFundingKey: state.localBasepoints.fundingPubkey.toString('hex'),
			commitmentHex: commitment.result.tx.toHex(),
			fundingSignedHex: state.remoteCommitmentSignature.toString('hex')
		}
	};
}

export interface IProviderReview {
	stage: Stage;
	offer?: IProviderOffer;
}

function assertIndexed(store: SqliteStorage, agreement: IAgreement): void {
	assert(
		providerAgreements(store).some(
			(entry) => entry.requestId === agreement.requestId
		),
		'Unindexed provider request'
	);
}

/** No signing, unlocking, peer traffic or submission on restart. */
export async function reviewProvider(
	store: SqliteStorage,
	agreement: IAgreement,
	rpc: ProviderRpc
): Promise<IProviderReview> {
	assertIndexed(store, agreement);
	const raw = readRecord(store, agreement);
	const record: IProviderRecord = JSON.parse(raw);
	assert.deepEqual(record.agreement, agreement);
	const { stage, fundingHex, providerSignedHex } = record;
	assert(
		[
			'reserved',
			'negotiating',
			'prepared',
			'committed',
			'signing',
			'signed'
		].includes(stage)
	);
	if (stage !== 'signed') {
		assert.equal(providerSignedHex, undefined);
		return { stage };
	}
	assert(fundingHex && providerSignedHex, 'Incomplete signed provider record');
	await checkInputs(rpc, agreement);
	const opening = store.transaction(() => {
		assertIndexed(store, agreement);
		assert.equal(readRecord(store, agreement), raw);
		return savedOpening(store, agreement, fundingHex);
	});
	assert.deepEqual(opening, record.opening);
	checkPartial(agreement, fundingHex, providerSignedHex);
	return { stage, offer: { ...opening, providerSignedHex } };
}

export type ProviderStop =
	| 'reserved'
	| 'claimed'
	| 'accepted'
	| 'sent'
	| 'prepared'
	| 'committed'
	| 'signing'
	| 'after-sign'
	| 'signed'
	| 'delivered';

// Listen before sending so a synchronous reply is visible. If sending fails,
// release the listener and timer without leaving a second error behind.
export async function providerEvent<T>(
	manager: NodeJS.EventEmitter,
	event: 'channel:accepted' | 'funding:authorized',
	send: () => T | null,
	timeoutMs = 15_000
): Promise<[T, unknown]> {
	let listener!: (value: unknown) => void;
	let timer!: NodeJS.Timeout;
	const reply = new Promise<unknown>((resolve, reject) => {
		listener = resolve;
		timer = setTimeout(
			() => reject(new Error('Timed out waiting for ' + event)),
			timeoutMs
		);
	});
	try {
		manager.once(event, listener);
		const result = send();
		assert(result !== null, 'Provider could not send request for ' + event);
		return [result, await reply];
	} finally {
		clearTimeout(timer);
		manager.removeListener(event, listener);
	}
}

export async function proposeOpening(
	opener: LightningNode,
	store: SqliteStorage,
	agreement: IAgreement,
	peer: number,
	rpc: ProviderRpc,
	pending: (opening: IProviderOpening) => Promise<void>,
	stop: (stage: ProviderStop) => void
): Promise<IProviderOffer> {
	assert.equal(opener.getNodeId(), agreement.provider);
	assert.equal(
		(await rpc<{ chain: string }>('getblockchaininfo')).chain,
		'regtest'
	);
	const save = reserveProvider(store, agreement);
	stop('reserved');
	const { txid, vout } = agreement.contribution;
	const coins = JSON.stringify([{ txid, vout }]);
	assert.equal(await rpc('lockunspent', 'false', coins, 'false'), true);
	stop('claimed');
	assert.equal(await rpc('lockunspent', 'false', coins, 'true'), true);
	await checkInputs(rpc, agreement);
	save({ agreement, stage: 'negotiating' });
	opener.on('node:error', (e) => console.error(e.code, e.message));
	await opener.connectPeer(agreement.recipient, '127.0.0.1', peer);
	const manager = opener.getChannelManager();
	const [channel, accepted] = await providerEvent(
		manager,
		'channel:accepted',
		() =>
			opener.openChannel(
				agreement.recipient,
				BigInt(capacity),
				BigInt(balance) * 1000n
			)
	);
	assert.equal(accepted, channel);
	stop('accepted');
	const state = channel.getFullState();
	assert(state.remoteBasepoints && state.remoteCurrentPerCommitmentPoint);
	const script = createFundingScript(
		state.localBasepoints.fundingPubkey,
		state.remoteBasepoints.fundingPubkey
	);
	const tx = makeFunding(agreement, script.p2wshOutput);
	const fundingHex = tx.toHex();
	save({ agreement, stage: 'prepared', fundingHex });
	stop('prepared');
	channel.setFundingOutpoint(tx.getHash(), 0);
	const signer = channel.getSigner();
	assert(signer);
	const { signature } = signRemoteCommitment(
		state,
		signer,
		state.remoteCurrentPerCommitmentPoint
	);
	const [, authorized] = await providerEvent(
		manager,
		'funding:authorized',
		() => {
			const id = opener.createFunding(channel, tx.getHash(), 0, signature);
			if (id) stop('sent');
			return id;
		}
	);
	assert.deepEqual(authorized, tx.getHash());
	const opening = savedOpening(store, agreement, fundingHex);
	save({ agreement, stage: 'committed', fundingHex, opening });
	stop('committed');
	await pending(opening);
	await checkInputs(rpc, agreement);
	save({ agreement, stage: 'signing', fundingHex, opening });
	stop('signing');
	const partial = await rpc<{ hex: string; complete: boolean }>(
		'signrawtransactionwithwallet',
		fundingHex
	);
	stop('after-sign');
	assert.equal(partial.complete, false);
	checkPartial(agreement, fundingHex, partial.hex);
	save({
		agreement,
		stage: 'signed',
		fundingHex,
		opening,
		providerSignedHex: partial.hex
	});
	stop('signed');
	const { offer } = await reviewProvider(store, agreement, rpc);
	assert(offer);
	return offer;
}
