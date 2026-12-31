/**
 * Under mainnet's rules, what the row of a closed channel calls `left` and what
 * its claims do agree. Nothing is sent for what stays behind, and no coin of the
 * wallet is asked for or set aside. What the row does not call `left` comes home
 * once blocks cost 1 sat/vB, however small it is.
 */
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { assetClose } from './helpers/closed-asset';
import { plainClose, type Watched } from './helpers/closed-channel';
import { conversionInit } from './helpers/conversion-managers';
import { twoDigits, type ExitWorld } from './helpers/final-exit-world';

const byUs = (w: ExitWorld): unknown => w.forceClose();
const byPeer = (w: ExitWorld): unknown => w.chain.admit(w.peers);

/** Every coin that the wallet is asked to set aside from now on. */
function setAside({ fees: { wallet } }: ExitWorld): string[] {
	const freeze = wallet.freezeUtxoIfUnfrozen!.bind(wallet);
	const asked: string[] = [];
	wallet.freezeUtxoIfUnfrozen = (o): ReturnType<typeof freeze> => {
		asked.push(`${o.txid}:${o.index}`);
		return freeze(o);
	};
	return asked;
}

/** Each payment of a close by its sats, and what became of it. */
const payments = (x: Watched): string[] =>
	x.row
		.closeStatus!.outputs!.filter(({ kind }) => kind !== 'balance')
		.map(
			({ kind, valueSats, left, spendingHeight }) =>
				`${kind} ${valueSats} ` +
				(left ? 'left' : spendingHeight ? 'home' : 'waits')
		);

describe('What a closed channel leaves behind', function () {
	this.timeout(180_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('closed-rest-');
	});
	afterEach((): void => s.release());

	for (const [whose, act, sat, received] of [
		["this side's", byUs, 521, 551],
		["the peer's", byPeer, 586, 586]
	] as const)
		it(`is what no claim is made for and no coin is set aside for, on ${whose} commitment`, async () => {
			const close = async (
				more: number
			): Promise<{ became: string[]; claims: number; coins: string[] }> => {
				let coins: string[] = [];
				const x = await plainClose(s, {
					options: {
						rules: true,
						reserves: true,
						coins: [200_000],
						payments: [
							{ sat: sat + more, expiry: 203 },
							{ received: true, sat: received + more, expiry: 400 }
						]
					},
					before: (w) => (coins = setAside(w)),
					act
				});
				await x.mine(75);
				expect(x.row.closeStatus!.over).to.equal(true);
				const became = payments(x);
				const of = act === byUs ? x.w.ours : x.w.peers;
				const small = (at: number): boolean =>
					[sat + more, received + more].includes(of.outs[at].value);
				const claims = new Set(
					x.w
						.take()
						.flatMap(({ tx }) => tx?.ins ?? [])
						.filter(
							({ hash, index }) => hash.equals(of.getHash()) && small(index)
						)
						.map(({ index }) => index)
				);
				x.w.stop();
				s.release();
				s = scratch('closed-rest-');
				return { became, claims: claims.size, coins };
			};
			const { became, claims, coins } = await close(0);
			expect(became).to.have.members([
				`sent ${sat} left`,
				`received ${received} left`
			]);
			expect({ claims, coins }).to.deep.equal({ claims: 0, coins: [] });
			const next = await close(1);
			expect(next.became).to.have.members([
				`sent ${sat + 1} home`,
				`received ${received + 1} home`
			]);
			expect(next.claims).to.equal(2);
			expect(next.coins.length > 0).to.equal(act === byUs);
		});

	/** An asset channel with one payment without units, which this side closed. */
	const bare = (
		sat: number,
		received: boolean,
		estimate = 1
	): Promise<Watched> =>
		assetClose(s, {
			options: { rules: true, estimate },
			payments: [
				{
					n: 0,
					...(received && { received }),
					sat,
					units: 0n,
					expiry: received ? 400 : 230
				}
			],
			act: byUs
		});

	for (const received of [false, true])
		it(`is nothing of a payment of 411 sats without units that this side ${
			received ? 'received' : 'sent'
		} on an asset channel`, async () => {
			const x = await bare(411, received);
			await x.mine(100);
			expect(payments(x)).to.deep.equal([
				`${received ? 'received' : 'sent'} 411 home`
			]);
			expect(x.row.closeStatus!.over).to.equal(true);
		});

	it('comes home from such a payment 1 sat/vB above the estimate, once the server has refused that', async () => {
		const x = await bare(9_000, true, 20);
		await x.mine(2);
		const at = x.row.closeStatus!.outputs!.find(
			({ kind }) => kind === 'received'
		)!;
		// The estimate has lost the decimals of the server's floor.
		x.w.floor = 20.02;
		x.w.take();
		await x.w.block(62);
		const name = `spend of output ${at.vout} of ${x.w.claimOf(
			x.w.ours,
			9_000
		)}`;
		const claims = x.w.take().filter(({ what }) => what === name);
		expect(
			claims.map(({ fee, tx, said }) => [
				twoDigits(fee! / tx!.virtualSize()),
				said.split(':')[0]
			])
		).to.deep.equal([
			[20, 'refused'],
			[21, 'taken']
		]);
	});
});
