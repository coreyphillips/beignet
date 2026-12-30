/**
 * The `revoke_and_ack` that ends an asset update round is lost with the
 * connection, and the side that sent it has a change of its own for the next
 * round. It then sends nothing else of the round, only that message again and
 * its next layout, so the other side takes it without an acknowledgement: for
 * the round it has secured itself, and for no other. The rounds that are cut
 * elsewhere are in asset-round-cut.test.ts.
 */
import { expect } from 'chai';
import {
	decodeRevokeAndAckMessage,
	encodeRevokeAndAckMessage
} from '../../src/lightning/message/channel-commitment';
import { MAX_INDEX, generateFromSeed } from '../../src/lightning/keys/shachain';
import { PaymentStatus } from '../../src/lightning/node/types';
import {
	finalChannelKeys,
	finalNetworkOf
} from '../../src/lightning/storage/final-wallet-network';
import {
	internals,
	payInvoice,
	profileNodePair
} from './helpers/asset-payments-node';
import {
	outboxWorld,
	type IOutboxWorld
} from './helpers/asset-payments-outbox';
import {
	fulfil,
	preimageOf,
	v2Add,
	withPaymentsSwitch
} from './helpers/asset-payments-round';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { scratch } from './helpers/channel-type-pairs';
import { addAssetHtlc, seedRun } from './helpers/conversion-lock';
import { curveOnce } from './helpers/curve-once';

const REVOKE_AND_ACK = 133;
const [PAYER, PAYEE] = [0, 1];
const INVALID = 'Error: Invalid asset update peer revocation';

