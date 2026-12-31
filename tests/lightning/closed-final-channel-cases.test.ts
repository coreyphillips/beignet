/**
 * A closed plain final channel, one case at a time: what the table of
 * `closed-final-channel.test.ts` leaves out. The lines are read the same way.
 */
import { expect } from 'chai';
import { address, networks, Transaction } from 'bitcoinjs-lib';
import type { IChainBackend } from '../../src/lightning/chain/chain-watcher';
import { finalOpeningOutputClaims } from '../../src/lightning/chain/final-output-claims';
import { FinalUpdateDataLossError } from '../../src/lightning/storage/final-channel-updates';
import {
	electrumScriptHash,
	type TestChainBackend
} from './helpers/auxiliary-chain';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { PAYMENTS, plainClose, Watched } from './helpers/closed-channel';
import { conversionInit } from './helpers/conversion-managers';
import {
	exitWorld,
	idle,
	named,
	preimageOf,
	type ExitWorld
} from './helpers/final-exit-world';

const byPeer = (w: ExitWorld): unknown => w.chain.admit(w.peers);
const byUs = (w: ExitWorld): unknown => w.forceClose();
const ROW = 'final-close/';

/** A spend of output `value` of `parent` that the peer's own wallet builds. */
function peersClaim(
	w: ExitWorld,
	parent: Transaction,
	value: number
): Transaction {
	const { stores, sides, id } = w.pair;
	const claim = finalOpeningOutputClaims(
		{ storage: stores[1], root: sides[1].root },
		Buffer.from(id, 'hex'),
		parent,
		Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 9)]),
		10,
		undefined,
		undefined,
		() => preimageOf(0)
	).find(({ outputIndex }) => parent.outs[outputIndex].value === value);
	return claim!.tx!;
}

/** The server says `how` about one output, until the returned call. */
function about(
	{ w }: Watched,
	{ txid, vout }: { txid: string; vout?: number },
	how: () => never[]
): () => void {
	const backend = w.started!.backend as TestChainBackend &
		Pick<Required<IChainBackend>, 'listUnspent'>;
	const { getScriptHashHistory, listUnspent } = backend;
	const hash = electrumScriptHash(
		w.chain.transaction(txid)!.outs[vout!].script
	);
	backend.getScriptHashHistory = async (
		script
	): ReturnType<typeof getScriptHashHistory> =>
		script === hash ? how() : getScriptHashHistory.call(backend, script);
	backend.listUnspent = async (script): ReturnType<typeof listUnspent> =>
		script === hash ? how() : listUnspent.call(backend, script);
	return (): void =>
		void Object.assign(backend, { getScriptHashHistory, listUnspent });
}

