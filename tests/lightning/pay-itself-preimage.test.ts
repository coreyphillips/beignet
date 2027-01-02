/**
 * A payment of the node to itself keeps its preimage apart until what came in
 * is taken. Until then nothing that fulfils, claims or proves with the
 * preimages that the node knows has this one, and after a payment that came
 * back nothing ever has.
 */
import { expect } from 'chai';
import { sha256 } from '../../src/lightning/crypto/provider';
import { FAILURE_MESSAGE_LENGTH } from '../../src/lightning/onion/failures';
import { MessageType } from '../../src/lightning/message/types';
import {
	InvalidRequestError,
	PaymentDirection,
	PaymentStatus,
	type IPaymentInfo,
	type IPaymentItself,
	type ISendToRouteOptions
} from '../../src/lightning/node/types';
import {
	deserializePaymentInfo,
	serializePaymentInfo,
	serializePaymentItself
} from '../../src/lightning/storage/serialization';
import {
	carrierOf,
	carrierSat,
	outputOfValue,
	profileChainWorld,
	type IProfileChainWorld
} from './helpers/asset-payments-chain';
import { payInvoice } from './helpers/asset-payments-node';
import { ASSET, withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	expiryOf,
	outcomeText,
	sponsorWorld,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { conversionInit } from './helpers/conversion-managers';
import {
	AMOUNT,
	ASSETS,
	CARRIER,
	FEE,
	QUOTES,
	UNITS,
	itselfWorld,
	type IItselfWorld,
	type Invoice,
	type Kind
} from './helpers/itself-world';

const WAYS: [Kind, Kind][] = [
	['bitcoin', 'gold'],
	['gold', 'bitcoin'],
	['gold', 'silver']
];
/** What this node answers with where it does not take it. */
const NOT_TAKEN = 0x400f;
const SCRIPT = Buffer.from('0014' + '11'.repeat(20), 'hex');

describe('The preimage of a payment to itself', function () {
	this.timeout(240_000);
	let s: Scratch;
	let w: IItselfWorld;
	const start = async (): Promise<void> => {
		conversionInit();
		s = scratch('itself-preimage-');
		w = await itselfWorld(s);
	};
	const stop = (): void => {
		w?.close();
		s.release();
	};

	const hexOf = (hash: Buffer): string => hash.toString('hex');
	const bytes = (id: string): Buffer => Buffer.from(id, 'hex');
	const recordOf = (hash: Buffer): IPaymentInfo => w.W.getPayment(hash)!;
	const stored = (hash: Buffer): IPaymentInfo =>
		w.wallets[0].store.loadPayment(hexOf(hash))!;
	const wentOut = (from: Kind): Record<string, unknown> => ({
		out: {
			channelId: w.ids[from],
			msat: from === 'bitcoin' ? AMOUNT + FEE : CARRIER,
			...(from !== 'bitcoin' && {
				units: [{ assetId: ASSETS[from], units: UNITS }]
			})
		},
		feeMsat: FEE
	});
	/** Who knows a preimage of the hash: the store, the node, its channels. */
	const known = (hash: Buffer): (string | undefined)[] =>
		[
			w.wallets[0].store.loadPreimage(hexOf(hash)),
			w.W['preimages'].get(hexOf(hash)),
			w.W.getChannelManager()['_knownPreimages'].get(hexOf(hash))
		].map((preimage) => preimage?.toString('hex'));
	const NOWHERE = [undefined, undefined, undefined];
	/** W pays itself. Returns the hash, and the preimage of its invoice. */
	const begin = (
		from: Kind,
		to: Kind,
		of?: Invoice
	): { hash: Buffer; preimage: Buffer; invoice: Invoice } => {
		let preimage!: Buffer;
		let invoice!: Invoice;
		const hash = w.swap(from, to, {
			of,
			told: (made) => {
				invoice = made;
				preimage = w.W['preimages'].get(hexOf(made.paymentHash))!;
			}
		});
		return { hash, preimage, invoice };
	};
	/** P pays an invoice of W, or a part of one that it says is for `total`. */
	const stranger = (
		{ paymentHash, paymentSecret }: Invoice,
		msat: bigint,
		total = msat,
		options?: ISendToRouteOptions
	): void =>
		void w.P.sendPaymentToRoute(
			{
				hops: [
					{
						pubkey: bytes(w.W.getNodeId()),
						shortChannelId: Buffer.alloc(8, 1),
						amountToForwardMsat: msat,
						outgoingCltvValue: 144
					}
				]
			},
			paymentHash,
			144,
			paymentSecret,
			total,
			undefined,
			undefined,
			undefined,
			options
		);
	/** The id of the HTLC that went out for the hash, in its channel. */
	const wentAs = (hash: Buffer): [Buffer, bigint] => {
		const [key] = [...w.W['htlcPaymentMap']].find(
			([, mapped]) => mapped === hexOf(hash)
		)!;
		const [channel, id] = key.split(':offered-');
		return [bytes(channel), BigInt(id)];
	};
	/** The peer gives back what went out, and nothing of it is left. */
	const comesBack = async (hash: Buffer): Promise<void> => {
		const given = w.P.getChannelManager().failHtlc(
			...wentAs(hash),
			Buffer.alloc(FAILURE_MESSAGE_LENGTH)
		);
		expect(given.ok).to.equal(true);
		await w.pump();
		expect([recordOf(hash).status, known(hash)]).to.deep.equal([
			PaymentStatus.FAILED,
			NOWHERE
		]);
	};

	describe('while the channels are open', () => {
		before(start);
		after(stop);
		beforeEach(() => {
			w.ends.length = 0;
			w.sellsNothing = false;
		});

		for (const [from, to] of WAYS)
			it(`is known from when ${to} came in for ${from}, and not before`, async () => {
				const { hash, preimage } = begin(from, to);
				expect(known(hash)).to.deep.equal(NOWHERE);
				const due = { preimage, units: to !== 'bitcoin' };
				for (const r of [recordOf(hash), stored(hash)])
					expect([r.preimage, r.itself]).to.deep.equal([
						undefined,
						{ ...wentOut(from), due }
					]);
				const row = JSON.parse(
					JSON.stringify(serializePaymentInfo(recordOf(hash)))
				);
				expect(deserializePaymentInfo(row).itself!.due).to.deep.equal(due);
				// It is not among what the daemon says of a payment.
				expect(
					JSON.stringify(serializePaymentItself(recordOf(hash).itself!))
				).to.not.include(preimage.toString('hex'));
				await w.pump();
				expect(known(hash)).to.deep.equal(
					Array(3).fill(preimage.toString('hex'))
				);
				for (const r of [recordOf(hash), stored(hash)])
					expect([r.status, Object.keys(r.itself!).sort()]).to.deep.equal([
						PaymentStatus.COMPLETED,
						['feeMsat', 'in', 'out']
					]);
				w.settled();
			});

		it('stays where it was where nothing was sent', async () => {
			const own = w.W as unknown as { commitMutations?: () => boolean };
			const manager = w.W.getChannelManager() as unknown as {
				canForgetPreimage?: () => boolean;
			};
			for (const from of ['bitcoin', 'gold'] as const)
				for (const [refuse, over, why] of [
					[
						(): void => void (own.commitMutations = (): boolean => false),
						(): void => void delete own.commitMutations,
						/nothing was sent/
					],
					// A claim on the chain may need it.
					[
						(): void => void (manager.canForgetPreimage = () => false),
						(): void => void delete manager.canForgetPreimage,
						/is for an invoice that no HTLC has come in for$/
					]
				] as const) {
					const sent = w.sent.length;
					let invoice!: Invoice;
					const told = (made: Invoice): void => {
						invoice = made;
						w.W.getChannelManager().recordPreimage(
							made.paymentHash,
							w.W['preimages'].get(hexOf(made.paymentHash))!
						);
						refuse();
					};
					try {
						expect(() => w.swap(from, 'silver', { told })).to.throw(why);
					} finally {
						over();
					}
					const hash = invoice.paymentHash;
					const r = recordOf(hash);
					expect([r.direction, r.status, r.itself]).to.deep.equal([
						PaymentDirection.INCOMING,
						PaymentStatus.PENDING,
						undefined
					]);
					const all = known(hash);
					expect(new Set(all).size, String(why)).to.equal(1);
					expect(sha256(bytes(all[0]!))).to.deep.equal(hash);
					expect(w.sent.length).to.equal(sent);
					// The invoice is as open as it was.
					stranger(invoice, AMOUNT);
					await w.pump();
					expect([r.status, r.direction]).to.deep.equal([
						PaymentStatus.COMPLETED,
						PaymentDirection.INCOMING
					]);
				}
			w.settled();
		});

		it('has to be there for an invoice to be paid', () => {
			const told = (made: Invoice): void =>
				void w.W['preimages'].delete(hexOf(made.paymentHash));
			const sent = w.sent.length;
			for (const from of ['bitcoin', 'gold'] as const)
				expect(() => w.swap(from, 'silver', { told })).to.throw(
					/is for an open invoice of its own/
				);
			expect(w.sent.length).to.equal(sent);
		});

		it('is due for units or for bitcoin, as the last hop names them', () => {
			const { paymentHash } = w.W.createInvoice({
				amountMsat: AMOUNT,
				description: 'named'
			});
			const units = (shortChannelId: Buffer): boolean =>
				w.W['dueToItself'](paymentHash, { shortChannelId }).units;
			const manager = w.W.getChannelManager();
			const { shortChannelId } = w.W.getChannel(bytes(w.ids.bitcoin))!;
			expect(units(bytes(String(shortChannelId)))).to.equal(false);
			// Each of its own channels with units in it, by either alias.
			const aliases = manager.finalAliases();
			expect(aliases).to.have.length(2);
			for (const { local, peer } of aliases)
				expect([units(local!), units(peer!)]).to.deep.equal([true, true]);
			// A plain final channel, and any name of an ordinary one.
			const own = manager as unknown as Record<string, unknown>;
			own.finalOpeningInfo = (): unknown => [{ auxiliary: false }, {}];
			const { local, peer } = aliases[0];
			expect([units(local!), units(peer!)]).to.deep.equal([false, false]);
			delete own.finalOpeningInfo;
			const names = ['shortChannelId', 'scidAlias', 'remoteScidAlias'];
			for (const [i, name] of names.entries())
				for (const auxiliaryState of [undefined, {}]) {
					const scid = Buffer.alloc(8, 0x70 + i);
					own.listChannels = (): unknown => [
						{ getFullState: () => ({ [name]: scid, auxiliaryState }) }
					];
					expect(units(scid), name).to.equal(auxiliaryState !== undefined);
				}
			delete own.listChannels;
			// Anything else is what the peer sells.
			expect(units(QUOTES.gold)).to.equal(true);
		});

		it('is not taken from an invoice of which a part has come in', async () => {
			(w.P['auxiliaryChannels'] as { sendInParts?: boolean }).sendInParts =
				true;
			// Of sats over the ordinary channel, and of units over an asset channel.
			for (const over of ['bitcoin', 'silver'] as const) {
				const invoice = w.W.createInvoice({
					amountMsat: AMOUNT,
					description: 'in parts'
				});
				const part = (): void =>
					stranger(
						invoice,
						AMOUNT / 2n,
						AMOUNT,
						over === 'bitcoin'
							? undefined
							: ({
									assetPayment: {
										channelId: bytes(w.ids[over]),
										wireAmountMsat: CARRIER,
										allocations: [{ assetId: ASSETS[over], units: UNITS }]
									}
							  } as unknown as ISendToRouteOptions)
					);
				part();
				await w.pump();
				expect(() => w.swap('gold', 'bitcoin', { of: invoice }), over).to.throw(
					InvalidRequestError,
					/is for an invoice that no HTLC has come in for$/
				);
				// The rest pays it.
				part();
				await w.pump();
				const r = recordOf(invoice.paymentHash);
				expect([r.direction, r.status]).to.deep.equal([
					PaymentDirection.INCOMING,
					PaymentStatus.COMPLETED
				]);
				w.settled();
			}
		});

		it('is not for a set, nor for a part of one', async () => {
			const letGo = w.hold();
			const { hash, invoice } = begin('gold', 'bitcoin');
			await w.pump();
			stranger(invoice, AMOUNT / 2n, AMOUNT);
			await w.pump();
			expect(w.P.getPayment(hash)).to.include({
				status: PaymentStatus.FAILED,
				failureCode: NOT_TAKEN
			});
			letGo();
			await w.pump();
			expect(recordOf(hash).status).to.equal(PaymentStatus.COMPLETED);
			w.settled();
		});

		it('is only for what the way names, units or bitcoin', async () => {
			const before = w.has();
			const back = (hash: Buffer, from: Kind): void => {
				const r = recordOf(hash);
				expect([r.status, r.itself, r.failureCode]).to.deep.equal([
					PaymentStatus.FAILED,
					{ ...wentOut(from), failed: 'in' },
					NOT_TAKEN
				]);
				expect([w.has(), known(hash)]).to.deep.equal([before, NOWHERE]);
			};
			// Units come, and it asked for bitcoin.
			const units = w.swap('gold', 'silver');
			recordOf(units).itself!.due!.units = false;
			await w.pump();
			back(units, 'gold');
			// Bitcoin comes, and it asked for units.
			const names = w.P['scidToChannelId'];
			names.set(hexOf(QUOTES.gold), bytes(w.ids.bitcoin));
			const sats = w.swap('bitcoin', 'gold');
			await w.pump();
			names.delete(hexOf(QUOTES.gold));
			back(sats, 'bitcoin');
			w.settled();
		});

		it('is nowhere once the payment came back, and its invoice takes nothing', async () => {
			for (const from of ['bitcoin', 'gold'] as const) {
				w.sellsNothing = true;
				const { hash, invoice } = begin(from, 'silver');
				await w.pump();
				w.sellsNothing = false;
				const nothing = async (): Promise<void> => {
					const before = w.has();
					stranger(invoice, AMOUNT);
					await w.pump();
					expect(w.P.getPayment(hash)).to.include({
						status: PaymentStatus.FAILED,
						failureCode: NOT_TAKEN
					});
					const r = recordOf(hash);
					expect([r.status, r.itself, known(hash)]).to.deep.equal([
						PaymentStatus.FAILED,
						{ ...wentOut(from), failed: 'in' },
						NOWHERE
					]);
					expect(stored(hash).itself).to.deep.equal(r.itself);
					expect(w.has()).to.deep.equal(before);
				};
				await nothing();
				w.restart(0);
				await w.meet();
				await nothing();
				w.settled();
			}
		});

		it('is not found by a release that does not know of it', async () => {
			for (const from of ['bitcoin', 'gold'] as const) {
				const before = w.has();
				const letGo = w.hold();
				const { hash } = begin(from, 'silver');
				await w.pump();
				// Such a release writes the record without what it cannot read.
				w.change(0, (wallet) => {
					wallet.reopen();
					const row = wallet.store.loadPayment(hexOf(hash))!;
					delete row.itself;
					wallet.store.savePayment(hexOf(hash), row);
				});
				w.restart(0);
				await w.meet();
				expect(known(hash)).to.deep.equal(NOWHERE);
				letGo();
				await w.pump();
				expect([recordOf(hash).status, known(hash)]).to.deep.equal([
					PaymentStatus.FAILED,
					NOWHERE
				]);
				expect(w.has()).to.deep.equal(before);
				w.settled();
			}
		});

		it('is there for what was taken, where the node stopped right after', async () => {
			for (const [from, to] of WAYS) {
				w.ends.length = 0;
				const before = w.has();
				const manager = w.W.getChannelManager() as unknown as {
					fulfillHtlc: () => unknown;
				};
				manager.fulfillHtlc = (): unknown => ({
					ok: false,
					actions: [],
					error: 'Stopped'
				});
				const { hash, preimage } = begin(from, to);
				await w.pump();
				expect(stored(hash).status).to.equal(PaymentStatus.COMPLETED);
				expect(known(hash)).to.deep.equal(
					Array(3).fill(preimage.toString('hex'))
				);
				// The peer still has what went out.
				expect(w.has()[2]).to.equal(before[2]);
				w.restart(0);
				await w.meet();
				const now = w.has();
				const kinds = Object.keys(w.ids) as Kind[];
				expect(now[kinds.indexOf(to)] > before[kinds.indexOf(to)]).to.equal(
					true
				);
				expect(now[kinds.indexOf(from)] < before[kinds.indexOf(from)]).to.equal(
					true
				);
				expect(w.ends).to.deep.equal([['payment:itself', hexOf(hash)]]);
				expect(w.W['htlcPaymentMap'].size).to.equal(0);
				w.settled();
			}
		});

		it('is not used where what came in could not be written down', async () => {
			const before = w.has();
			const own = w.W as unknown as {
				commitMutations?: (label: string, ...more: unknown[]) => boolean;
			};
			const commit = w.W['commitMutations'].bind(w.W) as NonNullable<
				typeof own.commitMutations
			>;
			own.commitMutations = (label, ...more): boolean =>
				label !== 'asset channel receive settlement' && commit(label, ...more);
			const { hash, preimage } = begin('bitcoin', 'gold');
			await w.pump();
			delete own.commitMutations;
			expect(w.nodes[0].errors.splice(0)).to.have.length(1);
			expect([recordOf(hash).status, known(hash)]).to.deep.equal([
				PaymentStatus.PENDING,
				NOWHERE
			]);
			expect(recordOf(hash).itself!.due!.preimage).to.deep.equal(preimage);
			expect(w.has()[1]).to.equal(before[1]);
			w.restart(0);
			await w.meet();
			expect([recordOf(hash).status, known(hash)[0]]).to.deep.equal([
				PaymentStatus.COMPLETED,
				preimage.toString('hex')
			]);
			w.settled();
		});

		it('has failed where only the way out happened', async () => {
			for (const from of ['bitcoin', 'gold'] as const)
				for (const how of ['in the channel', 'on chain', 'late'] as const) {
					w.ends.length = 0;
					const letGo = w.hold();
					const { hash, preimage } = begin(from, 'silver');
					await w.pump();
					const went = wentAs(hash);
					if (how === 'on chain')
						w.W['reconcileOutgoingPreimage'](hash, preimage);
					// A clock has failed it before.
					if (how === 'late')
						Object.assign(recordOf(hash), {
							status: PaymentStatus.FAILED,
							itself: { ...wentOut(from), failed: 'out' }
						});
					expect(
						w.P.getChannelManager().fulfillHtlc(...went, preimage).ok
					).to.equal(true);
					await w.pump();
					const r = recordOf(hash);
					expect([r.status, r.itself], `${from} ${how}`).to.deep.equal([
						PaymentStatus.FAILED,
						wentOut(from)
					]);
					expect(stored(hash).itself).to.deep.equal(r.itself);
					expect(w.ends).to.deep.equal([['payment:failed', hexOf(hash)]]);
					expect(w.W['htlcPaymentMap'].size).to.equal(0);
					letGo();
					await w.pump();
					w.nodes[1].errors.length = 0;
					w.settled();
				}
		});
	});

	describe('while the peer holds what went out', () => {
		beforeEach(start);
		afterEach(stop);

		/** The preimage, where a message of W from `first` on has it. */
		const told = (hash: Buffer, first: number): Buffer | undefined => {
			for (const { from, payload } of w.sent.slice(first))
				for (let i = 0; from === 0 && i + 32 <= payload.length; i++)
					if (sha256(payload.subarray(i, i + 32)).equals(hash))
						return payload.subarray(i, i + 32);
			return undefined;
		};

		for (const back of ['a final channel', 'the same ordinary channel'])
			it(`is not for an HTLC of its hash that goes on over ${back}`, async () => {
				let scid = bytes(w.W.getChannel(bytes(w.ids.bitcoin))!.shortChannelId!);
				if (back === 'a final channel') {
					const id = bytes(await w.openFinal(300_000));
					scid = w.W.getChannelManager().finalAliases(id)[0].local!;
				}
				const letGo = w.hold();
				const { hash } = begin('gold', 'bitcoin');
				await w.pump();
				const first = w.sent.length;
				const small = 2_000_000n;
				w.P.sendPaymentToRoute(
					{
						hops: [
							{
								pubkey: bytes(w.W.getNodeId()),
								shortChannelId: Buffer.alloc(8, 1),
								amountToForwardMsat: small + 5_000n,
								outgoingCltvValue: 144 + 80
							},
							{
								pubkey: bytes(w.P.getNodeId()),
								shortChannelId: scid,
								amountToForwardMsat: small,
								outgoingCltvValue: 144
							}
						]
					},
					hash,
					144,
					Buffer.alloc(32, 5)
				);
				await w.pump();
				const went = (): number[] =>
					w.sent.slice(first).flatMap((m) => (m.from === 0 ? [m.type] : []));
				expect(went(), 'it goes on').to.include(MessageType.UPDATE_ADD_HTLC);
				await w.mine(2);
				expect(told(hash, first)).to.equal(undefined);
				expect(went()).to.not.include(MessageType.UPDATE_FULFILL_HTLC);
				expect([recordOf(hash).status, known(hash)]).to.deep.equal([
					PaymentStatus.PENDING,
					NOWHERE
				]);
				// What was agreed comes in, and it is for that.
				letGo();
				await w.pump();
				const r = recordOf(hash);
				expect([r.status, r.itself!.in!.msat]).to.deep.equal([
					PaymentStatus.COMPLETED,
					AMOUNT
				]);
				expect(told(hash, first)).to.not.equal(undefined);
			});

		for (const when of ['', ', after a start', ', after a start meanwhile'])
			it(`is not in a claim for another HTLC of its hash${when}`, async () => {
				const invoice = w.W.createInvoice({
					amountMsat: AMOUNT,
					description: 'swap'
				});
				const again = async (): Promise<void> => {
					w.restart(0);
					await w.meet();
				};
				if (when === ', after a start') await again();
				w.hold();
				const gold = w.has()[1];
				const { hash } = begin('gold', 'bitcoin', invoice);
				await w.pump();
				if (when === ', after a start meanwhile') await again();
				// An HTLC of the hash that is not what was agreed. W gives it back,
				// and the peer closes with the commitment that still has it.
				const first = w.sent.length;
				stranger(
					{ paymentHash: hash, paymentSecret: Buffer.alloc(32, 5) },
					4_000_000n
				);
				await w.pump((): boolean =>
					w.sent
						.slice(first)
						.some(
							(m) => m.from === 0 && m.type === MessageType.UPDATE_FAIL_HTLC
						)
				);
				w.P.forceCloseChannel(bytes(w.ids.bitcoin), SCRIPT);
				await w.mine(6);
				const all = [...w.chain.confirmed.values()]
					.map(({ tx }) => tx)
					.concat([...w.chain.mempool.values()].map(({ tx }) => tx));
				expect(
					all.some((tx) => tx.outs.some((o) => o.value === 4_000))
				).to.equal(true, 'the close has it');
				expect(
					all.flatMap((tx) =>
						tx.ins.flatMap(({ witness }) =>
							witness.filter((e) => e.length === 32 && sha256(e).equals(hash))
						)
					)
				).to.deep.equal([]);
				expect([recordOf(hash).status, known(hash)]).to.deep.equal([
					PaymentStatus.PENDING,
					NOWHERE
				]);
				await comesBack(hash);
				expect(recordOf(hash).itself!.failed).to.equal('in');
				expect(w.has()[1]).to.equal(gold);
			});
	});
});

describe('A payment to itself whose channel goes to the chain', function () {
	this.timeout(60_000);
	withAssetOpens();
	const s = scratch('itself-chain-');
	after(() => s.release());

	const ENDS = [
		'payment:itself',
		'payment:sent',
		'payment:failed',
		'payment:received'
	] as const;

	it('has failed where the commitment that confirmed does not have what went out', async () => {
		await withPaymentsSwitch(async () => {
			const c: IProfileChainWorld = await profileChainWorld(s, {
				generation: 6,
				auxiliary: { sendInParts: true }
			});
			try {
				// The add has gone out, and no commitment with it came back.
				c.w.p.link.drop(
					(m) => m.from === c.R && (m.type === 132 || m.type === 133)
				);
				const node = c.w.sender.node;
				const invoice = node.createInvoice({
					amountMsat: 5000n,
					description: 'itself'
				});
				const ends: string[] = [];
				for (const event of ENDS) node.on(event, () => void ends.push(event));
				node.sendPaymentToRoute(
					{
						hops: [
							{
								pubkey: Buffer.from(c.w.p.nodeIds[c.w.receiver.side], 'hex'),
								shortChannelId: Buffer.alloc(8, 1),
								amountToForwardMsat: 6000n,
								outgoingCltvValue: 184
							},
							{
								pubkey: Buffer.from(node.getNodeId(), 'hex'),
								shortChannelId: Buffer.alloc(8, 2),
								amountToForwardMsat: 5000n,
								outgoingCltvValue: 144
							}
						]
					},
					invoice.paymentHash,
					144,
					invoice.paymentSecret,
					5000n,
					undefined,
					undefined,
					undefined,
					{
						toItself: true,
						assetPayment: {
							channelId: c.w.p.channelId,
							wireAmountMsat: carrierOf(0),
							allocations: [{ assetId: ASSET, units: 7n }]
						}
					} as unknown as ISendToRouteOptions
				);
				await c.w.settle();
				const parent = c.exit(c.S);
				expect(
					parent.outs.some((o) => o.value === carrierSat(0)),
					'it is not in the commitment'
				).to.equal(false);
				const h = await c.mine(parent);
				await c.advanceTo(h + 1);
				const r = node.getPayment(invoice.paymentHash)!;
				expect([r.status, ends]).to.deep.equal([PaymentStatus.PENDING, []]);
				await c.advanceTo(h + 6);
				expect([r.status, r.itself!.failed, r.itself!.in, ends]).to.deep.equal([
					PaymentStatus.FAILED,
					'out',
					undefined,
					['payment:failed']
				]);
				expect(
					c.w.outcomes[c.S].map((o) => [o.direction, o.htlcId, o.outcome])
				).to.deep.equal([['OFFERED', 0n, 'failed']]);
				expect(
					node['preimages'].has(invoice.paymentHash.toString('hex'))
				).to.equal(false);
			} finally {
				c.close();
			}
		});
	});

	it('has `in.lost` where the peer took back on the chain units that were taken', async () => {
		await withPaymentsSwitch(async () => {
			const c: ISponsorWorld = await sponsorWorld(s, { generation: 6 });
			try {
				c.refuseFulfils(c.R);
				const node = c.w.receiver.node;
				const invoice = node.createInvoice({
					amountMsat: 5000n,
					description: 'itself'
				});
				const hex = invoice.paymentHash.toString('hex');
				// As the send leaves it, whose way out is over another channel.
				const itself: IPaymentItself = {
					out: { channelId: 'ab'.repeat(32), msat: 6000n },
					feeMsat: 1000n,
					due: { preimage: node['preimages'].get(hex)!, units: true }
				};
				const record = node.getPayment(invoice.paymentHash)!;
				Object.assign(record, {
					direction: PaymentDirection.OUTGOING,
					preimage: undefined,
					itself
				});
				node['preimages'].delete(hex);
				const ends: string[] = [];
				for (const event of ENDS) node.on(event, () => void ends.push(event));
				payInvoice(c.w, invoice, { wireAmountMsat: carrierOf(0) });
				await c.w.settle();
				const into = record.itself!.in!;
				expect([record.status, into.lost, ends]).to.deep.equal([
					PaymentStatus.COMPLETED,
					undefined,
					['payment:itself']
				]);
				const own = node as unknown as { profileChainEnd?: () => void };
				own.profileChainEnd = (): void => undefined;
				for (const [id, outcome, of] of [
					// Another HTLC of its hash, given back, is not what it took.
					[1n, 'failed', record.itself],
					// It was claimed.
					[0n, 'fulfilled', record.itself],
					// Nor does this end a payment that is not to itself.
					[0n, 'failed', undefined]
				] as const) {
					const was = record.itself;
					record.itself = of;
					node['finalAssetReceived'](
						c.w.p.channelId,
						invoice.paymentHash,
						id,
						outcome
					);
					record.itself = was;
					expect([record.status, was!.in]).to.deep.equal([
						PaymentStatus.COMPLETED,
						into
					]);
				}
				delete own.profileChainEnd;
				const expiry = expiryOf(c, 0);
				const parent = c.exit(c.S);
				await c.mine(parent);
				await c.advanceTo(expiry);
				const h = await c.standIn(parent, outputOfValue(parent, carrierSat(0)));
				await c.advanceTo(h + 7);
				expect(c.outcomes[c.R].map((x) => outcomeText(x))).to.deep.equal([
					'RECEIVED failed 0 revealed=true'
				]);
				const lost = { ...itself, in: { ...into, lost: true } };
				delete lost.due;
				// Once, also where it is heard again.
				const [channel, id] = record.settledHtlcs![0].split(':');
				node['finalAssetReceived'](
					Buffer.from(channel, 'hex'),
					invoice.paymentHash,
					BigInt(id),
					'failed'
				);
				expect([record.status, record.itself, ends]).to.deep.equal([
					PaymentStatus.FAILED,
					lost,
					['payment:itself', 'payment:failed']
				]);
			} finally {
				c.close();
			}
		});
	});
});
