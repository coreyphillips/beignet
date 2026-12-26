/**
 * #2360: a channel of the private splice profile tells its host when its
 * confirmed force close is recovered, `closeRecovered: true` in its info,
 * on the test chain (helpers/asset-payments-sponsor.ts). Each side's host
 * pays its balance outputs (`recoverOutput`) and takes every import
 * (`restoreOutputReceipt`) unless the case blocks one. Spends reach every
 * chain through the book (`mineSpend`), so both sides read one chain.
 *
 * - R1: S's own commitment, no HTLC: not set 6 deep while its payout waits
 *   for its delay, nor at the payout imported and 5 deep; set at 6 deep.
 *   The record is the commitment, under its key.
 * - R2: R's commitment, S's view (the peer's force close): S set at its
 *   payout 6 deep, not at 5; R, its own payout not yet due, not set.
 * - R3: R's commitment with an HTLC each way and one the peer takes: S's
 *   HTLC 0 taken by R's second-level success, S's HTLC 1 timed out by S,
 *   R's HTLC 2 timed out by R at the second level and swept from it. Each
 *   side set once its last spend is 6 deep and imported, not a block before.
 * - R4: a close that pays this node nothing (R's build of S's commitment
 *   matched and empty): set at the commitment 6 deep, not at 5.
 * - R5: a restart after it is set: set at the first read, before any chain
 *   pass, and still set after the next block.
 * - R6: a restart before it is set: not set at the first read; set at the
 *   payout 6 deep.
 * - R7: one import missing: not set at 6 deep and after, while the host's
 *   import throws; set at the next block once it is taken.
 * - G1 (guard, green at base): the switch off: S's payout imported and 6
 *   deep writes no record.
 * - R9: a converted era: the asset builder marks its build of an asset
 *   era's commitment after a record to asset, given the profile's rules,
 *   and not without them; the plain builder's build of a plain era (a
 *   record to plain) is never marked.
 *
 * Texts are literals.
 */
import { createHash } from 'crypto';
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import type { LightningNode } from '../../src/lightning/node/lightning-node';
import {
	finalChannelOutputClaims,
	type IFinalOutputClaim
} from '../../src/lightning/chain/final-output-claims';
import {
	assetTypePair,
	plainTypePair,
	scratch
} from './helpers/channel-type-pairs';
import {
	ASSET,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	carrierOf,
	carrierSat,
	outputOfValue
} from './helpers/asset-payments-chain';
import {
	HOST_OUTPUT,
	outpointOf,
	pay,
	sponsorWorld,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';
import {
	appendBoth,
	assetHtlcRound,
	buildConversion,
	openingParent,
	plainHtlcRound,
	recordingHost,
	type IFinalAssetSeedInput,
	type IFinalPlainSeedInput,
	type ITypeDevice
} from './helpers/channel-type-record';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

interface ICloseModule {
	markAssetCloseBuild(
		claims: IFinalOutputClaim[],
		unclaimed: readonly number[]
	): IFinalOutputClaim[];
	assetCloseBuild(
		claims: readonly IFinalOutputClaim[]
	): { unclaimed: readonly number[] } | undefined;
}

/** The change's module, reached by name: on the base it fails here. */
function closeModule(): ICloseModule {
	let mod: Partial<ICloseModule> = {};
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		mod = require('../../src/lightning/chain/asset-close-recovery');
	} catch {
		mod = {};
	}
	if (typeof mod.markAssetCloseBuild !== 'function')
		throw new Error('not implemented: markAssetCloseBuild');
	return mod as ICloseModule;
}

/** The record's key: the hash of `asset-close-recovered/<channel id>`, as a literal rule. */
const keyOf = (id: string): string =>
	createHash('sha256')
		.update('asset-close-recovered/' + id)
		.digest('hex');

/** Side i's info field, read by name. */
const recoveredOn = (node: LightningNode, channelId: Buffer): unknown =>
	(
		node.getAuxiliaryChannelInfo(channelId) as unknown as
			| { closeRecovered?: unknown }
			| undefined
	)?.closeRecovered;
