import { Transaction } from 'bitcoinjs-lib';
import { isDustOutput, minRelayFeeForWeight } from '../chain/closing';
import { sha256 } from '../crypto/provider';
import {
	finalNetworkOf,
	type IFinalWalletNetwork
} from '../storage/final-wallet-network';
import type { AssetOpenPair } from './asset-opening-provider';
import type {
	IAssetCloseBitcoin,
	IAssetCloseContext,
	IAssetCloseDescription,
	IAssetCloseHost
} from './asset-close-provider';

type Pair<T> = AssetOpenPair<T>;

export const ASSET_CLOSE_SEQUENCE = 0xfffffffd;
export const ASSET_CLOSE_MIN_FEERATE = 253;
export const ASSET_CLOSE_MAX_FEERATE = 100_000;
const MAX_OUTPUTS = 32;
const MAX_UNITS = 0xffffffffffffffffn;
/** A taproot script of any key: only its length and form matter to dust and weight. */
const TAPROOT = Buffer.concat([Buffer.from('5120', 'hex'), Buffer.alloc(32)]);
/** The smallest taproot output a default node relays. */
export const ASSET_OUTPUT_SATS = 330n;
/**
 * What the opener may lose above the fee for the weight: one dust balance
 * of each side, which no output can carry.
 */
const DUST_ALLOWANCE = 2n * 546n;

function copy<T>(values: Pair<T>, one: (value: T) => T): Pair<T> {
	return [one(values[0]), one(values[1])];
}
const bytes = (b: Buffer): Buffer => Buffer.from(b);

/** The context still names the device's current state. */
function fresh(ctx: IAssetCloseContext): void {
	const now = ctx.currentParent();
	if (
		!now ||
		now.stateNumber !== ctx.stateNumber ||
		now.priorDigest?.toString('hex') !== ctx.priorDigest?.toString('hex') ||
		now.oldOutpoint.index !== ctx.oldOutpoint.index ||
		!now.oldOutpoint.hash.equals(ctx.oldOutpoint.hash)
	)
		throw new Error('Stale asset close funding or commitment state');
}

/** A description copied out of the host's hands and checked on its own. */
function readDescription(d: IAssetCloseDescription): IAssetCloseDescription {
	const units = (v: unknown): bigint => {
		if (typeof v !== 'bigint' || v < 0n || v > MAX_UNITS)
			throw new Error('Invalid asset close units');
		return v;
	};
	const asset = (v: unknown): string => {
		if (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v))
			throw new Error('Invalid asset close issuance');
		return v;
	};
	if (
		!Array.isArray(d?.outputs) ||
		!d.outputs.length ||
		d.outputs.length > MAX_OUTPUTS ||
		!Array.isArray(d.parentUnits) ||
		!d.parentUnits.length ||
		d.parentUnits.length > MAX_OUTPUTS
	)
		throw new Error('Invalid asset close description');
	return {
		outputs: d.outputs.map((o) => {
			if (
				(o.owner !== 'initiator' && o.owner !== 'acceptor') ||
				(o.kind !== 'asset' && o.kind !== 'bitcoin') ||
				typeof o.valueSats !== 'bigint' ||
				!Buffer.isBuffer(o.descriptorHash) ||
				o.descriptorHash.length !== 32 ||
				!Array.isArray(o.units) ||
				o.units.length > MAX_OUTPUTS ||
				(o.kind === 'asset') !== !!o.units.length
			)
				throw new Error('Invalid asset close output');
			return {
				owner: o.owner,
				kind: o.kind,
				valueSats: o.valueSats,
				descriptorHash: bytes(o.descriptorHash),
				units: o.units.map((u: { assetId: string; units: bigint }) => ({
					assetId: asset(u.assetId),
					units: units(u.units)
				}))
			};
		}),
		parentUnits: d.parentUnits.map((p) => ({
			assetId: asset(p.assetId),
			initiator: units(p.initiator),
			acceptor: units(p.acceptor)
		}))
	};
}

/**
 * Every unit and satoshi of the channel goes to its holder, and the opener
 * alone pays the fee. The host describes; these rules are the engine's.
 */