describe('An asset update round whose last revocation is lost', function () {
	this.timeout(120_000);
	let world: IOutboxWorld | undefined;
	afterEach(() => {
		world?.close();
		world = undefined;
	});

	const inWorld =
		(generation: 5 | 6, test: (w: IOutboxWorld) => Promise<void>) =>
		(): Promise<void> =>
			withPaymentsSwitch(() =>
				curveOnce(async () => {
					world = await outboxWorld({ generation, payments: [true, true] });
					await test(world);
				})
			);
	const offer = async (w: IOutboxWorld, id: bigint): Promise<void> => {
		const add = v2Add(id, Number(id), undefined, { amountMsat: 1_000_000n });
		expect(w.admit(PAYER, add, id)).to.deep.equal({ ok: true });
		await w.drain();
	};
	const settle = async (w: IOutboxWorld, id: bigint): Promise<void> => {
		expect(w.admit(PAYEE, fulfil(id, Number(id)))).to.deep.equal({ ok: true });
		await w.drain();
	};
	/** The payer's payment `id`, and the payee's revocation in its round, which is lost with all that follows. */
	const cutAfter = async (w: IOutboxWorld, id: bigint): Promise<Buffer> => {
		const before = w.head(PAYEE).nextNumber;
		let lost: Buffer | undefined;
		w.drop[PAYEE] = (m): boolean => {
			if (m.type === REVOKE_AND_ACK) lost ??= m.wire;
			return !!lost;
		};
		await offer(w, id);
		expect(w.headText(PAYEE)).to.equal(`next=${before + 1n} inProgress=false`);
		expect(w.headText(PAYER)).to.equal(`next=${before} inProgress=true`);
		return lost!;
	};
	const isSettled = (w: IOutboxWorld, id: bigint): void => {
		expect(w.headText(PAYER)).to.equal(w.headText(PAYEE));
		expect(w.head(PAYER).inProgress).to.equal(undefined);
		expect(w.head(PAYER).committed!.htlcs).to.deep.equal([]);
		expect(w.rounds[PAYER].at(-1)).to.equal(
			`fulfilled ${id} ${preimageOf(Number(id)).toString('hex').slice(0, 8)}`
		);
	};

	for (const generation of [5, 6] as const)
		for (const stops of [undefined, PAYER, PAYEE])
			it(
				`brings the fulfil that the payee makes while the payer is away${
					stops === undefined
						? ''
						: `, though the ${stops ? 'payee' : 'payer'} stops`
				} (generation ${generation})`,
				inWorld(generation, async (w) => {
					await cutAfter(w, 0n);
					await settle(w, 0n);
					if (stops !== undefined) w.restart(stops);
					w.deliverAll();
					await w.reconnect();
					isSettled(w, 0n);
					expect(w.errors).to.deep.equal([[], []]);
				})
			);

	it(
		'keeps it while the funding is looked up again',
		inWorld(6, async (w) => {
			await cutAfter(w, 0n);
			await settle(w, 0n);
			w.drop[PAYEE] = (m): boolean => {
				if (m.type === REVOKE_AND_ACK) w.heights[PAYER] = undefined;
				return false;
			};
			await w.reconnect();
			expect(w.headText(PAYER)).to.equal('next=1 inProgress=true');
			w.deliverAll();
			w.heights[PAYER] = 600900;
			w.sides[PAYER].fundingObserved(w.id, () => true);
			await w.drain();
			expect(w.headText(PAYER)).to.equal('next=2 inProgress=false');
			await w.reconnect();
			isSettled(w, 0n);
			expect(w.errors).to.deep.equal([[], []]);
		})
	);

	for (const again of [false, true])
		it(
			`takes none but that of the round, ${
				again ? 'after the reconnect' : 'on the same connection'
			}`,
			inWorld(6, async (w) => {
				const revoked: Buffer[] = [];
				for (const id of [0n, 1n]) {
					await offer(w, id);
					revoked.push(
						w.sent
							.filter((m) => m.type === REVOKE_AND_ACK && m.from === PAYEE)
							.at(-1)!.wire
					);
				}
				const right = await cutAfter(w, 2n);
				// Whatever the payee sends now is lost, its acknowledgement too.
				if (again) await w.reconnect();
				const message = decodeRevokeAndAckMessage(right, {
					finalTaproot: true
				});
				const withSecret = (perCommitmentSecret: Buffer): Buffer =>
					encodeRevokeAndAckMessage({ ...message, perCommitmentSecret });
				const { perCommitmentSeed } = finalChannelKeys(
					finalNetworkOf(w.store(PAYEE)),
					w.f.devices[PAYEE].party.root,
					w.store(PAYEE).loadFinalDaemonOpening(w.id)!.session.channelKeyIndex
				);
				/** What the payee reveals in the round at `height`. */
				const secretAt = (height: bigint): Buffer =>
					generateFromSeed(perCommitmentSeed, MAX_INDEX - (height - 1n));
				expect(secretAt(3n).equals(message.perCommitmentSecret)).to.equal(true);
				const wrong = Buffer.from(secretAt(3n));
				wrong[31] ^= 1;
				const answerTo = async (raw: Buffer): Promise<string[]> => {
					w.errors[PAYER].length = 0;
					w.sides[PAYER].handle(w.peerOf(PAYER), REVOKE_AND_ACK, raw);
					await w.drain();
					return w.errors[PAYER];
				};
				for (const [what, raw, answer] of [
					['a wrong one', withSecret(wrong), [INVALID]],
					['that of the round before', revoked[1], []],
					['that of the first round', revoked[0], [INVALID]],
					['that of the next round', withSecret(secretAt(4n)), [INVALID]]
				] as [string, Buffer, string[]][]) {
					expect(await answerTo(raw), what).to.deep.equal(answer);
					expect(w.headText(PAYER), what).to.equal('next=3 inProgress=true');
				}
				expect(await answerTo(right)).to.deep.equal([]);
				expect(w.headText(PAYER)).to.equal('next=4 inProgress=false');
			})
		);

	it(
		'takes none for a round that is not secured',
		inWorld(6, async (w) => {
			// The payee has the payer's signatures, and the payer none of the payee's.
			let given: Buffer | undefined;
			w.drop[PAYEE] = (m): boolean => {
				if (m.type === REVOKE_AND_ACK) given = m.wire;
				return m.type !== undefined && m.phase === undefined;
			};
			await offer(w, 0n);
			expect(w.stages(PAYER, 1)).to.not.include('local-revoke');
			w.drop[PAYEE] = (): boolean => true;
			await w.reconnect();
			w.sides[PAYER].handle(w.peerOf(PAYER), REVOKE_AND_ACK, given!);
			await w.drain();
			expect(w.headText(PAYER)).to.equal('next=1 inProgress=true');
			expect(w.stages(PAYER, 1)).to.not.include('peer-revoke');
			expect(w.errors).to.deep.equal([[], []]);
			w.deliverAll();
			await w.reconnect();
			await settle(w, 0n);
			isSettled(w, 0n);
		})
	);

	describe('elsewhere', () => {
		withAssetOpens();
		const s = scratch('asset-round-lost-revocation-');
		let open: { close(): void } | undefined;
		afterEach(() => {
			open?.close();
			open = undefined;
			s.release();
		});

		it('goes on in the first round after a conversion', () =>
			withPaymentsSwitch(() =>
				curveOnce(async () => {
					const r = await seedRun(s, 'P3', 'lost revocation');
					const { link, stores, id } = r.p;
					let lost = false;
					link.drop((m): boolean => {
						lost ||= m.from === 1 && m.name === 'REVOKE_AND_ACK';
						return lost && m.from === 1;
					}, false);
					await addAssetHtlc(r, 0, 'first');
					await addAssetHtlc(r, 1, 'second');
					const heads = (): string[] =>
						stores.map((store) => {
							const { nextNumber, inProgress } =
								store.assetSpliceUpdateHead(id);
							return `next=${nextNumber} inProgress=${!!inProgress}`;
						});
					expect(heads()).to.deep.equal([
						'next=1 inProgress=true',
						'next=2 inProgress=false'
					]);
					link.clearRules();
					r.p.disconnect();
					await r.p.reconnect();
					expect(heads()).to.deep.equal(
						Array(2).fill('next=3 inProgress=false')
					);
				})
			));

		it('completes the payment between two nodes', () =>
			withPaymentsSwitch(() =>
				curveOnce(async () => {
					const pair = await profileNodePair(s, { generation: 6 });
					open = pair;
					const { sender, receiver } = pair;
					const invoice = receiver.node.createInvoice({
						amountMsat: 5_000n,
						description: 'lost'
					});
					const status = (): PaymentStatus =>
						internals(sender.node).payments.get(
							invoice.paymentHash.toString('hex')
						)!.status;
					pair.p.link.cutAt({ from: receiver.side, name: 'REVOKE_AND_ACK' });
					payInvoice(pair, invoice);
					await pair.settle();
					expect(pair.p.link.connected).to.equal(false);
					expect(status()).to.equal(PaymentStatus.PENDING);
					await pair.reconnect();
					expect(status()).to.equal(PaymentStatus.COMPLETED);
				})
			));
	});
});
