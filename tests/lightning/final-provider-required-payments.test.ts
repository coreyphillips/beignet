/**
 * A final wallet beside an extension that runs its asset channels and does
 * not declare payments (#2403). Only a host that declares
 * `assetSplicePaymentsVersion` settles a payment, closes the channel before
 * its deadline and records that a force close is over, so such an extension
 * is refused while a payment is in flight, and only then.
 */
import { expect } from 'chai';
import { mnemonicToSeedSync } from 'bip39';
import type { Transaction } from 'bitcoinjs-lib';
import { join } from 'path';
import type { IAuxiliaryDualFunding } from '../../src/lightning/channel/asset-opening-provider';
import { bip32RootFromSeed } from '../../src/lightning/keys/wallet-keys';
import { MessageType } from '../../src/lightning/message/types';
import { PaymentStatus } from '../../src/lightning/node/types';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { completeRecoveryHost } from './helpers/asset-conversion-node';
import {
	carrierSat,
	outputOfValue,
	profileChainWorld,
	type IProfileChainWorld
} from './helpers/asset-payments-chain';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import {
	expiryOf,
	outpointOf,
	pay,
	payBalances,
	sponsorWorld
} from './helpers/asset-payments-sponsor';
import { setupAssetSpliceProofs } from './helpers/asset-splice-proof-release';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import { referenceProvider } from './helpers/auxiliary-pair';
import { scratch } from './helpers/channel-type-pairs';
import {
	assetHtlcAdd,
	assetHtlcRound,
	HTLC_ASSET_ID,
	type ITypeDevice
} from './helpers/channel-type-record';
import { plantConversionEvent } from './helpers/conversion-signing';
import { generateFinalGeneration } from './helpers/final-generation';
import { boundParticipant } from './helpers/final-opening-signing';
import {
	refusedStart,
	startAnswer,
	type Auxiliary,
	type StartAnswer
} from './helpers/final-start';

type Openings = ReturnType<typeof setupAssetSpliceProofs>;

const extension = (host: IAuxiliaryDualFunding): Auxiliary => ({
	provider: referenceProvider(),
	resolveIncoming: (): undefined => undefined,
	dualFunding: host
});

/** `host`, whole but for its payments, which it does not declare. */
const undeclared = (host: IAuxiliaryDualFunding): Auxiliary =>
	extension(
		Object.create(host, { assetSplicePaymentsVersion: { value: undefined } })
	);