const recoveredOf = (c: ISponsorWorld, i: 0 | 1): unknown =>
	recoveredOn(c.node(i), c.w.p.channelId);

/** Side i's recovered-close record, raw, if written. */
const recordOf = (c: ISponsorWorld, i: 0 | 1): string | undefined =>
	c.records(i).find((r) => r.template === keyOf(c.w.p.id))?.raw;

interface IBalanceHosts {
	/** Each side's imports, as `<parent>:<index>`, in order. */
	imports: [string[], string[]];
	/** While an outpoint is here, side i's host import of it throws. */
	blocked: [Set<string>, Set<string>];
}

/** Each side's host pays its balance outputs and takes its imports. */
function balanceHosts(c: ISponsorWorld): IBalanceHosts {
	const hosts: IBalanceHosts = {
		imports: [[], []],
		blocked: [new Set(), new Set()]
	};
	for (const i of [0, 1] as const) {
		const host = c.w.p.dualFunding[i] as Any;
		host.recoverOutput = async (ctx: Any): Promise<Transaction> => {
			const parent = ctx.parent as Transaction;
			const sweep = new Transaction();
			sweep.version = 2;
			sweep.addInput(parent.getHash(), ctx.outputIndex, ctx.delay);
			sweep.addOutput(HOST_OUTPUT, parent.outs[ctx.outputIndex].value - 400);
			sweep.setWitness(0, ctx.signSweep(sweep, [parent]));
			return sweep;
		};
		host.restoreOutputReceipt = async (
			_id: string,
			parent: string,
			index: number
		): Promise<void> => {
			const at = parent + ':' + index;
			if (hosts.blocked[i].has(at)) throw new Error('test: not imported');
			hosts.imports[i].push(at);
		};
	}
	return hosts;
}

/** Side i's balance claim on `parent`. */
function balanceOf(
	c: ISponsorWorld,
	i: 0 | 1,
	parent: Transaction
): IFinalOutputClaim {
	const own = c.claimsOf(i, parent, 10).filter((x) => x.assetBalanceOutput);
	expect(own, 'one balance claim of side ' + i).to.have.length(1);
	return own[0];
}

/** R pays S over HTLC n (carrier `carrierOf(n)`), held by S. */
async function payBack(c: ISponsorWorld, n: number): Promise<void> {
	const w = c.w;
	const inv = w.sender.node.createInvoice({
		amountMsat: 5000n,
		description: 'back ' + n,
		hold: true
	});
	w.receiver.node.sendPaymentToRoute(
		{
			hops: [
				{
					pubkey: Buffer.from(w.p.nodeIds[w.sender.side], 'hex'),
					shortChannelId: Buffer.alloc(8, 1),
					amountToForwardMsat: 5_000n,
					outgoingCltvValue: 144
				}
			]
		} as Any,
		inv.paymentHash,
		144,
		inv.paymentSecret,
		undefined,
		undefined,
		undefined,
		undefined,
		{
			assetPayment: {
				channelId: w.p.channelId,
				wireAmountMsat: carrierOf(n),
				customRecords: new Map(),
				allocations: [{ assetId: ASSET, units: 2n }]
			}
		} as Any
	);
	await w.settle();
}