describe('A closed plain final channel, case by case', function () {
	this.timeout(120_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('closed-cases-');
	});
	afterEach((): void => {
		s.release();
	});

	it('says which transaction closed it, and where each output of this side is', async () => {
		const at = (tx: Transaction, value: number): object => ({
			txid: tx.getId(),
			vout: tx.outs.findIndex((out) => out.value === value),
			valueSats: value
		});
		const peers = await plainClose(s, { act: byPeer });
		await peers.mine(2);
		const { spendingTxid } = peers.row.closeStatus!.outputs![0];
		expect(
			peers.w.chain.transaction(spendingTxid!)?.outs[0].script
		).to.deep.equal(peers.w.fees.script);
		expect(peers.row.closeStatus).to.deep.equal({
			closer: 'remote',
			closingTxid: peers.w.peers.getId(),
			broadcast: true,
			confirmationHeight: 201,
			resolution: 'sweeping',
			outputs: [
				{
					...at(peers.w.peers, 89_050),
					kind: 'balance',
					waitsFor: 'depth',
					spendingTxid,
					spendingHeight: 202
				}
			],
			over: false
		});
		peers.w.stop();

		const ours = await plainClose(s, { act: byUs });
		await ours.mine(1);
		expect(ours.row.closeStatus).to.deep.equal({
			closer: 'local',
			reason: 'user',
			closingTxid: ours.w.ours.getId(),
			broadcast: true,
			confirmationHeight: 201,
			resolution: 'sweeping',
			fundsAvailableHeight: 262,
			outputs: [
				{
					...at(ours.w.ours, 89_050),
					kind: 'balance',
					waitsFor: 'time',
					fromHeight: 262
				}
			],
			over: false
		});
		ours.w.stop();

		const both = await plainClose(s, {
			before: (w) => w.closeTogether([600, 300])
		});
		await both.mine(1);
		const close = named(both.w, 'our close');
		expect(both.row.closeStatus).to.deep.equal({
			closer: 'cooperative',
			closingTxid: close.getId(),
			broadcast: true,
			confirmationHeight: 201,
			resolution: 'sweeping',
			outputs: [
				{
					...at(close, 89_595),
					kind: 'balance',
					address: address.fromOutputScript(
						both.wallet.scripts[1],
						networks.regtest
					),
					waitsFor: 'depth'
				}
			],
			over: false
		});
	});

	it('names the version of an agreed close that a block has, also when a reorganisation lets the other one in', async () => {
		const x = await plainClose(s, {
			before: (w) => w.closeTogether([300, 600]),
			act: (w) => w.chain.admit(named(w, "the peer's close"))
		});
		const [ours, peers] = ['our close', "the peer's close"].map((name) =>
			named(x.w, name)
		);
		const seen = (): unknown[] => [x.line, x.row.closeStatus!.closingTxid];
		await x.mine(2);
		expect(seen()).to.deep.equal([
			'CLOSED | O 90000 | cooperative 201 sweeping | balance 90000 depth',
			peers.getId()
		]);
		await x.w.reorganise(2, true);
		expect(seen()).to.deep.equal([
			'CLOSED | P 90000 | cooperative unseen pending | ?',
			undefined
		]);
		await x.w.mine(ours);
		expect(seen()).to.deep.equal([
			'CLOSED | O 89797 | cooperative 201 sweeping | balance 89797 depth',
			ours.getId()
		]);
		await x.restart();
		await x.mine(6);
		expect(x.line).to.equal(
			'CLOSED | O 89797 | cooperative 201 sweeping over | balance 89797'
		);
	});

	it('goes from one version of an agreed close to the other', async () => {
		const x = await plainClose(s, {
			before: (w) => w.closeTogether([300, 600]),
			act: (w) => w.chain.admit(named(w, "the peer's close"))
		});
		expect(x.line).to.equal(
			'CLOSED | O 90000 | cooperative seen pending | balance 90000 block'
		);
		const ours = named(x.w, 'our close');
		x.w.forget(named(x.w, "the peer's close").getId());
		await x.w.mine(ours);
		expect(x.line).to.equal(
			'CLOSED | O 89797 | cooperative 201 sweeping | balance 89797 depth'
		);
		expect(x.row.closeStatus!.outputs![0].txid).to.equal(ours.getId());
	});

	it('is open again once its close is gone, also after a restart', async () => {
		const x = await plainClose(s, { act: byPeer });
		await x.mine(1);
		await x.w.reorganise(1, true);
		expect(x.line).to.equal('AWAITING_REESTABLISH | L 90000');
		x.w.stop();
		await x.start((): void => {
			expect(x.line, 'before the first read').to.equal(
				'AWAITING_FUNDING_CONFIRMED | L 90000'
			);
		});
		expect(x.line).to.equal('AWAITING_REESTABLISH | L 90000');
	});

	it('counts an agreed close to a foreign address nowhere', async () => {
		const x = await plainClose(s, {
			before: (w) => w.closeTogether([600, 300]),
			foreign: true
		});
		await x.mine(7);
		expect(x.take()).to.deep.equal([
			'201 CLOSED | nothing | cooperative 201 sweeping | balance 89595 depth',
			'207 CLOSED | nothing | cooperative 201 sweeping over | balance 89595'
		]);
	});

	it('counts what came home until the wallet has heard of it, and is not over before', async () => {
		const x = await plainClose(s, { act: byPeer });
		await x.mine(1);
		const sweep = x.row.closeStatus!.outputs![0].spendingTxid!;
		x.wallet.unheard.add(sweep);
		await x.mine(8);
		expect(x.take().slice(-1)).to.deep.equal([
			'208 FORCE_CLOSED | P 89050 | remote 201 sweeping | balance 89050 claimed 202'
		]);
		x.wallet.unheard.delete(sweep);
		expect(x.line).to.equal(
			'FORCE_CLOSED | O 87880 | remote 201 sweeping over | balance 89050 claimed 202'
		);
	});

	it('finds a close that came while the wallet was off', async () => {
		const seen: string[] = [];
		const x = await plainClose(s, { act: undefined });
		x.w.stop();
		x.w.chain.height = 205;
		x.w.inBlock(x.w.peers, 195);
		await x.start(() => seen.push(x.line));
		expect([...seen, x.line]).to.deep.equal([
			'AWAITING_FUNDING_CONFIRMED | L 90000',
			'FORCE_CLOSED | O 87880 | remote 195 sweeping | balance 89050 block claimed'
		]);
	});

	/** Up to a height, over blocks in which nothing happens but at 261, where this side's balance is due. */
	async function to(x: Watched, height: number): Promise<void> {
		for (const stop of [261, 262, height])
			if (stop <= height && stop > x.w.chain.height) {
				x.w.chain.height = stop - 1;
				await x.w.mine();
			}
	}

	/** As in the file of a wallet that closed the channel with a release before this. */
	async function withoutRow(x: Watched): Promise<string[]> {
		const seen: string[] = [];
		x.w.stop();
		x.w.store.deleteMetadata(ROW + x.w.id);
		await x.start(() => seen.push(x.line));
		return [...seen, x.line];
	}

	it('gives a wallet that closed with an earlier release the same answer', async () => {
		const resolved = 'resolved over | balance 89050 claimed';
		for (const [act, steps] of [
			[
				byUs,
				[
					[201, '| P 90000 | local', ''],
					[269, '| P 90000 O 87800 | local', 'sweeping over'],
					[400, '| P 90000 O 87800 | local', resolved]
				]
			],
			[byPeer, [[400, '| L 90000 O 87880', resolved]]]
		] as const) {
			const x = await plainClose(s, { act });
			await x.mine(1);
			for (const [height, early, late] of steps) {
				await to(x, height);
				const { line } = x;
				expect(line).to.contain(late);
				const [before, after] = await withoutRow(x);
				expect(before).to.contain(early);
				// Only why it closed the channel nobody knows any more.
				expect(after).to.equal(line.replace('local user', 'local'));
			}
			x.w.stop();
		}
		const both = await plainClose(s, {
			before: (w) => w.closeTogether([600, 300])
		});
		for (const height of [201, 400]) {
			await to(both, height);
			const { line } = both;
			expect(await withoutRow(both)).to.deep.equal([
				'CLOSED | O 89595 | cooperative unseen pending | ?',
				line
			]);
		}
	});

	it('stays in one figure when its agreed close is gone, an exit is asked for and the server answers in part', async () => {
		const x = await plainClose(s, {
			options: { rules: true },
			before: (w) => w.closeTogether([600, 300])
		});
		// The server has the close, so it takes no commitment.
		x.w.forceClose();
		await idle();
		x.w.floor = 50;
		x.w.leaveUnread(x.w.funding, x.w.fundingIndex, ['listUnspent']);
		x.w.forgetAll();
		await x.w.block(2);
		expect(x.line).to.equal(
			'CLOSED | P 90000 | exit package | cooperative user unseen pending | ?'
		);
		x.w.answerAll();
		await x.w.block();
		expect(x.line).to.equal('FORCE_CLOSED | P 90000 | exit package');
	});

	it('is not over again by blocks alone once a reorganisation took the close, also while the wallet was off', async () => {
		for (const wallet of ['on', 'started again', 'off']) {
			const x = await plainClose(s, { act: byPeer });
			await x.mine(8);
			expect(x.line).to.contain(' 201 sweeping over ');
			if (wallet === 'off') x.w.stop();
			x.w.outage = true;
			await x.w.reorganise(9, true);
			if (wallet === 'started again') x.w.stop();
			if (wallet !== 'on') await x.start();
			for (let blocks = 0; blocks < 12; blocks++) {
				const { over } = x.w.row.closeStatus!;
				expect(over, `${wallet}, at ${x.w.chain.height}`).to.equal(false);
				await x.w.mine();
			}
			x.w.outage = false;
			await x.w.block();
			expect(x.line).to.equal('AWAITING_REESTABLISH | L 90000');
			x.w.stop();
		}
	});

	it('is over only once a pass has read everything', async () => {
		const x = await plainClose(s, { act: byPeer });
		await x.mine(6);
		const depth =
			'FORCE_CLOSED | O 87880 | remote 201 sweeping | balance 89050 depth claimed 202';
		const deep = depth.replace(' depth', '');
		expect(x.line).to.equal(depth);

		x.w.outage = true;
		await x.mine(2);
		expect(x.line, 'without a connection').to.equal(deep);
		x.w.outage = false;

		// A server that has neither the coin nor its spend has not answered.
		const back = about(x, x.row.closeStatus!.outputs![0], () => []);
		await x.mine(1);
		expect(x.line, 'without an answer').to.equal(deep);
		back();

		await x.mine(1);
		expect(x.line).to.equal(deep.replace('sweeping', 'sweeping over'));
		// What a whole pass has said stands without a connection.
		x.w.outage = true;
		await x.mine(1);
		await x.restart();
		expect(x.line).to.equal(deep.replace('sweeping', 'sweeping over'));
		// Nor does a reorganisation need one to take it back.
		await x.w.reorganise(4);
		expect(x.line).to.equal(depth);
	});

	it('keeps where a payment is while the server does not answer for it', async () => {
		const x = await plainClose(s, {
			options: { payments: [PAYMENTS[1]] },
			act: byUs
		});
		const [, payment] = x.row.closeStatus!.outputs!;
		await x.mine(3);
		const { line } = x;
		expect(line).to.contain('received 2nd 9000 time from ');
		about(x, payment, () => {
			throw new Error('busy');
		});
		await x.mine(1);
		expect(x.line).to.equal(line);
	});

	it('does not take the second stage of a payment for the way home', async () => {
		const x = await plainClose(s, {
			options: { payments: [PAYMENTS[1]] },
			act: byUs
		});
		const row = x.w.store.loadMetadata(ROW + x.w.id)!;
		await x.mine(3);
		const [state, figures] = x.line.split(' | ');
		x.w.stop();
		// As an earlier release leaves it that has claimed the payment meanwhile.
		x.w.store.saveMetadata(ROW + x.w.id, row);
		await x.start((): void => {
			expect(x.line).to.contain([state, figures].join(' | '));
		});
	});

	it('is resolved 100 blocks deep', async () => {
		const x = await plainClose(s, { act: byPeer });
		await x.mine(2);
		await to(x, 301);
		expect(x.line).to.contain(' 201 sweeping over ');
		await x.mine(1);
		expect(x.line).to.contain(' 201 resolved over ');
		for (const silent of [false, true]) {
			x.w.outage = silent;
			await x.w.reorganise(1);
			expect(x.line).to.contain(' 201 sweeping over ');
			await x.mine(1);
			expect(x.line).to.contain(
				silent ? ' 201 sweeping over ' : ' 201 resolved over '
			);
		}
		x.w.outage = false;
		await x.mine(1);
		expect(x.line).to.contain(' 201 resolved over ');
	});

	it("counts a claim at the funding key's address until the wallet has it back", async () => {
		const w = exitWorld(s, { rules: false });
		// It knows no address of the wallet to claim to.
		const x = new Watched(w, {}, [w.fees.script]);
		await x.start();
		byPeer(w);
		await idle();
		await x.mine(10);
		const home = '| remote 201 sweeping | balance 89050 claimed 202';
		expect(x.line).to.equal('FORCE_CLOSED | P 89050 ' + home);
		await x.restart();
		const claim = w.chain.transaction(
			x.row.closeStatus!.outputs![0].spendingTxid!
		)!;
		const back = new Transaction();
		back.version = 2;
		back.addInput(claim.getHash(), 0);
		back.addOutput(w.fees.script, claim.outs[0].value - 200);
		w.inBlock(back, 210);
		// The fee of the claim, which the wallet's history does not have.
		x.gone = (): number => 1_170;
		expect(x.line).to.equal(
			'FORCE_CLOSED | O 87680 ' + home.replace('sweeping', 'sweeping over')
		);
	});

	it('tells why this side closed it', async () => {
		const reasonOf = async (
			payment: (typeof PAYMENTS)[number]
		): Promise<unknown[]> => {
			const x = await plainClose(s, { options: { payments: [payment] } });
			while (x.row.state !== 'FORCE_CLOSED') await x.mine(1);
			const { reason, closer } = x.row.closeStatus!;
			// That its owner asks for it too changes nothing.
			x.w.forceClose();
			await x.restart();
			expect(x.row.closeStatus!.reason).to.equal(reason);
			x.w.stop();
			return [x.w.chain.height, closer, reason];
		};
		expect(await reasonOf(PAYMENTS[0])).to.deep.equal([
			236,
			'local',
			'HTLC_EXPIRY_FORCE_CLOSE'
		]);
		expect(await reasonOf(PAYMENTS[1])).to.deep.equal([
			222,
			'local',
			'HTLC_CLAIM_FORCE_CLOSE'
		]);
	});

	it('leaves out what can never pay for its own claim', async () => {
		// All but 1,450 sats of this side's went to the peer.
		const options = { payments: [{ sat: 87_600, expiry: 400 }] };
		const x = await plainClose(s, {
			options,
			before: (w) => w.settle(0),
			act: byUs
		});
		expect(x.line).to.equal(
			'FORCE_CLOSED | nothing | local user seen pending | balance 1450 left'
		);
		await x.mine(7);
		expect(x.take()).to.deep.equal([
			'201 FORCE_CLOSED | nothing | local user 201 sweeping | balance 1450 left',
			'207 FORCE_CLOSED | nothing | local user 201 sweeping over | balance 1450 left'
		]);
	});

	it("leaves out a payment that mainnet's rules never claim, and nothing larger", async () => {
		// The least that a claim takes, of a payment sent and of one received.
		for (const [act, sent, received, old] of [
			[byPeer, 587, 587, false],
			[byPeer, 587, 587, true],
			[byUs, 522, 552, false]
		] as const) {
			const x = await plainClose(s, {
				options: {
					rules: true,
					payments: [
						{ sat: 40_000, expiry: 203 },
						{ sat: sent - 1, expiry: 203 },
						{ sat: sent, expiry: 203 },
						{ received: true, held: old, sat: received - 1, expiry: 400 },
						{ received: true, held: old, sat: received, expiry: 400 }
					]
				},
				// The peer takes the first one, which makes its commitment an old one.
				before: (w) => old && w.settle(0),
				act
			});
			await x.mine(75);
			const { outputs, over } = x.row.closeStatus!;
			const left = outputs!.filter((o) => o.left);
			expect(left.map(({ valueSats }) => valueSats)).to.have.members([
				sent - 1,
				received - 1
			]);
			expect(outputs).to.have.length(old ? 7 : 6);
			for (const { left: rest, kind, valueSats, spendingHeight } of outputs!)
				expect(!spendingHeight, `${kind} ${valueSats}`).to.equal(!!rest);
			expect(over).to.equal(true);
			expect(x.line).to.match(/^FORCE_CLOSED \| O \d+ \|/);
			x.w.stop();
		}
	});

	it('follows a payment that an earlier release paid for beyond what the rules allow now', async () => {
		// As in 0.47.12: whatever a payment is worth, a coin pays for its second stage.
		const x = await plainClose(s, {
			options: { payments: [{ sat: 500, expiry: 203 }] },
			act: byUs
		});
		await x.mine(5);
		expect(x.take().pop()).to.equal(
			'203 FORCE_CLOSED | P 88498 O -2610 | local user 201 sweeping | balance 88498 time from 262, sent 2nd 500 left'
		);
		x.w.stop();
		x.w['options'].rules = true;
		await x.start();
		await x.mine(70);
		expect(x.take()).to.deep.equal([
			'206 FORCE_CLOSED | P 88998 O -2610 | local user 201 sweeping | balance 88498 time from 262, sent 2nd 500 time from 265',
			'261 FORCE_CLOSED | P 500 O 85763 | local user 201 sweeping | balance 88498 block claimed, sent 2nd 500 time from 265',
			'262 FORCE_CLOSED | P 500 O 85763 | local user 201 sweeping | balance 88498 depth claimed 262, sent 2nd 500 time from 265',
			'264 FORCE_CLOSED | O 86146 | local user 201 sweeping | balance 88498 depth claimed 262, sent 2nd 500 block claimed',
			'265 FORCE_CLOSED | O 86146 | local user 201 sweeping | balance 88498 depth claimed 262, sent 2nd 500 depth claimed 265',
			'268 FORCE_CLOSED | O 86146 | local user 201 sweeping | balance 88498 claimed 262, sent 2nd 500 depth claimed 265',
			'271 FORCE_CLOSED | O 86146 | local user 201 sweeping over | balance 88498 claimed 262, sent 2nd 500 claimed 265'
		]);
	});

	it('is not closed by a splice, and follows the commitment that closes it on either funding', async () => {
		for (const [on, name, lines] of [
			[
				'the splice',
				"the peer's commitment on it",
				[
					'204 FORCE_CLOSED | O 77380 | remote 204 sweeping | balance 78550 block claimed',
					'205 FORCE_CLOSED | O 77380 | remote 204 sweeping | balance 78550 depth claimed 205'
				]
			],
			[
				'the funding',
				"the peer's commitment",
				[
					'204 FORCE_CLOSED | O 87880 | remote 204 sweeping | balance 89050 block claimed',
					'205 FORCE_CLOSED | O 87880 | remote 204 sweeping | balance 89050 depth claimed 205'
				]
			]
		] as const) {
			const x = await plainClose(s, {
				before: async (w) => {
					const child = await w.splice();
					const exit = w.pair.stores[1]
						.loadFinalFundingExits(w.id)
						.map((each) => Transaction.fromBuffer(each.exit))
						.find((tx) => tx.ins[0].hash.equals(child.getHash()))!;
					w.known.push(["the peer's commitment on it", exit]);
				},
				act: (w) => w.chain.admit(named(w, 'the splice'))
			});
			// The splice waits, and no block has it.
			await x.w.block(2);
			const child = named(x.w, 'the splice');
			if (on === 'the splice') await x.w.mine();
			else x.w.forget(child.getId());
			while (x.w.chain.height < 203) await x.w.block();
			expect(x.take()).to.deep.equal([]);
			await x.w.mine(named(x.w, name));
			x.look();
			await x.mine(1);
			expect(x.take(), on).to.deep.equal(lines);
			x.w.stop();
		}
	});

	it('counts the channel as it closes until the close is seen', async () => {
		const x = await plainClose(s, {
			before: ({ store, id, pair, fees }) =>
				store.finalSimpleCloseStep(id, pair.sides[0].root, {
					script: fees.script,
					blockHeight: 200,
					feeratePerKw: 300,
					start: true
				})
		});
		expect(x.line).to.equal(
			'SHUTTING_DOWN | P 90000 | cooperative unseen pending | ?'
		);
		await x.restart();
	});

	it('tells of its own close before a server shows it, and whether one took it', async () => {
		for (const how of ['unseen', 'seen']) {
			const x = await plainClose(s, {
				act: (w) => {
					w.outage = true;
					if (how === 'unseen') w.refuse = (): string => 'no';
					w.forceClose();
				}
			});
			expect(x.line).to.equal(
				`FORCE_CLOSED | P 90000 | local user ${how} pending | ?`
			);
			expect(x.row.closeStatus!.closingTxid).to.equal(x.w.ours.getId());
			x.w.stop();
		}
	});

	it('has a close status without a close where it failed', async () => {
		const x = await plainClose(s, {});
		Object.assign(x.w.started!.node.getChannelManager(), {
			finalUpdateStatus: (): never => {
				throw new FinalUpdateDataLossError();
			}
		});
		expect(x.row).to.deep.include({
			state: 'ERRORED',
			closeStatus: {
				closer: 'unknown',
				broadcast: false,
				confirmationHeight: 0,
				resolution: 'pending',
				over: false
			}
		});
	});

	it('is never over by a transaction that this side has no data of', async () => {
		const x = await plainClose(s, {
			before: (w) => {
				const tx = new Transaction();
				tx.version = 2;
				tx.addInput(w.funding.getHash(), w.fundingIndex);
				tx.addOutput(
					Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 3)]),
					139_000
				);
				w.inBlock(tx, 199);
			}
		});
		const line = 'FORCE_CLOSED | P 90000 | unknown 199 sweeping | ?';
		expect(x.line).to.equal(line);
		await x.restart();
		await to(x, 400);
		expect(x.line).to.equal(line);
	});

	it('takes a payment off once the peer has it in a block, and once its payer does', async () => {
		const x = await plainClose(s, {
			options: { payments: PAYMENTS },
			act: byUs
		});
		let gone = 0;
		x.gone = (): number => gone;
		await x.mine(1);
		x.w.chain.admit(peersClaim(x.w, x.w.ours, 12_000));
		await x.w.block();
		x.look();
		x.w.chain.mine();
		gone = 12_000;
		await idle();
		expect(x.take()).to.deep.equal([
			'201 FORCE_CLOSED | U 19000 P 85895 O -2760 | local user 201 sweeping | balance 76895 time from 262, received 7000 open preimage until 250, received 2nd 9000 block, sent 12000 open time from 231',
			'202 FORCE_CLOSED | U 19000 P 85895 O -2760 | local user 201 sweeping | balance 76895 time from 262, received 7000 open preimage until 250, received 2nd 9000 block, sent 12000 open block claimed',
			'203 FORCE_CLOSED | U 7000 P 85895 O -2760 | local user 201 sweeping | balance 76895 time from 262, received 7000 open preimage until 250, received 2nd 9000 time from 264'
		]);
		x.w.stop();

		// This side's own claim is never taken, until the payment is due back.
		const y = await plainClose(s, {
			options: { payments: [PAYMENTS[1]] },
			act: byUs
		});
		y.gone = (): number => gone;
		gone = 0;
		y.w.refuse = (): string => 'no';
		await y.mine(40);
		y.w.chain.mine(peersClaim(y.w, y.w.ours, 9_000));
		gone = 9_000;
		await idle();
		expect(y.take()).to.deep.equal([
			'201 FORCE_CLOSED | P 97998 | local user 201 sweeping | balance 88998 time from 262, received 9000 server until 240',
			'241 FORCE_CLOSED | P 88998 | local user 201 sweeping | balance 88998 time from 262'
		]);
	});

	it("follows a payment of the peer's old state into the peer's second stage, and claims it there", async () => {
		let second: Transaction;
		const x = await plainClose(s, {
			options: { payments: [PAYMENTS[0]] },
			before: (w) => {
				second = peersClaim(w, w.peers, 12_000);
				w.settle(0);
				const { hash, index } = second.ins[0];
				w.refuse = (tx): string | undefined =>
					tx.ins.some((i) => i.hash.equals(hash) && i.index === index)
						? 'no'
						: undefined;
			},
			act: byPeer
		});
		await x.mine(1);
		x.w.inBlock(second!, 202);
		x.w.refuse = undefined;
		await x.mine(8);
		expect(x.take()).to.deep.equal([
			'201 FORCE_CLOSED | P 12000 O 124498 | remote 201 sweeping | balance 76998 block claimed, penalty 50000 depth claimed 201, penalty 12000 server',
			'202 FORCE_CLOSED | O 135508 | remote 201 sweeping | balance 76998 depth claimed 202, penalty 50000 depth claimed 201, penalty 2nd 12000 block claimed',
			'203 FORCE_CLOSED | O 135508 | remote 201 sweeping | balance 76998 depth claimed 202, penalty 50000 depth claimed 201, penalty 2nd 12000 depth claimed 203',
			'207 FORCE_CLOSED | O 135508 | remote 201 sweeping | balance 76998 depth claimed 202, penalty 50000 claimed 201, penalty 2nd 12000 depth claimed 203',
			'208 FORCE_CLOSED | O 135508 | remote 201 sweeping | balance 76998 claimed 202, penalty 50000 claimed 201, penalty 2nd 12000 depth claimed 203',
			'209 FORCE_CLOSED | O 135508 | remote 201 sweeping over | balance 76998 claimed 202, penalty 50000 claimed 201, penalty 2nd 12000 claimed 203'
		]);
	});

	it('takes the end back when the preimage of a payment comes after its expiry', async () => {
		const x = await plainClose(s, {
			options: { payments: [PAYMENTS[2]] },
			act: byPeer
		});
		let refunded = true;
		x.gone = (): number => (refunded && x.w.chain.height >= 250 ? 7_000 : 0);
		await x.mine(56);
		x.look();
		x.w.release(0n, 0);
		refunded = false;
		await x.mine(8);
		expect(x.take().slice(-4)).to.deep.equal([
			'256 FORCE_CLOSED | O 87828 | remote 201 sweeping over | balance 88998 claimed 202',
			'257 FORCE_CLOSED | O 93428 | remote 201 sweeping | balance 88998 claimed 202, received 7000 block claimed',
			'258 FORCE_CLOSED | O 93428 | remote 201 sweeping | balance 88998 claimed 202, received 7000 depth claimed 258',
			'264 FORCE_CLOSED | O 93428 | remote 201 sweeping over | balance 88998 claimed 202, received 7000 claimed 258'
		]);
	});

	it('follows a claim that rises, sat by sat', async () => {
		const x = await plainClose(s, {
			options: { rules: true, estimate: 20, payments: [PAYMENTS[1]] },
			act: byPeer
		});
		await x.mine(1);
		for (let i = 0; i < 10; i++) {
			await x.w.block();
			x.look();
		}
		await x.mine(1);
		expect(x.take()).to.deep.equal([
			'201 FORCE_CLOSED | O 83130 | remote 201 sweeping | balance 88998 block claimed, received 9000 block claimed',
			'207 FORCE_CLOSED | O 82830 | remote 201 sweeping | balance 88998 block claimed, received 9000 block claimed',
			'212 FORCE_CLOSED | O 82830 | remote 201 sweeping | balance 88998 depth claimed 212, received 9000 depth claimed 212'
		]);
	});

	it('is the same for a wallet of the generation that can only update', async () => {
		const x = await plainClose(s, { options: { generation: 2 }, act: byPeer });
		await x.mine(8);
		expect(x.take()).to.deep.equal([
			'201 FORCE_CLOSED | O 87880 | remote 201 sweeping | balance 89050 block claimed',
			'202 FORCE_CLOSED | O 87880 | remote 201 sweeping | balance 89050 depth claimed 202',
			'208 FORCE_CLOSED | O 87880 | remote 201 sweeping over | balance 89050 claimed 202'
		]);
	});

	it('says what keeps a claim back: the server, the rate, or a coin', async () => {
		const server = await plainClose(s, { act: byPeer });
		server.w.refuse = (): string => 'no';
		await server.mine(2);
		expect(server.take()).to.deep.equal([
			'201 FORCE_CLOSED | P 89050 | remote 201 sweeping | balance 89050 server'
		]);
		server.w.stop();

		const fee = await plainClose(s, {
			options: {
				rules: true,
				estimate: 20,
				payments: [{ sat: 87_600, expiry: 400 }]
			},
			before: (w) => w.settle(0),
			act: (w) => {
				const [{ exit }] = w.pair.stores[1].loadFinalFundingExits(w.id);
				w.chain.admit(Transaction.fromBuffer(exit));
			}
		});
		await fee.mine(1);
		fee.w.estimate.satPerVbyte = 1;
		await fee.mine(1);
		expect(fee.take()).to.deep.equal([
			'201 FORCE_CLOSED | P 1450 | remote 201 sweeping | balance 1450 fee',
			'202 FORCE_CLOSED | O 1333 | remote 201 sweeping | balance 1450 block claimed'
		]);
		fee.w.stop();

		const coin = await plainClose(s, {
			options: { payments: [PAYMENTS[1]], coins: [] },
			act: byUs
		});
		await coin.mine(2);
		expect(coin.take()).to.deep.equal([
			'201 FORCE_CLOSED | P 97998 | local user 201 sweeping | balance 88998 time from 262, received 9000 coin until 240'
		]);
	});
});
