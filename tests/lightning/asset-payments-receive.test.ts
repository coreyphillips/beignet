/**
 * #2187 Step 4b, contract section 18 with v1.1: receives of one HTLC over
 * an asset channel of the private splice profile, node to node
 * (helpers/asset-payments-node.ts, `profileNodePair`), and the final hop's
 * refusals and MUST 2 within a pass in 4a's node world, the peer's manager
 * adding (`peerAdd`).
 *
 * - G2 guard (green at base; control: F1): with the switch off, the node's
 *   start, a block and createInvoice read the asset journal as often as at
 *   the base (1, 1, 2 and 6), and a reconnect after the restart emits no
 *   channel:restore-ready for the profile's id.
 * - G3: both new manager reads answer undefined and read nothing with the
 *   switch off, and with the switch on and a host without the version.
 * - F1 (5, 6): one HTLC to an invoice, node to node.
 * - F2: the refusals, each read back at the peer manager. An onion that
 *   does not peel is failed malformed with its own code: onionOf(3)'s
 *   version byte is not 0 (invalid_onion_version), and a sound onion with
 *   a broken HMAC gives invalid_onion_hmac.
 * - F3: a peer add of the profile with no allocations is failed back
 *   unasked (v1.1 SHOULD-4, Q7).
 * - F4: the decision's write fails once (Q3): asked twice, settled once.
 * - F5: the fulfil's admission refused once after the decision (Q4).
 * - K2: MUST 2 within one pass.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log (the
 * worker's mutants-<head>.log names each).
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import {
	ASSET,
	hashOf,
	onionOf,
	readIntent,
	recordOf,
	withPaymentsSwitch,
	withPaymentsSwitchOff
} from './helpers/asset-payments-round';
import { outboxOf, changeText } from './helpers/asset-payments-outbox';
import {
	deliveriesOf,
	deliveryEvents,
	deliveryRecordsOf
} from './helpers/asset-payments-delivery';
import {
	internals,
	nodeOnion,
	payInvoice,
	peerAdd,
	profileNodePair,
	profileNodeWorld,
	receivedOf,
	receivingOf,
	recordLogs,
	type ILogged,
	type IProfileNodePair,
	type IProfileNodeWorld
} from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { JOURNAL_READS } from './helpers/journal-reads';
import { sha256 } from '../../src/lightning/crypto/provider';
import { computeSharedSecrets } from '../../src/lightning/onion/sphinx-crypto';
import { decryptFailureMessage } from '../../src/lightning/onion/failures';
import type { ChannelResult } from '../../src/lightning/channel/types';
import type { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import type { IPaymentInfo } from '../../src/lightning/node/types';

const Q3 = "Could not record an asset payment's settlement before its fulfil";
const Q4 = 'asset_fulfill_not_admitted';
const Q6 = 'asset channel receive settlement';
const Q7 =
	'an HTLC of a channel of the private splice profile carries allocations';
const T12 = 'Asset update delivery failed: ';
const NEVER_FORWARDED = 'an HTLC of an asset channel is never forwarded';
const INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS = 0x4000 | 15;
const TEMPORARY_CHANNEL_FAILURE = 0x1000 | 7;
const INVALID_ONION_VERSION = 0x8000 | 0x4000 | 4;
const INVALID_ONION_HMAC = 0x8000 | 0x4000 | 5;
const ASSET_B = '4d'.repeat(32);
const TWO = [
	{ assetId: ASSET, units: 7n },
	{ assetId: ASSET_B, units: 2n }
];
/** The session key peerAdd builds its onions with. */
const SESSION = Buffer.alloc(32, 0x42);

const json = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		typeof x === 'bigint'
			? String(x)
			: x && x.type === 'Buffer'
			? 'buf:' + Buffer.from(x.data).toString('hex')
			: x
	);
const hex8 = (b: Buffer): string => b.toString('hex').slice(0, 8);

