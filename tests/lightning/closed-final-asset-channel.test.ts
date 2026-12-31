/**
 * What the daemon says of an asset channel that has closed, block by block: the
 * sats under units until the wallet host has them, those without units until
 * the wallet has them, and when nothing more is to come (#2439). The lines are
 * read as in `closed-final-channel.test.ts`; `*` is an output with units.
 */
import { expect } from 'chai';
import { assetCloseUnitSats } from '../../src/lightning/storage/asset-close';
import { SCRIPTS } from './helpers/asset-close-run';
import { HOST_OUTPUT } from './helpers/asset-payments-sponsor';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import {
	agreedAssetClose,
	assetClose,
	payoutHost,
	type IAssetClose
} from './helpers/closed-asset';
import { Trail, type Watched } from './helpers/closed-channel';
import { conversionInit } from './helpers/conversion-managers';
import { idle, named, type ExitWorld } from './helpers/final-exit-world';

const byUs = (w: ExitWorld): unknown => w.forceClose();
const byPeer = (w: ExitWorld): unknown => w.chain.admit(w.peers);

interface IEnd extends IAssetClose {
	name: string;
	/** Each change from the close on. */
	trail: string[];
}

const ENDS: IEnd[] = [
	{
		name: 'this side',
		act: byUs,
		trail: [
			'200 FORCE_CLOSED | C 88275 | local user asset seen pending | balance* 88275 block',
			'201 FORCE_CLOSED | C 88275 | local user asset 201 sweeping | balance* 88275 time from 262',
			'261 FORCE_CLOSED | C 88275 | local user asset 201 sweeping | balance* 88275 block claimed',
			'262 FORCE_CLOSED | nothing | local user asset 201 sweeping | balance* 88275 depth claimed 262',
			'268 FORCE_CLOSED | nothing | local user asset 201 sweeping over | balance* 88275 claimed 262'
		]
	},
	{
		name: 'the peer',
		act: byPeer,
		trail: [
			'200 FORCE_CLOSED | C 88275 | remote asset seen pending | balance* 88275 block',
			'201 FORCE_CLOSED | C 88275 | remote asset 201 sweeping | balance* 88275 block claimed',
			'202 FORCE_CLOSED | nothing | remote asset 201 sweeping | balance* 88275 depth claimed 202',
			'208 FORCE_CLOSED | nothing | remote asset 201 sweeping over | balance* 88275 claimed 202'
		]
	}
];

/** The daemon's lines from the close on, for `blocks` blocks. */
async function linesOf(x: Watched, blocks: number): Promise<string[]> {
	const first = `${x.w.chain.height} ${x.line}`;
	await x.mine(blocks);
	return [first, ...x.take()];
}

/** What the wallet host is told. */
const recovered = ({ w }: Watched): boolean | undefined =>
	w.started!.node.getAuxiliaryChannelInfo(Buffer.from(w.id, 'hex'))
		?.closeRecovered;