describe('Routed asset payments: a recovered force close of the private splice profile (#2360)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-close-recovered-');
	let c: ISponsorWorld | undefined;
	afterEach(() => {
		c?.close();
		c = undefined;
		s.release();
	});

	it("R1. this node's force close, the units home: not set 6 deep while the payout waits, nor at the payout imported 5 deep; set at 6 deep, the record the commitment", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const hosts = balanceHosts(c);
			const S = c.S;
			const parent = c.exit(S);
			const own = balanceOf(c, S, parent);
			expect(own.relativeDelay).to.be.greaterThan(7);
			const h = await c.mine(parent);
			await c.advanceTo(h + 6);
			expect(recoveredOf(c, S), 'the commitment 6 deep').to.equal(undefined);
			await c.advanceTo(h + own.relativeDelay - 1);
			const at = outpointOf(parent, own.outputIndex);
			const sh = await c.mineSpend(S, at);
			expect(hosts.imports[S]).to.include(parent.getId() + ':' + at.index);
			await c.advanceTo(sh + 5);
			expect(recoveredOf(c, S), 'imported, 5 deep').to.equal(undefined);
			expect(recordOf(c, S)).to.equal(undefined);
			await c.advanceTo(sh + 6);
			expect(recoveredOf(c, S)).to.equal(true);
			expect(recordOf(c, S)).to.equal(parent.toHex());
			await c.advanceTo(sh + 7);
			expect(recoveredOf(c, S)).to.equal(true);
		});
	});

	it("R2. the peer's force close: set at this node's payout 6 deep, not at 5; the closer, its own payout not due, not set", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 6 });
			balanceHosts(c);
			const { S, R } = c;
			const parent = c.exit(R);
			const own = balanceOf(c, S, parent);
			expect(own.relativeDelay).to.equal(1);
			await c.mine(parent);
			const sh = await c.mineSpend(S, outpointOf(parent, own.outputIndex));
			await c.advanceTo(sh + 5);
			expect(recoveredOf(c, S), '5 deep').to.equal(undefined);
			await c.advanceTo(sh + 6);
			expect(recoveredOf(c, S)).to.equal(true);
			expect(recoveredOf(c, R), "R's own payout not due").to.equal(undefined);
		});
	});

	it("R3. an HTLC each way and one the peer takes, on R's commitment: each side set once its last spend is 6 deep and imported, not a block before", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, {
				generation: 5,
				coins: {
					S: [50_000, 50_000, 50_000],
					R: [50_000, 50_000, 50_000]
				}
			});
			const hosts = balanceHosts(c);
			const { S, R } = c;
			await payBack(c, 2);
			await pay(c, 1, true);
			c.refuseFulfils(R);
			await pay(c, 0);
			const parent = c.exit(R);
			const zero = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const one = outpointOf(parent, outputOfValue(parent, carrierSat(1)));
			const two = outpointOf(parent, outputOfValue(parent, carrierSat(2)));
			const mine = balanceOf(c, S, parent);
			const theirs = balanceOf(c, R, parent);
			const E = c.w.sender.manager
				.assetPaymentsOffered(c.w.p.channelId)!
				.htlcs.find((x) => x.id === 1n)!.cltvExpiry;
			const h = await c.mine(parent);
			await c.advanceTo(h + 1);
			// R's second-level success of HTLC 0 takes S's HTLC 0.
			await c.mineSpend(R, zero);
			await c.mineSpend(S, outpointOf(parent, mine.outputIndex));
			const success = c.spends(R, zero).slice(-1)[0];
			await c.advanceTo(c.book.tip + theirs.relativeDelay);
			await c.mineSpend(R, outpointOf(parent, theirs.outputIndex));
			await c.mineSpend(R, outpointOf(success, 0));
			expect(recoveredOf(c, S), 'S: HTLCs 1 and 2 open').to.equal(undefined);
			expect(recoveredOf(c, R), 'R: HTLC 2 open').to.equal(undefined);
			await c.advanceTo(E);
			// S times out HTLC 1; R times out HTLC 2 at the second level.
			const t1 = await c.mineSpend(S, one);
			const t2 = await c.mineSpend(R, two);
			const last = Math.max(t1, t2);
			const timeout = c.spends(R, two).slice(-1)[0];
			await c.advanceTo(last + 5);
			expect(recoveredOf(c, S), 'S: 5 deep').to.equal(undefined);
			await c.advanceTo(last + 6);
			expect(recoveredOf(c, S), 'S: 6 deep').to.equal(true);
			expect(hosts.imports[S]).to.include.members([
				parent.getId() + ':' + mine.outputIndex,
				parent.getId() + ':' + one.index
			]);
			expect(recoveredOf(c, R), "R: HTLC 2's second level unswept").to.equal(
				undefined
			);
			await c.advanceTo(t2 + theirs.relativeDelay);
			const swept = await c.mineSpend(R, outpointOf(timeout, 0));
			await c.advanceTo(swept + 5);
			expect(recoveredOf(c, R), 'R: 5 deep').to.equal(undefined);
			await c.advanceTo(swept + 6);
			expect(recoveredOf(c, R), 'R: 6 deep').to.equal(true);
			expect(hosts.imports[R]).to.include.members([
				parent.getId() + ':' + theirs.outputIndex,
				success.getId() + ':0',
				timeout.getId() + ':0'
			]);
		});
	});

	it('R4. a close that pays this node nothing: set at the commitment 6 deep, not at 5', async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			balanceHosts(c);
			const R = c.R;
			const watcher = (c.node(R) as Any).chainWatcher;
			const build = watcher.finalOutputClaims as (
				...a: unknown[]
			) => IFinalOutputClaim[];
			// R's build of S's commitment, matched, with nothing of R's.
			watcher.finalOutputClaims = (...a: unknown[]): IFinalOutputClaim[] => {
				build(...a);
				return closeModule().markAssetCloseBuild([], []);
			};
			const parent = c.exit(c.S);
			const h = await c.mine(parent);
			await c.advanceTo(h + 5);
			expect(recoveredOf(c, R), '5 deep').to.equal(undefined);
			await c.advanceTo(h + 6);
			expect(recoveredOf(c, R)).to.equal(true);
		});
	});

	it('R5. a restart after it is set: set at the first read, before any chain pass, and after the next block', async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			balanceHosts(c);
			const { S, R } = c;
			const parent = c.exit(R);
			const own = balanceOf(c, S, parent);
			await c.mine(parent);
			const sh = await c.mineSpend(S, outpointOf(parent, own.outputIndex));
			await c.advanceTo(sh + 6);
			expect(recoveredOf(c, S)).to.equal(true);
			let first: unknown = 'unread';
			await c.restart(S, {
				connect: false,
				block: false,
				onBuilt: (node): void => {
					first = recoveredOn(node, c!.w.p.channelId);
				}
			});
			expect(first, 'the first read').to.equal(true);
			expect(recoveredOf(c, S)).to.equal(true);
			await c.advanceTo(sh + 7);
			expect(recoveredOf(c, S)).to.equal(true);
		});
	});

	it('R6. a restart before it is set: not set at the first read; set at the payout 6 deep', async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			balanceHosts(c);
			const { S, R } = c;
			const parent = c.exit(R);
			const own = balanceOf(c, S, parent);
			await c.mine(parent);
			const sh = await c.mineSpend(S, outpointOf(parent, own.outputIndex));
			await c.advanceTo(sh + 3);
			let first: unknown = 'unread';
			await c.restart(S, {
				onBuilt: (node): void => {
					first = recoveredOn(node, c!.w.p.channelId);
				}
			});
			expect(first, 'the first read').to.equal(undefined);
			await c.advanceTo(sh + 5);
			expect(recoveredOf(c, S), '5 deep').to.equal(undefined);
			await c.advanceTo(sh + 6);
			expect(recoveredOf(c, S)).to.equal(true);
		});
	});

	it("R7. one import missing: not set at 6 deep and after while the host's import throws; set at the next block once taken", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
			const hosts = balanceHosts(c);
			const { S, R } = c;
			const parent = c.exit(R);
			const own = balanceOf(c, S, parent);
			const at = parent.getId() + ':' + own.outputIndex;
			hosts.blocked[S].add(at);
			await c.mine(parent);
			const sh = await c.mineSpend(S, outpointOf(parent, own.outputIndex));
			await c.advanceTo(sh + 6);
			expect(recoveredOf(c, S), '6 deep, not imported').to.equal(undefined);
			await c.advanceTo(sh + 9);
			expect(recoveredOf(c, S), '9 deep, not imported').to.equal(undefined);
			expect(hosts.imports[S]).to.not.include(at);
			hosts.blocked[S].delete(at);
			await c.advanceTo(sh + 10);
			expect(hosts.imports[S]).to.include(at);
			expect(recoveredOf(c, S)).to.equal(true);
		});
	});

	it('G1 (guard). the switch off: the payout imported and 6 deep writes no record', async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 5 });
		});
		const w = c!;
		const hosts = balanceHosts(w);
		await withPaymentsSwitchOff(async () => {
			const { S, R } = w;
			const parent = w.exit(R);
			const own = balanceOf(w, S, parent);
			await w.mine(parent);
			const sh = await w.mineSpend(S, outpointOf(parent, own.outputIndex));
			await w.advanceTo(sh + 7);
			expect(hosts.imports[S]).to.include(
				parent.getId() + ':' + own.outputIndex
			);
			expect(recordOf(w, S)).to.equal(undefined);
		});
	});
});

