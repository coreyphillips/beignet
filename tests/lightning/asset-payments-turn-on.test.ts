/**
 * #2187 Step 6d, contract section 11 with v1.1: the switch turned on
 * (section 4), the wallet host's duty for bit 465 (section 5 with v1.1
 * NIT-7) and a channel whose reads fail from its first read after a
 * restart (3.5).
 *
 * - T1: the switch is on by default, no package barrel exports it,
 *   `surfaces` ends with `assetSplicePayments:v1` and `declared` names
 *   `assetConversion:v1` alone, both frozen.
 * - T2 (5, 6): with the switch on, a host complete for payments but for
 *   `retireHtlcPayout` advertises neither 464 nor 465, and its node logs
 *   `asset_payments_not_advertised` once at construction, naming the
 *   missing members; with a no-op `retireHtlcPayout`, 465 and no log; a
 *   host that declares no version logs nothing.
 * - T3 (5): R's decided HTLC committed, its fulfil refused by S's host,
 *   then R restarted with `retireHtlcPayout` deleted from its host: R no
 *   longer advertises 465, and still exits at E - 18 and builds the claim
 *   by decision with the preimage (the arms read the version, not the
 *   host's completeness).
 * - G4 (guard, red at base with the switch on; control: the version 1
 *   node beside it): switch on, a host with no version: LN's
 *   `profileHoldDecided` and `settleAssetSet` answer as with the switch
 *   off (a COMPLETED hold reads undecided, and a part with no `Channel`
 *   whose admission throws is thrown); with version 1 both read the
 *   profile's way.
 * - G5 (guard, diff review SHOULD-1; control: the version 1 host): switch
 *   on, a host with no version: the start's delivery
 *   (`deliverAssetSpliceUpdates`) reads no openings list, and a list that
 *   throws is not reached, as with the switch off; with version 1 it reads
 *   the list once.
 * - F1 (6, pin, green at base; control: the good read before the
 *   restart): after a restart R's journal read throws at every read: the
 *   status's `needed` reads the floor, 0, where the good read counted the
 *   decided HTLC, and the count's fault is reported once; S's commitment
 *   mined, R's watcher reports the same journal fault at the block and
 *   builds no claim of the channel.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { createHash } from 'crypto';
import { Transaction } from 'bitcoinjs-lib';
import * as lightning from '../../src/lightning';
import * as channelBarrel from '../../src/lightning/channel';
import * as root from '../../src';
import { AUXILIARY_CHANNELS_API } from '../../src/lightning/channel/auxiliary-api';
import type { IAuxiliaryDualFunding } from '../../src/lightning/channel/asset-opening-provider';
import { LightningNode } from '../../src/lightning/node/lightning-node';
import {
	PaymentDirection,
	PaymentStatus,
	type IPaymentInfo
} from '../../src/lightning/node/types';
import {
	completeRecoveryHost,
	finalTestNode
} from './helpers/asset-conversion-node';
import { scratch } from './helpers/channel-type-pairs';
import {
	paymentsSwitch,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import {
	internals,
	payInvoice,
	profileNodePair,
	type IProfileNodePair
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	carrierOf,
	carrierSat,
	claimsOfNode,
	outputOfValue,
	refuseFulfilsOf
} from './helpers/asset-payments-chain';
import {
	outpointOf,
	pay,
	sponsorWorld,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';
import { NOT_ADVERTISED } from './helpers/asset-payments-drain';

const T3_UNCOUNTED = 'Sponsor coins could not be counted: ';
const JOURNAL_FAULT = 'test: the journal read fails';

/** The recovery host with the payments declaration and pre-check, less `omit`. */
const host = (
	omit: readonly string[] = [],
	extra: Record<string, unknown> = {}
): IAuxiliaryDualFunding => {
	const h: Record<string, unknown> = {
		...completeRecoveryHost(),
		assetSplicePaymentsVersion: 1,
		checkAssetUpdate: (): void => undefined,
		...extra
	};
	for (const key of omit) delete h[key];
	return h as unknown as IAuxiliaryDualFunding;
};
const valued = { valueIncomingHtlc: (): undefined => undefined };
const retiring = { retireHtlcPayout: (): void => undefined };

interface ILogged {
	category: string;
	data: Record<string, unknown>;
}

/**
 * A stub node of `generation` over host `h`: its bits 464 and 465 and the
 * `asset_payments_not_advertised` logs its construction made.
 */
