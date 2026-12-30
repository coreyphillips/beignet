import { Transaction } from 'bitcoinjs-lib';
import { sha256 } from '../../../src/lightning/crypto/provider';
import type {
	IAssetCloseBitcoin,
	IAssetCloseCheckBitcoin,
	IAssetCloseCheckContext,
	IAssetCloseContext,
	IAssetCloseDescription,
	IAssetCloseHost,
	IAssetCloseOutput,
	IAssetCloseReceipt
} from '../../../src/lightning/channel';

export const CLOSE_ASSET = 'a7'.repeat(32);
const SIDES = ['initiator', 'acceptor'] as const;

/** A taproot script standing for one side's asset output. */
export const assetScript = (n: number): Buffer =>
	Buffer.concat([Buffer.from('5120', 'hex'), Buffer.alloc(32, 0x50 + n)]);

/** The opener's fee: the engine's weight of these outputs at the feerate. */
export function closeFee(
	scripts: readonly Buffer[],
	feeratePerKw: number
): bigint {
	const weight =
		272 + scripts.reduce((n, script) => n + 4 * (9 + script.length), 0);
	return (BigInt(weight) * BigInt(Math.max(feeratePerKw, 1000)) + 999n) / 1000n;
}

/** The payout of a channel: each holder's units at 330 sats, the rest in bitcoin. */
export function closeDescription(
	units: readonly [bigint, bigint],
	proposals: readonly [Buffer, Buffer],
	bitcoin: IAssetCloseBitcoin
): IAssetCloseDescription {
	const outputs: IAssetCloseOutput[] = [];
	const scripts = [
		...SIDES.flatMap((_, i) => (units[i] ? [proposals[i]] : [])),
		...bitcoin.scripts.filter((_, i) => bitcoin.balances[i] > 1000n)
	];
	const fee = closeFee(scripts, bitcoin.feeratePerKw);
	// The opener also lifts an acceptor's units to the smallest output.
	const held = bitcoin.balances[1];
	const lift = units[1] && held < 330n ? 330n - held : 0n;
	for (const [i, owner] of SIDES.entries()) {
		let sats = bitcoin.balances[i] - (i ? 0n : fee + lift);
		const plain = bitcoin.balances[i] > 1000n;
		if (units[i]) {
			const carried = plain || sats < 330n ? 330n : sats;
			outputs.push({
				owner,
				kind: 'asset',
				valueSats: carried,
				descriptorHash: sha256(proposals[i]),
				units: [{ assetId: CLOSE_ASSET, units: units[i] }]
			});
			sats -= carried;
		}
		if (plain)
			outputs.push({
				owner,
				kind: 'bitcoin',
				valueSats: sats,
				descriptorHash: sha256(bitcoin.scripts[i]),
				units: []
			});
	}
	return {
		outputs,
		parentUnits: [
			{ assetId: CLOSE_ASSET, initiator: units[0], acceptor: units[1] }
		]
	};
}

/**
 * A wallet host for closes: both sides derive the same plan from the same
 * proposals. `calls` lists every member called, and a test overrides one by
 * assigning it.
 */
export class CloseHostStub implements IAssetCloseHost {
	readonly assetCloseVersion = 1 as const;
	readonly calls: string[] = [];
	readonly retained: IAssetCloseReceipt[] = [];
	readonly confirmed: (IAssetCloseReceipt & { transaction: Buffer })[] = [];
	readonly abandoned: { attempt: string; reason: string }[] = [];
	contexts: IAssetCloseContext[] = [];
	facts?: IAssetCloseBitcoin;
	/** What `proposeClose` was given. */
	proposed?: IAssetCloseBitcoin;
	/** Every close `checkClose` was asked about. */
	readonly asked: {
		ctx: IAssetCloseCheckContext;
		bitcoin: IAssetCloseCheckBitcoin;
	}[] = [];
	/** Why `checkClose` refuses, while set. */
	refusal?: string;
	/** A member's name to throw from, once. */
	fault?: string;
	/** Holds `retainClose` before it keeps, or `abandonClose` before it returns. */
	gate?: (name: 'retainClose' | 'abandonClose') => Promise<void> | undefined;
	constructor(
		private readonly n: number,
		readonly units: readonly [bigint, bigint] = [700n, 300n]
	) {}

	private called(name: string): void {
		this.calls.push(name);
		if (this.fault !== name) return;
		this.fault = undefined;
		throw new Error('host fault in ' + name);
	}

	checkClose = (
		ctx: IAssetCloseCheckContext,
		bitcoin: IAssetCloseCheckBitcoin
	): void => {
		this.asked.push({ ctx, bitcoin });
		this.called('checkClose');
		if (this.refusal !== undefined) throw new Error(this.refusal);
	};
	proposeClose: IAssetCloseHost['proposeClose'] = async (ctx, bitcoin) => {
		this.contexts.push(ctx);
		this.proposed = bitcoin;
		this.called('proposeClose');
		return assetScript(this.n);
	};
	describeClose: IAssetCloseHost['describeClose'] = async (
		_ctx,
		proposals,
		bitcoin
	) => {
		this.called('describeClose');
		this.facts = bitcoin;
		return closeDescription(this.units, proposals, bitcoin);
	};
	prepareClose: IAssetCloseHost['prepareClose'] = async (
		ctx,
		proposals,
		bitcoin,
		layoutDigest
	) => {
		this.called('prepareClose');
		const description = closeDescription(this.units, proposals, bitcoin);
		return {
			digest: sha256(layoutDigest),
			consent: async (): Promise<Buffer> => {
				this.called('consent');
				return Buffer.alloc(64, ctx.isInitiator ? 1 : 2);
			},
			authorize: async (consents): Promise<Buffer> => {
				this.called('authorize');
				if (consents[0][0] !== 1 || consents[1][0] !== 2)
					throw new Error('consents out of order');
				return Buffer.alloc(40_000, ctx.isInitiator ? 3 : 4);
			},
			finalize: async (
				_consents,
				authorizations
			): ReturnType<
				Awaited<ReturnType<IAssetCloseHost['prepareClose']>>['finalize']
			> => {
				this.called('finalize');
				const tx = new Transaction();
				tx.version = 2;
				tx.addInput(ctx.oldOutpoint.hash, ctx.oldOutpoint.index, 0xfffffffd);
				for (const o of description.outputs) {
					const i = o.owner === 'initiator' ? 0 : 1;
					tx.addOutput(
						o.kind === 'asset' ? proposals[i] : bitcoin.scripts[i],
						Number(o.valueSats)
					);
				}
				return {
					layoutDigest,
					transaction: tx.toBuffer(),
					proofDigest: sha256(Buffer.concat([...authorizations]))
				};
			}
		};
	};
	retainClose = async (receipt: IAssetCloseReceipt): Promise<void> => {
		this.called('retainClose');
		await this.gate?.('retainClose');
		this.retained.push(receipt);
	};
	confirmClose: IAssetCloseHost['confirmClose'] = async (receipt) => {
		this.called('confirmClose');
		this.confirmed.push(receipt);
	};
	abandonClose: IAssetCloseHost['abandonClose'] = (ctx, reason) => {
		this.called('abandonClose');
		this.abandoned.push({ attempt: ctx.attempt.toString('hex'), reason });
		return this.gate?.('abandonClose');
	};
}