describe('A converted era: the build the field is read from (#2360)', function () {
	this.timeout(300000);
	const s = scratch('asset-close-recovered-era-');
	afterEach(() => s.release());
	const destination = Buffer.from('0014' + 'cd'.repeat(20), 'hex');
	const rules = { decided: (): undefined => undefined };
	const claimsOf = (
		devices: readonly ITypeDevice[],
		id: string,
		parent: Transaction,
		payments?: typeof rules
	): IFinalOutputClaim[] => {
		const { store, root } = devices[0];
		return finalChannelOutputClaims(
			{ storage: store, root },
			Buffer.from(id, 'hex'),
			parent,
			destination,
			1,
			recordingHost().host,
			undefined,
			(cid) => store.loadFinalChannelKind(cid),
			{},
			undefined,
			undefined,
			payments
		);
	};

	it("R9. after a record to asset, the asset builder marks its build of the era's commitment with the profile's rules and not without; after a record to plain, the plain era's build is never marked", async () => {
		const { assetCloseBuild } = closeModule();
		// To asset: a plain opening, its record to asset at N.
		const plain = plainTypePair(s, 0);
		const n = Number(plainHtlcRound(plain.devices, plain.id).settled);
		const toAsset = buildConversion(plain.devices, plain.id, {
			type: 'asset',
			stateNumber: n,
			parent: openingParent(plain.devices[0].store, plain.id)
		});
		appendBoth(plain.devices, toAsset);
		const era = Transaction.fromHex(
			(toAsset.inputs[1].seed as IFinalAssetSeedInput).members[0]
				.localCommitment
		);
		const marked = claimsOf(plain.devices, plain.id, era, rules);
		expect(marked.some((x) => x.assetBalanceOutput)).to.equal(true);
		expect(assetCloseBuild(marked)).to.deep.equal({ unclaimed: [] });
		expect(
			assetCloseBuild(claimsOf(plain.devices, plain.id, era)),
			'no rules'
		).to.equal(undefined);
		// To plain: an asset opening, its record to plain at N.
		const asset = await assetTypePair(s, 0);
		const m = Number((await assetHtlcRound(asset.devices, asset.id)).settled);
		const toPlain = buildConversion(asset.devices, asset.id, {
			type: 'plain',
			stateNumber: m,
			parent: openingParent(asset.devices[0].store, asset.id)
		});
		appendBoth(asset.devices, toPlain);
		const plainEra = Transaction.fromHex(
			(toPlain.inputs[1].seed as IFinalPlainSeedInput).local.tx
		);
		const built = claimsOf(asset.devices, asset.id, plainEra, rules);
		expect(built.length, 'the plain era claimed').to.be.greaterThan(0);
		expect(assetCloseBuild(built)).to.equal(undefined);
	});
});