function built(
	generation: 5 | 6,
	h: IAuxiliaryDualFunding,
	auxiliary: object = valued
): { bits: [boolean, boolean]; logs: ILogged[] } {
	const proto = LightningNode.prototype as unknown as {
		emitStructuredLog(c: string, a: string, d: Record<string, unknown>): void;
	};
	const was = proto.emitStructuredLog;
	const logs: ILogged[] = [];
	proto.emitStructuredLog = function (
		this: unknown,
		category: string,
		action: string,
		data: Record<string, unknown>
	): void {
		if (action === NOT_ADVERTISED) logs.push({ category, data });
		was.call(this, category, action, data);
	};
	let n: ReturnType<typeof finalTestNode>;
	try {
		n = finalTestNode(generation, { host: h, auxiliary: { ...auxiliary } });
	} finally {
		proto.emitStructuredLog = was;
	}
	try {
		const flags = n.node.getLocalFeatures();
		return { bits: [flags.hasBit(464), flags.hasBit(465)], logs };
	} finally {
		n.close();
	}
}

/** LN's privates G4 reads. */
interface IGateInternals {
	payments: Map<string, IPaymentInfo>;
	profileHoldDecided(hashHex: string): boolean;
	settleAssetSet(hash: Buffer, preimage: Buffer, pending: unknown): void;
	assetSetNotSettled: unknown;
	commitMutations: unknown;
}

/**
 * G4's two reads on a stub node over host `h`: whether a COMPLETED hash
 * reads decided, and what settling a one-part set whose part has no
 * `Channel` and whose admission throws does ("threw <text>" or
 * "returned").
 */
function gates(h: IAuxiliaryDualFunding): { decided: boolean; set: string } {
	const n = finalTestNode(6, { host: h, auxiliary: { ...valued } });
	try {
		const node = n.node as unknown as IGateInternals;
		const preimage = Buffer.alloc(32, 0x47);
		const hash = createHash('sha256').update(preimage).digest();
		const hashHex = hash.toString('hex');
		const record: IPaymentInfo = {
			paymentHash: hash,
			amountMsat: 5000n,
			status: PaymentStatus.PENDING,
			direction: PaymentDirection.INCOMING,
			createdAt: Date.now()
		} as IPaymentInfo;
		node.payments.set(hashHex, { ...record, status: PaymentStatus.COMPLETED });
		const decided = node.profileHoldDecided(hashHex);
		node.payments.set(hashHex, record);
		node.assetSetNotSettled = (): undefined => undefined;
		node.commitMutations = (): boolean => true;
		const m = n.node.getChannelManager() as unknown as Record<string, unknown>;
		m.fulfillHtlc = (): never => {
			throw new Error('test: the admission throws');
		};
		let set: string;
		try {
			node.settleAssetSet(hash, preimage, {
				totalMsat: 5000n,
				createdAt: Date.now(),
				receivedParts: [
					{
						partIndex: 0,
						channelId: Buffer.alloc(32, 0x71),
						htlcId: 0n,
						amountMsat: 5000n,
						htlcAmountMsat: 5000n,
						status: PaymentStatus.PENDING
					}
				]
			});
			set = 'returned';
		} catch (e) {
			set = 'threw ' + (e as Error).message;
		}
		return { decided, set };
	} finally {
		n.close();
	}
}

/** The node's own claims of the channel on `parent`, as probe 6-1 reads them. */
const htlcClaim = (
	w: IProfileNodePair,
	parent: Transaction,
	n: number
): ReturnType<typeof claimsOfNode> =>
	claimsOfNode(w.receiver.node, w.p.channelId, parent, 1).filter(
		(c) => parent.outs[c.outputIndex].value === carrierSat(n)
	);