describe('A closed asset channel', function () {
	this.timeout(300_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('closed-asset-');
	});
	afterEach((): void => {
		s.release();
	});

	for (const { name, trail, ...end } of ENDS)
		describe(`by ${name}`, () => {
			new Trail(trail).checks(() => assetClose(s, end));
		});

	const TOGETHER = [
		'600000 CLOSED | C 330 O 88806 | cooperative user asset seen pending | balance 88806 block, balance* 330 block',
		'600001 CLOSED | C 330 O 88806 | cooperative user asset 600001 sweeping | balance 88806 depth, balance* 330 depth',
		'600007 CLOSED | O 88806 | cooperative user asset 600001 sweeping over | balance 88806, balance* 330'
	];
	describe('by both', () => {
		new Trail(TOGETHER).checks(() => agreedAssetClose(s, { side: 0 }));
	});

	it('that the other side asked for, or that was a bitcoin channel before', async () => {
		const other = await agreedAssetClose(s, { side: 1 });
		expect(await linesOf(other, 7)).to.deep.equal([
			'600000 CLOSED | C 330 O 49670 | cooperative asset seen pending | balance 49670 block, balance* 330 block',
			'600001 CLOSED | C 330 O 49670 | cooperative asset 600001 sweeping | balance 49670 depth, balance* 330 depth',
			'600007 CLOSED | O 49670 | cooperative asset 600001 sweeping over | balance 49670, balance* 330'
		]);
		other.w.stop();
		const era = await agreedAssetClose(s, { side: 0, kind: 'era' });
		expect(await linesOf(era, 7)).to.deep.equal(TOGETHER);
	});

	it("pays its bitcoin to an address that is not the wallet's: the sats under units alone are still counted", async () => {
		const x = await agreedAssetClose(s, { side: 0, foreign: true });
		expect(await linesOf(x, 7)).to.deep.equal(
			TOGETHER.map((line) =>
				line.replace('C 330 O 88806', 'C 330').replace('| O 88806', '| nothing')
			)
		);
	});

	it('knows what lies under its units however the host divided the sats', async () => {
		for (const side of [0, 1] as const) {
			const { w } = await agreedAssetClose(s, { side });
			const close = named(w, 'the close');
			const under = (): number =>
				assetCloseUnitSats(
					w.store,
					w.id,
					close,
					SCRIPTS[side],
					SCRIPTS[1 - side]
				);
			expect(under()).to.equal(330);
			// The acceptor's bitcoin goes under its units too.
			close.outs.find(({ script }) => script.equals(SCRIPTS[1]))!.script =
				HOST_OUTPUT;
			expect(under()).to.equal(side ? 50_000 : 330);
			w.stop();
		}
	});

	it('stays in one figure when its agreed close is gone, an exit is asked for and the server answers in part', async () => {
		const x = await agreedAssetClose(s, { side: 0, options: { rules: true } });
		x.w.forceClose();
		await idle();
		x.w.floor = 50;
		x.w.leaveUnread(x.w.funding, x.w.fundingIndex, ['listUnspent']);
		x.w.forgetAll();
		await x.w.block(2);
		expect(x.line).to.equal(
			'CLOSED | C 90000 | exit package | cooperative user unseen pending | ?'
		);
		x.w.answerAll();
		await x.w.block();
		expect(x.line).to.equal('FORCE_CLOSED | C 90000 | exit package');
	});

	it('claims its balance also when it cannot read whether a payment was settled', async () => {
		const x = await assetClose(s, {
			payments: [
				{ n: 0, received: true, held: true, sat: 7_000, units: 0n, expiry: 250 }
			]
		});
		Object.assign(x.w.started!.node, {
			decidedProfilePreimage: (): never => {
				throw new Error('test: it cannot be read');
			}
		});
		byPeer(x.w);
		await x.mine(1);
		expect(x.line).to.equal(
			'FORCE_CLOSED | U 7000 C 88085 | remote asset 201 sweeping | balance* 88085 block claimed, received 7000 open preimage until 250'
		);
	});

	it('keeps its balance in the figure while no server has the agreed close', async () => {
		const x = await agreedAssetClose(s, {
			side: 0,
			before: (w) => {
				w.refuse = (): string => 'no';
			}
		});
		expect(await linesOf(x, 2)).to.deep.equal([
			'600000 CLOSED | C 90000 | cooperative user unseen pending | ?'
		]);
		x.w.chain.admit(named(x.w, 'the close'));
		await idle();
		expect(x.take()).to.deep.equal([
			'600002 CLOSED | C 330 O 88806 | cooperative user asset seen pending | balance 88806 block, balance* 330 block'
		]);
	});

	it("pays this side's bitcoin to the wallet where all its units are in a payment", async () => {
		const all: IAssetClose = {
			bare: true,
			payments: [{ n: 0, sat: 40_000, units: 3n, expiry: 230 }]
		};
		const peers = await assetClose(s, { ...all, act: byPeer });
		expect(await linesOf(peers, 40)).to.deep.equal([
			'200 FORCE_CLOSED | U 40000 C 48085 | remote asset seen pending | balance 48085 block, sent* 40000 open block',
			'201 FORCE_CLOSED | U 40000 O 46915 | remote asset 201 sweeping | balance 48085 block claimed, sent* 40000 open time from 231',
			'202 FORCE_CLOSED | U 40000 O 46915 | remote asset 201 sweeping | balance 48085 depth claimed 202, sent* 40000 open time from 231',
			'208 FORCE_CLOSED | U 40000 O 46915 | remote asset 201 sweeping | balance 48085 claimed 202, sent* 40000 open time from 231',
			'230 FORCE_CLOSED | C 40000 O 46915 | remote asset 201 sweeping | balance 48085 claimed 202, sent* 40000 block claimed',
			'231 FORCE_CLOSED | O 46915 | remote asset 201 sweeping | balance 48085 claimed 202, sent* 40000 depth claimed 231',
			'237 FORCE_CLOSED | O 46915 | remote asset 201 sweeping over | balance 48085 claimed 202, sent* 40000 claimed 231'
		]);
		peers.w.stop();
		const ours = await assetClose(s, { ...all, act: byUs });
		expect(await linesOf(ours, 100)).to.deep.equal([
			'200 FORCE_CLOSED | U 40000 C 48085 | local user asset seen pending | balance 48085 block, sent* 40000 open block',
			'201 FORCE_CLOSED | U 40000 C 48085 | local user asset 201 sweeping | balance 48085 time from 262, sent* 40000 open time from 231',
			'230 FORCE_CLOSED | C 88085 O -2690 | local user asset 201 sweeping | balance 48085 time from 262, sent* 2nd 40000 block',
			'231 FORCE_CLOSED | C 88085 O -2690 | local user asset 201 sweeping | balance 48085 time from 262, sent* 2nd 40000 time from 292',
			'261 FORCE_CLOSED | C 40000 O 44145 | local user asset 201 sweeping | balance 48085 block claimed, sent* 2nd 40000 time from 292',
			'262 FORCE_CLOSED | C 40000 O 44145 | local user asset 201 sweeping | balance 48085 depth claimed 262, sent* 2nd 40000 time from 292',
			'268 FORCE_CLOSED | C 40000 O 44145 | local user asset 201 sweeping | balance 48085 claimed 262, sent* 2nd 40000 time from 292',
			'291 FORCE_CLOSED | C 40000 O 44145 | local user asset 201 sweeping | balance 48085 claimed 262, sent* 2nd 40000 block claimed',
			'292 FORCE_CLOSED | O 44145 | local user asset 201 sweeping | balance 48085 claimed 262, sent* 2nd 40000 depth claimed 292',
			'298 FORCE_CLOSED | O 44145 | local user asset 201 sweeping over | balance 48085 claimed 262, sent* 2nd 40000 claimed 292'
		]);
	});

	it('ends, for the wallet host too, with a rest that is too small to pay for its claim', async () => {
		const small: IAssetClose = {
			bare: true,
			payments: [{ n: 0, sat: 86_635, units: 3n, expiry: 230 }]
		};
		const peers = await assetClose(s, { ...small, act: byPeer });
		expect(await linesOf(peers, 40)).to.deep.equal([
			'200 FORCE_CLOSED | U 86635 | remote asset seen pending | balance 1450 left, sent* 86635 open block',
			'201 FORCE_CLOSED | U 86635 | remote asset 201 sweeping | balance 1450 left, sent* 86635 open time from 231',
			'230 FORCE_CLOSED | C 86635 | remote asset 201 sweeping | balance 1450 left, sent* 86635 block claimed',
			'231 FORCE_CLOSED | nothing | remote asset 201 sweeping | balance 1450 left, sent* 86635 depth claimed 231',
			'237 FORCE_CLOSED | nothing | remote asset 201 sweeping over | balance 1450 left, sent* 86635 claimed 231'
		]);
		expect(recovered(peers)).to.equal(true);
		peers.w.stop();
		const ours = await assetClose(s, { ...small, act: byUs });
		expect(await linesOf(ours, 100)).to.deep.equal([
			'200 FORCE_CLOSED | U 86635 | local user asset seen pending | balance 1450 left, sent* 86635 open block',
			'201 FORCE_CLOSED | U 86635 | local user asset 201 sweeping | balance 1450 left, sent* 86635 open time from 231',
			'230 FORCE_CLOSED | C 86635 O -2690 | local user asset 201 sweeping | balance 1450 left, sent* 2nd 86635 block',
			'231 FORCE_CLOSED | C 86635 O -2690 | local user asset 201 sweeping | balance 1450 left, sent* 2nd 86635 time from 292',
			'291 FORCE_CLOSED | C 86635 O -2690 | local user asset 201 sweeping | balance 1450 left, sent* 2nd 86635 block claimed',
			'292 FORCE_CLOSED | O -2690 | local user asset 201 sweeping | balance 1450 left, sent* 2nd 86635 depth claimed 292',
			'298 FORCE_CLOSED | O -2690 | local user asset 201 sweeping over | balance 1450 left, sent* 2nd 86635 claimed 292'
		]);
		expect(recovered(ours)).to.equal(true);
	});

	it('is not over while the wallet host does not take the units', async () => {
		const host = payoutHost();
		host.busy = true;
		const x = await assetClose(s, { host, act: byPeer });
		expect(await linesOf(x, 15)).to.deep.equal([
			'200 FORCE_CLOSED | C 88275 | remote asset seen pending | balance* 88275 block',
			'201 FORCE_CLOSED | C 88275 | remote asset 201 sweeping | balance* 88275 block claimed',
			'202 FORCE_CLOSED | C 88275 | remote asset 201 sweeping | balance* 88275 host claimed 202'
		]);
		host.busy = undefined;
		await x.mine(1);
		expect(x.take()).to.deep.equal([
			'216 FORCE_CLOSED | nothing | remote asset 201 sweeping over | balance* 88275 claimed 202'
		]);
		x.w.stop();
		const agreed = payoutHost();
		agreed.busy = true;
		const both = await agreedAssetClose(s, { side: 0, host: agreed });
		expect((await linesOf(both, 10)).slice(2)).to.deep.equal([
			'600007 CLOSED | C 330 O 88806 | cooperative user asset 600001 sweeping | balance 88806, balance* 330 host'
		]);
		agreed.busy = undefined;
		await both.mine(1);
		expect(both.take()).to.deep.equal([
			'600011 CLOSED | O 88806 | cooperative user asset 600001 sweeping over | balance 88806, balance* 330'
		]);
	});

	it('says that a claim waits for a coin of the wallet, and names the commitment feerate', async () => {
		const own = await assetClose(s, {
			options: { coins: [] },
			payments: [{ n: 1, received: true, sat: 9_000, units: 1n, expiry: 240 }],
			act: byUs
		});
		expect(own.row.feeratePerKw).to.equal(1_101);
		expect((await linesOf(own, 2))[1]).to.equal(
			'201 FORCE_CLOSED | C 97085 | local user asset 201 sweeping | balance* 88085 time from 262, received* 9000 coin until 240'
		);
		own.w.stop();
		// The claim on the peer's commitment asks for one in its own words.
		const peers = await assetClose(s, {
			options: { coins: [] },
			payments: [{ n: 1, received: true, sat: 1_000, units: 1n, expiry: 240 }],
			act: byPeer
		});
		expect((await linesOf(peers, 2)).slice(1)).to.deep.equal([
			'201 FORCE_CLOSED | C 89085 | remote asset 201 sweeping | balance* 88085 block claimed, received* 1000 coin until 240',
			'202 FORCE_CLOSED | C 1000 | remote asset 201 sweeping | balance* 88085 depth claimed 202, received* 1000 coin until 240'
		]);
	});
});