export function checkAssetCloseDescription(
	d: IAssetCloseDescription,
	bitcoin: IAssetCloseBitcoin
): void {
	const held = new Map(
		d.parentUnits.map((p) => [p.assetId, [p.initiator, p.acceptor]])
	);
	if (held.size !== d.parentUnits.length)
		throw new Error('Repeated asset close issuance');
	const sats = [0n, 0n],
		anchors = [0n, 0n],
		plain = [0, 0];
	let weight = 4 * (4 + 1 + 41 + 1 + 4) + 2 + 66;
	for (const o of d.outputs) {
		const side = o.owner === 'initiator' ? 0 : 1;
		const script = o.kind === 'asset' ? TAPROOT : bitcoin.scripts[side];
		if (o.kind === 'asset') {
			if (o.valueSats < ASSET_OUTPUT_SATS)
				throw new Error('Asset close output is below dust');
			anchors[side] += ASSET_OUTPUT_SATS;
			const seen = new Set<string>();
			for (const u of o.units) {
				const left = held.get(u.assetId);
				if (!left || !u.units || u.units > left[side] || seen.has(u.assetId))
					throw new Error('Asset close pays units its holder does not have');
				seen.add(u.assetId);
				left[side] -= u.units;
			}
		} else {
			if (
				++plain[side] > 1 ||
				o.valueSats <= 0n ||
				isDustOutput(script, o.valueSats) ||
				!o.descriptorHash.equals(sha256(script))
			)
				throw new Error('Invalid asset close bitcoin output');
		}
		sats[side] += o.valueSats;
		weight += 4 * (8 + 1 + script.length);
	}
	if ([...held.values()].some(([a, b]) => a !== 0n || b !== 0n))
		throw new Error('Asset close leaves units of the channel unpaid');
	const [opener, acceptor] = bitcoin.balances;
	// The halves of one split satoshi go to the fee.
	const split = bitcoin.fundingSats - opener - acceptor;
	if (split !== 0n && split !== 1n)
		throw new Error('Asset close balances differ from the funding value');
	// An acceptor whose units need more satoshis than it holds is carried at
	// the smallest outputs; one with no units and a dust balance gets none.
	const dust =
		!anchors[1] && isDustOutput(bitcoin.scripts[1], acceptor) && !sats[1];
	if (
		!dust &&
		sats[1] !== acceptor &&
		!(acceptor < anchors[1] && sats[1] === anchors[1])
	)
		throw new Error('Asset close does not pay the acceptor its balance');
	const fee = bitcoin.fundingSats - sats[0] - sats[1];
	const wanted = (BigInt(weight) * BigInt(bitcoin.feeratePerKw) + 999n) / 1000n;
	const relay = minRelayFeeForWeight(weight);
	const least = wanted > relay ? wanted : relay;
	if (sats[0] > opener || fee < least || fee > least + DUST_ALLOWANCE)
		throw new Error('Asset close fee does not match its feerate');
}

export function assetCloseLayoutDigest(
	ctx: IAssetCloseContext,
	bitcoin: IAssetCloseBitcoin,
	proposals: Pair<Buffer>,
	d: IAssetCloseDescription,
	network: IFinalWalletNetwork
): Buffer {
	const hex = (pair: Pair<Buffer>): string[] =>
		pair.map((b) => b.toString('hex'));
	return sha256(
		Buffer.from(
			JSON.stringify([
				'asset-close-layout/v1',
				network.chainHash.toString('hex'),
				ctx.channelId,
				ctx.attempt.toString('hex'),
				ctx.oldOutpoint.hash.toString('hex'),
				ctx.oldOutpoint.index,
				ctx.stateNumber.toString(),
				ctx.priorDigest?.toString('hex') ?? null,
				hex(bitcoin.fundingKeys),
				bitcoin.fundingRoot.toString('hex'),
				bitcoin.fundingSats.toString(),
				bitcoin.balances.map(String),
				hex(bitcoin.scripts),
				bitcoin.feeratePerKw,
				proposals.map((p) => sha256(p).toString('hex')),
				d.parentUnits.map((p) => [
					p.assetId,
					p.initiator.toString(),
					p.acceptor.toString()
				]),
				d.outputs.map((o) => [
					o.owner,
					o.kind,
					o.valueSats.toString(),
					o.descriptorHash.toString('hex'),
					o.units.map((u) => [u.assetId, u.units.toString()])
				])
			])
		)
	);
}

/** The frozen transaction carries exactly the described outputs. */
function checkTransaction(
	raw: Buffer,
	ctx: IAssetCloseContext,
	bitcoin: IAssetCloseBitcoin,
	d: IAssetCloseDescription
): Transaction {
	const tx = Transaction.fromBuffer(raw);
	const input = tx.ins[0];
	if (
		!tx.toBuffer().equals(raw) ||
		tx.version !== 2 ||
		tx.locktime !== 0 ||
		tx.ins.length !== 1 ||
		!input.hash.equals(ctx.oldOutpoint.hash) ||
		input.index !== ctx.oldOutpoint.index ||
		input.sequence !== ASSET_CLOSE_SEQUENCE ||
		input.script.length ||
		input.witness.length ||
		tx.outs.length !== d.outputs.length ||
		tx.outs.some((out, i) => {
			const o = d.outputs[i];
			return (
				BigInt(out.value) !== o.valueSats ||
				(o.kind === 'bitcoin'
					? !out.script.equals(bitcoin.scripts[o.owner === 'initiator' ? 0 : 1])
					: out.script.length !== 34 ||
					  out.script[0] !== 0x51 ||
					  out.script[1] !== 32)
			);
		})
	)
		throw new Error('Asset close transaction differs from its description');
	return tx;
}

