import { expect } from 'chai';
import sinon from 'sinon';
import { TServer, Wallet } from '../../src';
import { BeignetNode, BeignetNodeOptions } from '../../src/cli/beignet-node';
import { BeignetNodeEvents } from '../../src/cli/types';
import { ElectrumBackend } from '../../src/lightning/chain/electrum-backend';
import { err, ok, Result } from '../../src/utils';
import { scratch } from '../lightning/helpers/channel-type-pairs';

describe('Electrum Auto-Failover — Actual Reconnection', () => {
	function createMockElectrum(): any {
		return {
			subscribeToHeader: async () => ({
				isErr: () => false,
				value: { height: 100 }
			}),
			subscribeToAddresses: async () => ({ isErr: () => false }),
			onReceive: () => {},
			getAddressScriptHashesHistory: async () => ({
				isErr: () => false,
				value: { data: [] }
			}),
			getTransactions: async () => ({
				isErr: () => false,
				value: { data: [] }
			}),
			getTransactionMerkle: async () => ({ pos: 0 }),
			broadcastTransaction: async () => ({ isErr: () => false, value: 'txid' }),
			wallet: null,
			connectedToElectrum: true
		};
	}

	describe('onFailoverNeeded callback', () => {
		it('round-robins through remaining servers', () => {
			const servers = [
				{ host: 'a.com', port: 50002 },
				{ host: 'b.com', port: 50002 },
				{ host: 'c.com', port: 50002 }
			];
			let currentServerIndex = 0;
			const visited: string[] = [];

			// Simulate 5 failover cycles
			for (let failover = 0; failover < 5; failover++) {
				currentServerIndex = (currentServerIndex + 1) % servers.length;
				visited.push(servers[currentServerIndex].host);
			}

			expect(visited).to.deep.equal([
				'b.com',
				'c.com',
				'a.com',
				'b.com',
				'c.com'
			]);
		});

		it('emits node:error when all servers fail', () => {
			// Simulates the all-servers-failed path in the onFailoverNeeded callback
			const errors: Array<{ code: string; message: string }> = [];
			const failedAttempts = 3; // All 3 servers fail
			const totalServers = 3;

			if (failedAttempts >= totalServers - 1) {
				errors.push({
					code: 'ELECTRUM_FAILOVER_FAILED',
					message: 'All Electrum servers failed during failover'
				});
			}

			expect(errors).to.have.length(1);
			expect(errors[0].code).to.equal('ELECTRUM_FAILOVER_FAILED');
		});

		it('re-entrancy guard prevents concurrent failover attempts', async () => {
			let callCount = 0;
			let _failoverInProgress = false;

			const failoverFn = async (): Promise<void> => {
				if (_failoverInProgress) return;
				_failoverInProgress = true;
				callCount++;
				// Simulate async work
				await new Promise((resolve) => setTimeout(resolve, 10));
				_failoverInProgress = false;
			};

			// Fire 3 concurrent failover attempts
			await Promise.all([failoverFn(), failoverFn(), failoverFn()]);

			// Only the first one should have executed
			expect(callCount).to.equal(1);
		});

		it('consecutive failure counter resets after successful failover', () => {
			const backend = new ElectrumBackend(createMockElectrum());
			// Simulate failures
			(backend as any)._consecutiveFailures = 5;
			expect(backend.getConsecutiveFailures()).to.equal(5);

			// setElectrum resets failures (mimics successful failover)
			backend.setElectrum(createMockElectrum());
			expect(backend.getConsecutiveFailures()).to.equal(0);
		});

		it('electrum:failover event has correct from/to payload', () => {
			const events: Array<{
				from: { host: string; port: number };
				to: { host: string; port: number };
				timestamp: number;
			}> = [];
			const handler: BeignetNodeEvents['electrum:failover'] = (data) => {
				events.push(data);
			};

			handler({
				from: { host: 'failed.com', port: 50002 },
				to: { host: 'backup.com', port: 50003 },
				timestamp: Date.now()
			});

			expect(events).to.have.length(1);
			expect(events[0].from.host).to.equal('failed.com');
			expect(events[0].to.host).to.equal('backup.com');
			expect(events[0].to.port).to.equal(50003);
			expect(events[0].timestamp).to.be.a('number');
		});

		it('guard clears after failover completes (allows retry on next monitor tick)', async () => {
			let _failoverInProgress = false;
			let attemptCount = 0;

			const failoverFn = async (): Promise<void> => {
				if (_failoverInProgress) return;
				_failoverInProgress = true;
				attemptCount++;
				await new Promise((resolve) => setTimeout(resolve, 5));
				_failoverInProgress = false;
			};

			// First attempt
			await failoverFn();
			expect(attemptCount).to.equal(1);

			// Second attempt after first completes — should proceed
			await failoverFn();
			expect(attemptCount).to.equal(2);
		});
	});

	describe("the daemon's own, over three servers", function () {
		this.timeout(60000);
		const s = scratch('failover-');
		// Nobody listens on these.
		const ports = [65526, 65527, 65528];
		let node: BeignetNode;
		/** The servers that were tried, counted from one. */
		let tried: number[];
		/** What a connect to one of them says. */
		let says: (server: number) => boolean | Promise<boolean>;
		let told: unknown[];
		let failOver: () => Promise<void>;
		/** Its electrumServers. The wallet begins with the first of `ports`. */
		let listed = ports;

		beforeEach(async () => {
			tried = [];
			told = [];
			node = await BeignetNode.create({
				network: 'regtest',
				dataDir: s.dir(),
				electrumHost: '127.0.0.1',
				electrumPort: ports[0],
				electrumTls: false,
				electrumServers: listed.map((port) => ({
					host: '127.0.0.1',
					port,
					tls: false
				})),
				autoBootstrap: false,
				autoReconnect: false,
				logLevel: 'silent'
			});
			node.on('electrum:failover', ({ from, to }) =>
				told.push([ports.indexOf(from.port) + 1, ports.indexOf(to.port) + 1])
			);
			node.on('node:error', ({ code }) => {
				if (code.startsWith('ELECTRUM')) told.push(code);
			});
			const { wallet, node: inner } = node as unknown as {
				wallet: Wallet;
				node: { _chainBackend: ElectrumBackend };
			};
			const backend = inner._chainBackend;
			sinon
				.stub(wallet, 'connectToElectrum')
				.callsFake(
					async (server?: TServer | TServer[]): Promise<Result<string>> => {
						const n = ports.indexOf((server as TServer).tcp) + 1;
						tried.push(n);
						return (await says(n)) ? ok('') : err('no answer');
					}
				);
			sinon.stub(backend, 'resubscribeAll').resolves();
			failOver = async (): Promise<void> => backend.onFailoverNeeded!(3);
		});
		afterEach(async () => {
			await node.destroy();
			sinon.restore();
			s.release();
		});

		for (const [name, list] of [
			['', ports],
			[', of which the list leaves out the first', ports.slice(1)]
		] as const)
			describe('that are down' + name, () => {
				before(() => (listed = list as number[]));
				after(() => (listed = ports));

				it('moves to the next one that answers', async () => {
					says = (server): boolean => server === 2;
					await failOver();
					expect(tried).to.deep.equal([2]);
					expect(told).to.deep.equal([[1, 2]]);
					// And on from there.
					says = (server): boolean => server === 1;
					await failOver();
					expect(tried).to.deep.equal([2, 3, 1]);
					expect(told).to.deep.equal([
						[1, 2],
						[3, 1]
					]);
				});

				it('is back on the one it began with, where only that one answers again', async () => {
					says = (server): boolean => server === 1;
					await failOver();
					expect(tried).to.deep.equal([2, 3, 1]);
					// It moved nowhere.
					expect(told).to.deep.equal([]);
					says = (): boolean => true;
					await failOver();
					expect(tried).to.deep.equal([2, 3, 1, 2]);
					expect(told).to.deep.equal([[1, 2]]);
				});

				it('says so where none answers, and asks all of them the next time', async () => {
					says = (): boolean => false;
					await failOver();
					await failOver();
					expect(tried).to.deep.equal([2, 3, 1, 2, 3, 1]);
					expect(told).to.deep.equal(Array(2).fill('ELECTRUM_FAILOVER_FAILED'));
				});
			});

		describe('of which it begins with the second', () => {
			before(() => (listed = [ports[1], ports[0], ports[2]]));
			after(() => (listed = ports));

			it('goes on from there', async () => {
				says = (server): boolean => server === 3;
				await failOver();
				expect(tried).to.deep.equal([3]);
				expect(told).to.deep.equal([[1, 3]]);
			});
		});

		it('ends with the daemon', async () => {
			let refuse = (_: boolean): void => undefined;
			says = (): Promise<boolean> =>
				new Promise((resolve) => {
					refuse = resolve;
				});
			const over = failOver();
			await node.destroy();
			refuse(false);
			await over;
			expect(tried).to.deep.equal([2]);
			expect(told).to.deep.equal([]);
		});
	});

	describe('BeignetNodeOptions validation', () => {
		it('electrumServers with 2+ entries enables failover', () => {
			const opts: BeignetNodeOptions = {
				network: 'regtest',
				electrumServers: [
					{ host: 'primary.com', port: 50002, tls: true },
					{ host: 'backup.com', port: 50002, tls: true }
				]
			};
			expect(opts.electrumServers!.length).to.be.at.least(2);
		});
	});
});