describe('Routed asset payments: the switch turned on, the host duty for bit 465 and a channel unreadable after a restart (#2187 Step 6d, section 11 with v1.1, T1 to T3, G4, G5, F1)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-turn-on-');
	let w: IProfileNodePair | undefined;
	let c: ISponsorWorld | undefined;
	afterEach(() => {
		w?.close();
		w = undefined;
		c?.close();
		c = undefined;
		s.release();
	});

	it('T1. the switch is on, no package barrel exports it, surfaces ends with assetSplicePayments:v1 and declared names assetConversion:v1 alone, both frozen', () => {
		expect(paymentsSwitch().enabled, 'the switch, by default').to.equal(true);
		for (const [name, barrel] of [
			['beignet', root],
			['beignet/lightning', lightning],
			['the channel barrel', channelBarrel]
		] as const)
			expect(Object.keys(barrel), name).to.not.include('assetSplicePayments');
		const surfaces = [...AUXILIARY_CHANNELS_API.surfaces] as string[];
		expect(surfaces.slice(-2)).to.deep.equal([
			'assetSpliceRecovery:v1',
			'assetSplicePayments:v1'
		]);
		expect(
			surfaces.filter((x) => x === 'assetSplicePayments:v1'),
			'listed once'
		).to.have.length(1);
		expect([...AUXILIARY_CHANNELS_API.declared]).to.deep.equal([
			'assetConversion:v1'
		]);
		expect(Object.isFrozen(AUXILIARY_CHANNELS_API.surfaces)).to.equal(true);
		expect(Object.isFrozen(AUXILIARY_CHANNELS_API.declared)).to.equal(true);
	});

	for (const g of [5, 6] as const)
		it(`T2 (${g}). a host without retireHtlcPayout advertises neither 464 nor 465 and logs asset_payments_not_advertised once, naming it; with it, 465 and no log; no version, no log`, async () => {
			await withPaymentsSwitch(() => {
				const without = built(g, host());
				expect(without.bits, 'without retireHtlcPayout').to.deep.equal([
					false,
					false
				]);
				expect(without.logs).to.deep.equal([
					{ category: 'channel', data: { missing: ['retireHtlcPayout'] } }
				]);
				const complete = built(g, host([], retiring));
				expect(complete.bits, 'with retireHtlcPayout').to.deep.equal([
					false,
					true
				]);
				expect(complete.logs, 'a complete host logs nothing').to.deep.equal([]);
				const none = built(g, host(['assetSplicePaymentsVersion']));
				expect(none.bits, 'no version').to.deep.equal([false, false]);
				expect(none.logs, 'no version logs nothing').to.deep.equal([]);
				// The members are named in order.
				const two = built(g, host(['checkAssetUpdate']), {});
				expect(two.logs).to.deep.equal([
					{
						category: 'channel',
						data: {
							missing: [
								'checkAssetUpdate',
								'valueIncomingHtlc',
								'retireHtlcPayout'
							]
						}
					}
				]);
			});
		});

	it("T3 (5). R's decided HTLC committed, then R restarted with retireHtlcPayout deleted: no 465, and R still exits at E - 18 and claims by decision with the preimage", async () => {
		await withPaymentsSwitch(async () => {
			w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			refuseFulfilsOf(w, R);
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5000n,
				description: 'turn-on t3'
			});
			payInvoice(w, inv, { wireAmountMsat: carrierOf(1) });
			await w.settle();
			expect(w.receiver.node.getPayment(inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			const E = w.sender.manager
				.assetPaymentsOffered(w.p.channelId)!
				.htlcs.find((h) => h.id === 0n)!.cltvExpiry;
			const preimage = internals(w.receiver.node).preimages.get(
				inv.paymentHash.toString('hex')
			)!;
			delete (w.p.dualFunding[R] as unknown as Record<string, unknown>)
				.retireHtlcPayout;
			await w.restart(R);
			expect(
				w.receiver.node.getLocalFeatures().hasBit(465),
				'465 after the restart without the member'
			).to.equal(false);
			const exitOf = (): Buffer | undefined =>
				w!.p.stores[R].loadFinalDaemonOpening(w!.p.id)?.exitToBroadcast;
			await w.jump(E - 19);
			expect(exitOf(), 'no exit at E - 19').to.equal(undefined);
			await w.jump(E - 18);
			const exit = exitOf();
			expect(exit, "R's exit at E - 18").to.not.equal(undefined);
			const claims = htlcClaim(w, Transaction.fromBuffer(exit!), 1);
			expect(claims).to.have.length(1);
			expect(
				claims[0].tx?.ins[0].witness.some((x) => x.equals(preimage)),
				'the claim by decision carries the preimage'
			).to.equal(true);
		});
	});

	it('G4 (guard, red at base with the switch on; control: the version 1 node). switch on, a host with no version: a COMPLETED hash reads undecided and a part with no Channel whose admission throws is thrown, as with the switch off; with version 1 the profile reading', async () => {
		const noVersion = host(['assetSplicePaymentsVersion']);
		const off = await withPaymentsSwitchOff(() => gates(noVersion));
		expect(off, 'the switch off').to.deep.equal({
			decided: false,
			set: 'threw test: the admission throws'
		});
		await withPaymentsSwitch(() => {
			expect(gates(noVersion), 'switch on, no version').to.deep.equal(off);
			const profile = gates(host());
			expect(profile, 'switch on, version 1').to.deep.equal({
				decided: true,
				set: 'returned'
			});
		});
	});

	it("G5 (guard, diff review SHOULD-1; control: the version 1 host). switch on, a host with no version: the start's delivery reads no opening list and a throwing list does not reach it, as with the switch off", async () => {
		w = await profileNodePair(s, { generation: 5 });
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const m = w.receiver.manager as any;
		const store = m.config.finalOpening.storage;
		const real = store.loadFinalDaemonOpenings.bind(store);
		let reads = 0;
		let throwing = false;
		store.loadFinalDaemonOpenings = (...a: unknown[]): unknown => {
			reads++;
			if (throwing) throw new Error('test: the list cannot be read');
			return real(...a);
		};
		const run = (): string => {
			reads = 0;
			try {
				m.deliverAssetSpliceUpdates();
				return 'returned, reads ' + reads;
			} catch (e) {
				return 'threw ' + (e as Error).message + ', reads ' + reads;
			}
		};
		expect(run(), 'version 1, the control').to.equal('returned, reads 1');
		delete m.config.auxiliaryChannels.dualFunding.assetSplicePaymentsVersion;
		const off = await withPaymentsSwitchOff((): string => run());
		expect(off, 'the switch off').to.equal('returned, reads 0');
		expect(run(), 'switch on, no version').to.equal(off);
		throwing = true;
		expect(run(), 'switch on, no version, a throwing list').to.equal(off);
	});

	it("F1 (6, pin, green at base; control: the good read before the restart). R's journal read throws at every read after a restart: needed reads the floor, 0, and the fault is reported once; S's commitment mined, R's watcher reports the same fault and builds no claim", async () => {
		await withPaymentsSwitch(async () => {
			c = await sponsorWorld(s, { generation: 6, coins: { R: [50_000] } });
			const R = c.R;
			c.refuseFulfils(R);
			await pay(c, 0);
			const status = (): { needed: number } =>
				(
					c!.node(R) as unknown as {
						getFinalSponsorStatus(): { needed: number };
					}
				).getFinalSponsorStatus();
			const good = status().needed;
			expect(good, 'the good read counts the decided HTLC').to.be.above(0);
			const parent = c.exit(c.S);
			const at = outpointOf(parent, outputOfValue(parent, carrierSat(0)));
			const store = c.store(R) as unknown as Record<string, unknown>;
			const id = c.w.p.id;
			// The restart's first count runs before the pair's own listener is
			// attached, so the case listens from the construction on.
			const errors: string[] = [];
			await c.restart(R, {
				connect: false,
				onBuilt: (node): void => {
					node.on('node:error', (e: { code?: string; message?: string }) =>
						errors.push(`${String(e.code)} ${String(e.message)}`)
					);
					const read = (
						store.readAssetSpliceJournal as (...a: unknown[]) => unknown
					).bind(c!.store(R));
					store.readAssetSpliceJournal = (...a: unknown[]): unknown => {
						if (a[0] === id) throw new Error(JOURNAL_FAULT);
						return read(...a);
					};
				}
			});
			try {
				expect(status().needed, 'the floor').to.equal(0);
				expect(status().needed, 'read again').to.equal(0);
				const after = (): string[] => errors;
				const counted = (): string[] =>
					after().filter((x) => x.includes(T3_UNCOUNTED));
				expect(counted(), 'the count fault, once').to.deep.equal([
					'CHANNEL_ERROR ' + T3_UNCOUNTED + JOURNAL_FAULT
				]);
				await c.mine(parent);
				await c.advanceTo(c.w.tip() + 1);
				// The watcher reads the journal at its start too, so here the
				// same fault reaches the host as its start's.
				const watcherLines = after().filter((x) =>
					x.startsWith('CHAIN_WATCHER')
				);
				expect(
					watcherLines.length > 0 &&
						watcherLines.every((x) => x.endsWith(' ' + JOURNAL_FAULT)),
					"the watcher's fault: " + JSON.stringify(watcherLines)
				).to.equal(true);
				expect(
					() => claimsOfNode(c!.node(R), c!.w.p.channelId, parent, 10),
					"the builder on S's mined commitment"
				).to.throw(JOURNAL_FAULT);
				expect(c.spends(R, at), 'no claim').to.deep.equal([]);
				expect(c.host[R].contexts, 'the host never asked').to.deep.equal([]);
				expect(counted(), 'still once').to.have.length(1);
			} finally {
				delete store.readAssetSpliceJournal;
			}
		});
	});
});