/** The agreed close: its checked layout, its digests and the plan's steps. */
export interface IAssetCloseAgreement {
	description: IAssetCloseDescription;
	layoutDigest: Buffer;
	agreement: Buffer;
	consent(): Promise<Buffer>;
	authorize(consents: Pair<Buffer>): Promise<Buffer>;
	finalize(
		consents: Pair<Buffer>,
		authorizations: Pair<Buffer>
	): Promise<{ transaction: Transaction; finalDigest: Buffer }>;
}

/** A host's own copy of the facts. Throws when the opener's feerate is out of range. */
export function assetCloseFacts(facts: IAssetCloseBitcoin): IAssetCloseBitcoin {
	if (
		!Number.isInteger(facts.feeratePerKw) ||
		facts.feeratePerKw < ASSET_CLOSE_MIN_FEERATE ||
		facts.feeratePerKw > ASSET_CLOSE_MAX_FEERATE
	)
		throw new Error('Asset close feerate is out of range');
	return {
		...facts,
		fundingKeys: copy(facts.fundingKeys, bytes),
		fundingRoot: bytes(facts.fundingRoot),
		scripts: copy(facts.scripts, bytes)
	};
}

/** Both hosts' proposals, checked by the engine and bound to one agreement digest. */
export async function prepareAssetCloseAgreement(
	host: IAssetCloseHost,
	ctx: IAssetCloseContext,
	facts: IAssetCloseBitcoin,
	offered: Pair<Buffer>,
	network = finalNetworkOf()
): Promise<IAssetCloseAgreement> {
	fresh(ctx);
	const proposals = copy(offered, bytes);
	const description = readDescription(
		await host.describeClose(
			ctx,
			copy(proposals, bytes),
			assetCloseFacts(facts)
		)
	);
	fresh(ctx);
	checkAssetCloseDescription(description, facts);
	const layoutDigest = assetCloseLayoutDigest(
		ctx,
		facts,
		proposals,
		description,
		network
	);
	const plan = await host.prepareClose(
		ctx,
		copy(proposals, bytes),
		assetCloseFacts(facts),
		bytes(layoutDigest)
	);
	const planDigest = bytes(plan.digest);
	const check = (): void => {
		fresh(ctx);
		if (planDigest.length !== 32 || !planDigest.equals(plan.digest))
			throw new Error('Asset close plan changed after local verification');
	};
	check();
	const agreement = sha256(
		Buffer.concat([
			Buffer.from('asset-close-agreement/v1\0'),
			layoutDigest,
			planDigest
		])
	);
	return {
		description,
		layoutDigest,
		agreement,
		async consent(): Promise<Buffer> {
			check();
			const consent = bytes(await plan.consent());
			check();
			return consent;
		},
		async authorize(consents: Pair<Buffer>): Promise<Buffer> {
			check();
			const authorization = bytes(await plan.authorize(copy(consents, bytes)));
			check();
			return authorization;
		},
		async finalize(
			consents: Pair<Buffer>,
			authorizations: Pair<Buffer>
		): Promise<{ transaction: Transaction; finalDigest: Buffer }> {
			check();
			const result = await plan.finalize(
				copy(consents, bytes),
				copy(authorizations, bytes)
			);
			check();
			if (
				!layoutDigest.equals(result.layoutDigest) ||
				!Buffer.isBuffer(result.proofDigest) ||
				result.proofDigest.length !== 32
			)
				throw new Error('Asset close result differs from its layout');
			const transaction = checkTransaction(
				bytes(result.transaction),
				ctx,
				facts,
				description
			);
			return {
				transaction,
				finalDigest: sha256(
					Buffer.concat([
						Buffer.from('asset-close-final/v1\0'),
						agreement,
						transaction.getHash(),
						result.proofDigest,
						...authorizations.map((a) => sha256(a))
					])
				)
			};
		}
	};
}
export type AssetCloseAgreement = Awaited<
	ReturnType<typeof prepareAssetCloseAgreement>
>;