describe('A final wallet with an asset payment in flight needs an extension that declares payments (#2403)', function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('final-provider-payments-');
	afterEach((): void => s.release());

	/** What a start of side i answers beside no extension, one that does not declare payments, and one that does. */
	const answersOf = (c: IProfileChainWorld, i: 0 | 1): StartAnswer[] => {
		const host = c.w.p.dualFunding[i];
		return [undefined, undeclared(host), extension(host)].map(
			(auxiliary): StartAnswer =>
				startAnswer(c.store(i), c.w.p.roots[i], auxiliary)
		);
	};
	/** What each side answers while its channel is open. */
	const NONE_IN_FLIGHT = ['refused', 'starts', 'starts'];
	const IN_FLIGHT = ['refused', 'refused', 'starts'];

	for (const generation of [5, 6] as const)
		it(`generation ${generation}: payer and payee are refused from the payment to its settlement, which the same store reaches once payments are declared again`, async (): Promise<void> => {
			await withPaymentsSwitch(async (): Promise<void> => {
				const c = await profileChainWorld(s, { generation });
				try {
					const { S, R, w } = c;
					const answers = (): StartAnswer[][] =>
						[S, R].map((i): StartAnswer[] => answersOf(c, i));
					expect(answers(), 'before').to.deep.equal([
						NONE_IN_FLIGHT,
						NONE_IN_FLIGHT
					]);
					// The payee settled it, and the payer has not taken that yet.
					const lift = c.refuseFulfils(R);
					const { hash } = await pay(c, 0);
					expect(w.receiver.node.getPayment(hash)?.status).to.equal(
						PaymentStatus.COMPLETED
					);
					expect(answers(), 'in flight').to.deep.equal([IN_FLIGHT, IN_FLIGHT]);

					lift();
					await c.restart(R);
					expect(w.sender.node.getPayment(hash)?.status).to.equal(
						PaymentStatus.COMPLETED
					);
					expect(answers(), 'settled').to.deep.equal([
						NONE_IN_FLIGHT,
						NONE_IN_FLIGHT
					]);
				} finally {
					c.close();
				}
			});
		});

	it('one that this side signed and the peer has not acknowledged is in flight', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const c = await profileChainWorld(s, { generation: 5 });
			try {
				const { S, R } = c;
				c.w.p.link.drop(
					(m): boolean => m.from === R && m.type === MessageType.REVOKE_AND_ACK
				);
				await pay(c, 0, true);
				const head = c.store(S).assetSpliceUpdateHead(c.w.p.id);
				expect(head.committed?.htlcs ?? []).to.deep.equal([]);
				expect(answersOf(c, S)).to.deep.equal(IN_FLIGHT);
			} finally {
				c.close();
			}
		});
	});

	/** An asset channel of the wallet in `dir`, in its own opening `keyIndex`. */
	function channelOf(
		device: Openings['devices'][0],
		keyIndex: number
	): Openings {
		const w = setupAssetSpliceProofs(s.dir(), undefined, 6, {
			device: {
				...device,
				party: boundParticipant(
					device.party.root,
					keyIndex,
					device.party.binding
				)
			},
			keyIndex
		});
		s.closing((): void => w.devices[1].store.close());
		w.fundOpening();
		return w;
	}

	function walletOf(): Openings['devices'][0] {
		const { mnemonic, binding } = generateFinalGeneration(6);
		const seed = mnemonicToSeedSync(mnemonic);
		const file = join(s.dir(), 'wallet');
		const store = SqliteStorage.createFinalWallet(file, binding);
		s.closing((): void => store.close());
		return {
			party: boundParticipant(bip32RootFromSeed(seed), 1, binding),
			seed,
			mnemonic,
			file,
			store
		};
	}

	const devicesOf = (w: Openings): ITypeDevice[] =>
		w.devices.map(
			({ store, party }): ITypeDevice => ({ store, root: party.root })
		);
	/** The wallet of `w` pays over that channel, and the payment stays in flight. */
	const offer = (w: Openings): ReturnType<typeof assetHtlcAdd> =>
		assetHtlcAdd(devicesOf(w), w.id, { payment: true });

	it('names the channels with a payment, that the payment is why, and what ends it', async (): Promise<void> => {
		const wallet = walletOf();
		const paying = channelOf(wallet, 1);
		const idle = channelOf(wallet, 2);
		await offer(paying);
		const { store, party } = paying.devices[0];
		const host = completeRecoveryHost();
		const refusal = refusedStart(store, party.root, undeclared(host));
		expect(refusal.code).to.equal('AUXILIARY_PROVIDER_REQUIRED');
		expect(refusal.paymentsUndeclared).to.equal(true);
		expect(refusal.channelIds).to.deep.equal([paying.id]);
		expect(refusal.message).to.equal(
			`Storage holds 1 asset channel(s) with a payment in flight ` +
				`(${paying.id}) and the configured auxiliaryChannels provider does ` +
				'not declare assetSplicePaymentsVersion, so nothing would bring ' +
				'such a payment to its end; refusing to start until the provider ' +
				'declares it again'
		);
		// With no provider the payment is not the reason, and both are named.
		const none = refusedStart(store, party.root);
		expect(none.paymentsUndeclared).to.equal(false);
		expect(none.channelIds).to.deep.equal([paying.id, idle.id].sort());
	});

	it('an HTLC that the host added in a round of its own is no payment, neither in flight nor as the round adds it', async (): Promise<void> => {
		const w = channelOf(walletOf(), 1);
		const devices = devicesOf(w);
		const { store, party } = w.devices[0];
		const answer = (): StartAnswer =>
			startAnswer(store, party.root, undeclared(completeRecoveryHost()));
		await assetHtlcRound(devices, w.id, { payment: true });
		expect(answer(), 'a payment, settled').to.equal('starts');
		const { htlcId } = await assetHtlcAdd(devices, w.id, {
			preimage: Buffer.alloc(32, 0x5f)
		});
		const head = store.assetSpliceUpdateHead(w.id);
		expect(head.committed?.htlcs).to.have.length(1);
		expect(answer(), 'its own, in flight').to.equal('starts');
		store
			.assetSpliceUpdateBatch(
				w.id,
				party.root,
				head.nextNumber,
				[
					{
						kind: 'add',
						htlc: {
							offeredBy: 'local',
							id: htlcId + 1n,
							amountMsat: 5000000n,
							cltvExpiry: 601000,
							paymentHash: Buffer.alloc(32, 0x60),
							allocations: [{ assetId: HTLC_ASSET_ID, units: 1n }]
						}
					}
				],
				(): number => 600000
			)
			.offer();
		expect(
			store.assetSpliceUpdateHead(w.id).inProgress?.changes
		).to.have.length(1);
		expect(answer(), 'its own, being added').to.equal('starts');
	});

	it("records that do not read refuse nobody beside a host that runs the channel, a payment's or a conversion's", async (): Promise<void> => {
		const w = channelOf(walletOf(), 1);
		await offer(w);
		const { store, party } = w.devices[0];
		store.appendAssetSpliceEvent(w.id, store.readAssetSpliceJournal(w.id), {
			kind: 'asset-update-secured',
			id: w.id,
			height: '9',
			digest: '00'.repeat(32)
		});
		expect((): unknown => store.assetSpliceUpdateHead(w.id)).to.throw(
			'Invalid secured asset update round'
		);
		expect(
			startAnswer(store, party.root, undeclared(completeRecoveryHost()))
		).to.equal('starts');

		const other = channelOf(walletOf(), 1);
		const [device] = other.devices;
		plantConversionEvent(device.store, other.id, { kind: 'conversion-later' });
		expect(
			[undefined, undeclared(completeRecoveryHost())].map(
				(auxiliary): StartAnswer =>
					startAnswer(device.store, device.party.root, auxiliary)
			)
		).to.deep.equal(['unread', 'starts']);
	});

	it("a channel closed by force with a payment in it is refused until a host that declares payments has brought this side's outputs home", async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const c = await sponsorWorld(s, {
				generation: 6,
				coins: { S: [50_000, 50_000] }
			});
			try {
				payBalances(c);
				const { S, R } = c;
				await pay(c, 0, true);
				const expiry = expiryOf(c, 0);
				const parent: Transaction = c.exit(R);
				const [balance] = c
					.claimsOf(S, parent, 10)
					.filter((x): boolean => !!x.assetBalanceOutput);
				await c.mine(parent);
				await c.mineSpend(S, outpointOf(parent, balance.outputIndex));
				expect(answersOf(c, S), 'closed').to.deep.equal(IN_FLIGHT);
				await c.advanceTo(expiry + 1);
				const last = await c.mineSpend(
					S,
					outpointOf(parent, outputOfValue(parent, carrierSat(0)))
				);
				await c.advanceTo(last + 5);
				expect(answersOf(c, S), 'a block short').to.deep.equal(IN_FLIGHT);
				await c.advanceTo(last + 6);
				expect(answersOf(c, S), 'home').to.deep.equal([
					'starts',
					'starts',
					'starts'
				]);
				// The records keep the payment for good.
				expect(
					c.store(S).assetSpliceUpdateHead(c.w.p.id).committed?.htlcs
				).to.have.length(1);
			} finally {
				c.close();
			}
		});
	});

	it('a force close with no payment in it has no end beside a host that does not declare payments, which starts; one that does ends it', async (): Promise<void> => {
		await withPaymentsSwitch(async (): Promise<void> => {
			const c = await sponsorWorld(s, { generation: 6 });
			try {
				payBalances(c);
				const { S } = c;
				const host = c.w.p.dualFunding[S] as {
					assetSplicePaymentsVersion?: 1;
				};
				delete host.assetSplicePaymentsVersion;
				await c.restart(S);
				const parent = c.exit(S);
				const [balance] = c
					.claimsOf(S, parent, 10)
					.filter((x): boolean => !!x.assetBalanceOutput);
				const h = await c.mine(parent);
				await c.advanceTo(h + balance.relativeDelay - 1);
				const last = await c.mineSpend(
					S,
					outpointOf(parent, balance.outputIndex)
				);
				await c.advanceTo(last + 6);
				expect(answersOf(c, S), '6 deep').to.deep.equal(NONE_IN_FLIGHT);
				await c.restart(S);
				await c.advanceTo(last + 100);
				expect(answersOf(c, S), 'long after').to.deep.equal(NONE_IN_FLIGHT);
				host.assetSplicePaymentsVersion = 1;
				await c.restart(S);
				await c.advanceTo(last + 101);
				expect(answersOf(c, S), 'declared').to.deep.equal([
					'starts',
					'starts',
					'starts'
				]);
			} finally {
				c.close();
			}
		});
	});
});