/** Count a store's calls of `method` while `f` runs. */
async function callsOf(
	store: SqliteStorage,
	methods: string[],
	f: () => unknown
): Promise<number> {
	const own = store as unknown as Record<string, unknown>;
	let n = 0;
	const kept = methods.map((name): [string, boolean, unknown] => [
		name,
		Object.prototype.hasOwnProperty.call(own, name),
		own[name]
	]);
	for (const [name, , before] of kept) {
		const call = (before as (...a: unknown[]) => unknown).bind(store);
		own[name] = (...a: unknown[]): unknown => {
			n++;
			return call(...a);
		};
	}
	try {
		await f();
	} finally {
		for (const [name, has, before] of kept)
			if (has) own[name] = before;
			else delete own[name];
	}
	return n;
}
const JOURNAL = [...JOURNAL_READS];
/**
 * G2's journal reads at the base, measured on f2670a82 with this file's
 * world: the restart, a block at the tip, the next block and
 * createInvoice, settled.
 */
const G2_BASE_READS = 10;

/** The payment of `hash` on a node, in memory. */
const paymentOf = (
	node: IProfileNodePair['receiver']['node'],
	hash: Buffer
): IPaymentInfo | undefined =>
	internals(node).payments.get(hash.toString('hex'));

/**
 * Each outbox record a store appends, decoded, with the stored record of
 * `hash` read at that moment.
 */
function outboxAppends(
	store: SqliteStorage,
	id: string,
	initiator: boolean,
	hash: Buffer
): { changes: string[]; stored?: IPaymentInfo }[] {
	const into: { changes: string[]; stored?: IPaymentInfo }[] = [];
	const own = store as unknown as {
		appendAssetSpliceEvent(...a: unknown[]): unknown;
	};
	const append = own.appendAssetSpliceEvent.bind(store);
	own.appendAssetSpliceEvent = (...a: unknown[]): unknown => {
		const record = a[2] as { kind?: string; bytes?: string };
		if (a[0] === id && record?.kind === 'asset-update-outbox')
			into.push({
				changes: readIntent(
					id,
					initiator,
					Buffer.from(record.bytes!, 'hex')
				).changes.map(changeText),
				stored: store.loadPayment(hash.toString('hex')) ?? undefined
			});
		return append(...a);
	};
	return into;
}

/** The failures the peer manager is delivered, decrypted under peerAdd's session key. */
function peerFailures(w: IProfileNodeWorld): string[] {
	const into: string[] = [];
	const nodeKey = Buffer.from(w.p.nodeIds[w.N], 'hex');
	(
		w.peer as unknown as {
			on(e: string, f: (...a: unknown[]) => void): void;
		}
	).on('htlc:failed', (_c, id, reason, code): void => {
		if (code !== undefined) {
			into.push(
				`malformed ${String(id)} ${hex8(reason as Buffer)} ${String(code)}`
			);
			return;
		}
		const secrets = computeSharedSecrets(SESSION, [
			nodeKey,
			Buffer.from(w.p.nodeIds[w.P], 'hex')
		]).sharedSecrets;
		const read = decryptFailureMessage(secrets, reason as Buffer);
		into.push(
			`failed ${String(id)} ${String(read?.originIndex)} ${String(
				read?.failure.failureCode
			)}`
		);
	});
	return into;
}

describe('Routed asset payments: receives of one HTLC (#2187 Step 4b, section 18 with v1.1, G2 guard, G3, F1 to F5 and K2)', function () {
	this.timeout(60000);
	withAssetOpens();
	const s = scratch('asset-payments-receive-');
	afterEach(() => s.release());

	it('G2 guard (green at base; control: F1). with the switch off, a restart, a block at the tip, the next block and createInvoice read the journal as at the base, and no channel:restore-ready comes for the profile at the reconnect', async () => {
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// builds its world with the switch off itself, as at the base.
		await withPaymentsSwitchOff(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			const ready: string[] = [];
			const reads = await callsOf(w.receiver.store, JOURNAL, async () => {
				await w.restart(R, { connect: false, block: false });
				w.receiver.manager.on('channel:restore-ready', (id: Buffer) =>
					ready.push(id.toString('hex'))
				);
				w.align(R);
				await w.block();
				w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'g2'
				});
				await w.settle();
			});
			expect(reads).to.equal(G2_BASE_READS);
			await w.reconnect();
			await w.block();
			expect(ready).to.deep.equal([]);
			w.close();
		});
	});

	it('G3. with the switch off, and with it on and a host without the version, assetPaymentsReceivedHtlc and assetPaymentsReceiving answer undefined and read nothing', async () => {
		// #2187 Step 6d (4.3): the switch is on by default, so the guard
		// builds its world with the switch off itself, as at the base.
		await withPaymentsSwitchOff(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const m = w.receiver.manager;
			const store = w.receiver.store;
			const both = [...JOURNAL, 'loadFinalDaemonOpening'];
			const answers: unknown[] = [];
			const read = (): Promise<number> =>
				callsOf(store, both, () => {
					answers.push(receivedOf(m, w.p.channelId, 0n));
					answers.push(receivingOf(m, w.p.channelId));
				});
			expect(await read()).to.equal(0);
			const host = w.p.dualFunding[w.receiver.side] as unknown as Record<
				string,
				unknown
			>;
			await withPaymentsSwitch(async () => {
				const version = host.assetSplicePaymentsVersion;
				delete host.assetSplicePaymentsVersion;
				try {
					expect(await read()).to.equal(0);
				} finally {
					host.assetSplicePaymentsVersion = version;
				}
				expect(answers).to.deep.equal([
					undefined,
					undefined,
					undefined,
					undefined
				]);
				// The control: with both, the reads are made.
				expect(await read()).to.be.greaterThan(0);
				expect(answers[4]).to.equal(undefined);
				const receiving = answers[5] as {
					now: boolean;
					later: boolean;
					maxHtlcs: number;
				};
				// The pair took no payments pair at its connect, with the switch
				// off then: neither now nor later.
				expect(receiving).to.deep.equal({
					now: false,
					later: false,
					maxHtlcs: 20
				});
			});
			w.close();
		});
	});

	for (const gen of [5, 6] as const)
		it(`F1 (${gen}). one HTLC of two issuances and a 100-byte record to an invoice: the host asked once with the profile's context, the record COMPLETED on disk when the fulfil is appended, both sides COMPLETED with their outcomes`, async () => {
			await withPaymentsSwitch(async () => {
				const w = await profileNodePair(s, { generation: gen });
				const S = w.sender.side;
				const R = w.receiver.side;
				const inv = w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'f1'
				});
				const appends = outboxAppends(
					w.receiver.store,
					w.p.id,
					w.receiver.store.loadFinalOpening(w.p.id)!.isInitiator,
					inv.paymentHash
				);
				expect(
					payInvoice(w, inv, { allocations: TWO, hostRecord: recordOf(1, 100) })
						.status
				).to.equal('PENDING');
				await w.settle();
				await w.settle();
				// The host, once, with the profile's context.
				expect(w.asked[R].length).to.equal(1);
				const c = w.asked[R][0];
				expect('state' in c).to.equal(false);
				expect(json(c.allocations)).to.equal(json(TWO));
				expect((c.hostRecord as Buffer).equals(recordOf(1, 100))).to.equal(
					true
				);
				expect(c.customRecords).to.be.instanceOf(Map);
				expect((c.customRecords as Map<unknown, unknown>).size).to.equal(0);
				expect([c.auxiliaryAmount, c.isFinalHop, c.htlcId]).to.deep.equal([
					9n,
					true,
					0n
				]);
				expect(c.wireAmountMsat).to.equal(1_000_000n);
				// The decision before the fulfil, on disk (section 3, v1.1 SHOULD-7).
				const preimage = internals(w.receiver.node).preimages.get(
					inv.paymentHash.toString('hex')
				)!;
				expect(appends.map((a) => a.changes)).to.deep.equal([['fulfill 0']]);
				const stored = appends[0].stored!;
				expect([
					stored.status,
					stored.settledHtlcs,
					stored.auxiliary,
					stored.unresolved,
					stored.preimage?.equals(preimage)
				]).to.deep.equal(['COMPLETED', [w.p.id + ':0'], true, undefined, true]);
				// Both sides.
				expect(paymentOf(w.receiver.node, inv.paymentHash)?.status).to.equal(
					'COMPLETED'
				);
				expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
					'COMPLETED'
				);
				expect(w.received[R]).to.deep.equal([hex8(inv.paymentHash)]);
				const outcome = (o: Record<string, unknown>): string =>
					`${String(o.direction)} ${String(o.outcome)} ${json(o.allocations)}`;
				expect(w.outcomes[S].map(outcome)).to.deep.equal([
					`OFFERED fulfilled ${json(TWO)}`
				]);
				expect(w.outcomes[R].map(outcome)).to.deep.equal([
					`RECEIVED fulfilled ${json(TWO)}`
				]);
				w.close();
			});
		});

	it('F2. the refusals go through the outbox and reach the peer: an unknown hash and a host that throws (incorrect_or_unknown_payment_details under the secret), a non-final onion (temporary_channel_failure, never forwarded) and an onion that does not peel (malformed, sha256 of the onion: invalid_onion_version for onionOf(3), invalid_onion_hmac for a broken HMAC)', async () => {
		await withPaymentsSwitch(async () => {
			const hostThrows = { value: false };
			const asked: Record<string, unknown>[] = [];
			const w = await profileNodeWorld(s, {
				generation: 5,
				verifyAtBuild: true,
				auxiliary: {
					valueIncomingHtlc: (c: Record<string, unknown>): unknown => {
						asked.push(c);
						if (hostThrows.value) throw new Error('the host refuses');
						return (c.hopPayload as { amountToForwardMsat: bigint })
							.amountToForwardMsat;
					}
				}
			});
			const logs: ILogged[] = [];
			recordLogs(w.node, logs);
			const failures = peerFailures(w);
			const invs = [1, 2, 3].map((n) =>
				w.node.createInvoice({ amountMsat: 5_000n, description: 'f2 ' + n })
			);
			const added: ChannelResult[] = [];
			// An unknown hash.
			added.push(peerAdd(w, { hash: hashOf(50), secret: Buffer.alloc(32, 9) }));
			await w.settle();
			// A host that throws.
			hostThrows.value = true;
			added.push(
				peerAdd(w, { hash: invs[0].paymentHash, secret: invs[0].paymentSecret })
			);
			await w.settle();
			hostThrows.value = false;
			// A non-final onion.
			added.push(
				peerAdd(w, {
					hash: invs[1].paymentHash,
					secret: invs[1].paymentSecret,
					nextHop: Buffer.from(w.p.nodeIds[w.P], 'hex')
				})
			);
			await w.settle();
			// Onions that do not peel: onionOf(3), whose version byte is not 0,
			// and a sound onion whose HMAC is broken.
			added.push(peerAdd(w, { hash: invs[2].paymentHash, onion: onionOf(3) }));
			await w.settle();
			const broken = nodeOnion(w, {
				hash: invs[2].paymentHash,
				secret: invs[2].paymentSecret
			});
			broken[broken.length - 1] ^= 1;
			added.push(peerAdd(w, { hash: invs[2].paymentHash, onion: broken }));
			await w.settle();
			await w.settle();
			expect(added.map((r) => r.ok)).to.deep.equal([
				true,
				true,
				true,
				true,
				true
			]);
			expect(failures).to.deep.equal([
				`failed 0 0 ${INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS}`,
				`failed 1 0 ${INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS}`,
				`failed 2 0 ${TEMPORARY_CHANNEL_FAILURE}`,
				`malformed 3 ${hex8(sha256(onionOf(3)))} ${INVALID_ONION_VERSION}`,
				`malformed 4 ${hex8(sha256(broken))} ${INVALID_ONION_HMAC}`
			]);
			expect(
				logs
					.filter((l) => l.action === 'refused_by_asset_provider')
					.map((l) => String(l.data.reason))
			).to.deep.equal(['the host refuses', NEVER_FORWARDED]);
			// Asked for the unknown hash and the throwing host only.
			expect(asked.map((c) => String(c.htlcId))).to.deep.equal(['0', '1']);
			for (const inv of invs)
				expect(paymentOf(w.node, inv.paymentHash)?.status).to.equal('PENDING');
			w.close();
		});
	});

	it('F3. a peer add of the profile with no allocations is failed back temporary_channel_failure before the host is asked, with Q7 as the reason', async () => {
		await withPaymentsSwitch(async () => {
			const asked: Record<string, unknown>[] = [];
			const w = await profileNodeWorld(s, {
				generation: 5,
				verifyAtBuild: true,
				auxiliary: {
					valueIncomingHtlc: (c: Record<string, unknown>): bigint => {
						asked.push(c);
						return 900n;
					}
				}
			});
			const logs: ILogged[] = [];
			recordLogs(w.node, logs);
			const failures = peerFailures(w);
			const inv = w.node.createInvoice({ amountMsat: 900n, description: 'f3' });
			expect(
				peerAdd(w, {
					hash: inv.paymentHash,
					secret: inv.paymentSecret,
					amountMsat: 900n,
					allocations: []
				}).ok
			).to.equal(true);
			await w.settle();
			await w.settle();
			expect(asked).to.deep.equal([]);
			expect(failures).to.deep.equal([
				`failed 0 0 ${TEMPORARY_CHANNEL_FAILURE}`
			]);
			expect(
				logs
					.filter((l) => l.action === 'refused_by_asset_provider')
					.map((l) => [l.data.reason, l.data.finalHop])
			).to.deep.equal([[Q7, true]]);
			expect(paymentOf(w.node, inv.paymentHash)?.status).to.equal('PENDING');
			w.close();
		});
	});

	it('F4. the decision does not commit once: Q3 reported as T12, nothing in the outbox, the record PENDING on disk and in memory, the delivery unacked; the next block delivers it again, asked twice and settled once', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			const node = internals(w.receiver.node);
			const commit = node.commitMutations.bind(w.receiver.node);
			let refuse = 1;
			const labels: string[] = [];
			node.commitMutations = (label, mutations, criticality): boolean => {
				labels.push(label);
				if (label === Q6 && refuse-- > 0) return false;
				return commit(label, mutations, criticality);
			};
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'f4'
			});
			const hex = inv.paymentHash.toString('hex');
			expect(payInvoice(w, inv).status).to.equal('PENDING');
			await w.settle();
			expect(w.managerErrors[R]).to.deep.equal([`Error: ${T12}${Q3}`]);
			expect(outboxOf(w.receiver.store, w.p.id).resolutions).to.deep.equal([]);
			expect(w.receiver.store.loadPayment(hex)?.status).to.equal('PENDING');
			expect(paymentOf(w.receiver.node, inv.paymentHash)?.status).to.equal(
				'PENDING'
			);
			expect(deliveriesOf(w.receiver.store, w.p.id).payments.length).to.equal(
				1
			);
			expect(w.received[R]).to.deep.equal([]);
			await w.block();
			await w.settle();
			expect(w.asked[R].length).to.equal(2);
			expect(labels.filter((l) => l === Q6).length).to.equal(2);
			expect(w.received[R]).to.deep.equal([hex8(inv.paymentHash)]);
			expect(w.receiver.store.loadPayment(hex)?.status).to.equal('COMPLETED');
			expect(deliveriesOf(w.receiver.store, w.p.id).payments.length).to.equal(
				0
			);
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			w.close();
		});
	});

	it('F5. the fulfil refused once after the decision: Q4 logged with its fields, the record COMPLETED, nothing thrown; the next block admits it and the sender completes', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			const R = w.receiver.side;
			const m = w.receiver.manager as unknown as {
				fulfillHtlc(
					id: Buffer,
					htlcId: bigint,
					preimage: Buffer
				): ChannelResult;
			};
			const fulfil = m.fulfillHtlc.bind(m);
			let refuse = 1;
			const tried: string[] = [];
			m.fulfillHtlc = (id, htlcId, preimage): ChannelResult => {
				tried.push(String(htlcId));
				if (refuse-- > 0)
					return { ok: false, actions: [], error: 'refused for the test' };
				return fulfil(id, htlcId, preimage);
			};
			const inv = w.receiver.node.createInvoice({
				amountMsat: 5_000n,
				description: 'f5'
			});
			const hex = inv.paymentHash.toString('hex');
			expect(payInvoice(w, inv).status).to.equal('PENDING');
			await w.settle();
			const q4 = w.logs[R].filter((l) => l.action === Q4);
			expect(q4.map((l) => [l.category, json(l.data)])).to.deep.equal([
				[
					'htlc',
					json({
						paymentHash: hex,
						channelId: w.p.id,
						htlcId: '0',
						error: 'refused for the test'
					})
				]
			]);
			expect(w.receiver.store.loadPayment(hex)?.status).to.equal('COMPLETED');
			expect(w.managerErrors[R]).to.deep.equal([]);
			expect(deliveriesOf(w.receiver.store, w.p.id).payments.length).to.equal(
				0
			);
			expect(w.received[R]).to.deep.equal([hex8(inv.paymentHash)]);
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'PENDING'
			);
			await w.block();
			await w.settle();
			expect(tried).to.deep.equal(['0', '0']);
			expect(paymentOf(w.sender.node, inv.paymentHash)?.status).to.equal(
				'COMPLETED'
			);
			expect(w.received[R].length).to.equal(1);
			w.close();
		});
	});

	it('K2. a consumer that fails a later peer add of the same pass: that add is acked with no htlc:forwarded', async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodeWorld(s, {
				generation: 5,
				verifyAtBuild: true
			});
			const events: string[] = [];
			const failed: boolean[] = [];
			w.manager.on('htlc:forwarded', (_c: Buffer, id: bigint): void => {
				if (id === 0n)
					failed.push(
						w.manager.failHtlc(
							w.p.channelId,
							1n,
							Buffer.from('10070000', 'hex')
						).ok
					);
			});
			deliveryEvents(w.manager, events);
			expect(
				[
					peerAdd(w, { hash: hashOf(60), secret: Buffer.alloc(32, 9) }),
					peerAdd(w, { hash: hashOf(61), secret: Buffer.alloc(32, 9) })
				].map((r) => r.ok)
			).to.deep.equal([true, true]);
			await w.settle();
			expect(failed).to.deep.equal([true]);
			expect(events.filter((e) => e.startsWith('forwarded'))).to.deep.equal([
				`forwarded 0 1000000 ${hex8(hashOf(60))}`
			]);
			const acks = deliveryRecordsOf(w.store(w.N), w.p.id).filter(
				(r) => r.startsWith('ack') && !r.endsWith('outcomes')
			);
			const height = acks[0].split(' ')[1].split('/')[0];
			expect(acks.slice(0, 2)).to.deep.equal([
				`ack ${height}/0`,
				`ack ${height}/1`
			]);
			expect(deliveriesOf(w.store(w.N), w.p.id).payments).to.deep.equal([]);
			w.close();
		});
	});
});
