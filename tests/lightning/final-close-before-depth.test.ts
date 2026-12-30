/**
 * A cooperative close of a plain final channel that a restart cuts. The side
 * that comes back does not know the depth of the funding yet. What the peer
 * sends of the close waits for that, and what this side has to send goes out
 * then: both come once for each connection.
 */
import { expect } from 'chai';
import { scratch, type Scratch } from './helpers/channel-type-pairs';
import { setEraProvider } from './helpers/conversion-lock';
import { conversionInit } from './helpers/conversion-managers';
import { settleLong } from './helpers/conversion-two-exits';
import {
	connectBeforeDepth,
	payBothWays,
	ratedPair,
	reportDepth,
	type IRatedPair
} from './helpers/final-rates';

const NONE = { opener: false, acceptor: false };
const ROLES = ['opener', 'acceptor'] as const;
const CLOSE = ['SHUTDOWN', 'CLOSING_COMPLETE', 'CLOSING_SIG'];

describe('A cooperative close that a restart cuts', function () {
	this.timeout(60_000);
	let s: Scratch;
	before((): void => {
		conversionInit();
	});
	beforeEach((): void => {
		s = scratch('final-close-before-depth-');
	});
	afterEach((): void => s.release());

	const start = (p: IRatedPair): void => {
		expect(
			p.managers[0].initiateShutdown(p.channelId, p.closeScripts[0])
		).to.have.property('ok', true);
	};
	/** Both sides have both transactions of the close, each with its signatures. */
	function expectClosed(p: IRatedPair): void {
		const [a, b] = p.stores.map((store) => store.loadFinalSimpleClose(p.id)!);
		for (const state of [a, b]) {
			expect(state.localTransaction).to.be.a('string');
			expect(state.peerTransaction).to.be.a('string');
		}
		expect(a.localTransaction).to.equal(b.peerTransaction);
		expect(b.localTransaction).to.equal(a.peerTransaction);
		expect(p.errors).to.deep.equal([[], []]);
		expect(p.recycled).to.deep.equal([[], []]);
	}

	/** What the two sent of the close since `from`, in order. */
	const closeMessages = (p: IRatedPair, from: number): string[] =>
		p.link.sent
			.slice(from)
			.filter(({ name }) => CLOSE.includes(name))
			.map((m) => m.from + ':' + m.name);

	for (const paid of [false, true])
		describe(`of a channel ${
			paid ? 'with' : 'without'
		} payments before`, () => {
			for (const role of ROLES)
				for (const name of CLOSE)
					for (const from of [0, 1] as const)
						it(`ends when the ${role} restarts while the ${name} of the ${ROLES[from]} is on its way`, async () => {
							const p = await ratedPair(s, { rules: NONE });
							if (paid) await payBothWays(p);
							p.link.cutAt({ from, name });
							start(p);
							await p.settle();
							expect(p.link.connected).to.equal(false);

							p.link.clearRules();
							p.crash(p[role], { reopen: true });
							setEraProvider(p);
							const before = p.link.sent.length;
							await connectBeforeDepth(p);
							reportDepth(p, p[role]);
							await settleLong(p);
							expectClosed(p);
							// A signature is sent for each proposal that comes, the rest once.
							const sent = closeMessages(p, before).filter(
								(m) => !m.endsWith('CLOSING_SIG')
							);
							expect(sent).to.deep.equal([...new Set(sent)]);
						});
		});

	it('is not sent again on the connection that the channel was opened on', async () => {
		const p = await ratedPair(s, { rules: NONE });
		// No reconnect asked there for a close to go on with.
		for (const manager of p.managers) {
			const { finalTransport } = manager as unknown as {
				finalTransport: {
					connections: Map<string, { closeReplayed?: boolean }>;
				};
			};
			finalTransport.connections.get(p.id)!.closeReplayed = undefined;
		}
		start(p);
		await p.settle();
		for (const i of [0, 1] as const) {
			p.managers[i].forgetFinalFundingConfirmation(p.channelId);
			reportDepth(p, i);
		}
		await settleLong(p);
		expectClosed(p);
		expect(closeMessages(p, 0)).to.have.length(2 * CLOSE.length);
	});

	for (const who of [0, 1] as const)
		it(`goes on when the ${ROLES[who]} asks for it again as soon as the channel is usable`, async () => {
			const p = await ratedPair(s, { rules: NONE });
			await payBothWays(p);
			p.link.cutAt({ from: who === 0 ? 1 : 0, name: 'CLOSING_COMPLETE' });
			start(p);
			await p.settle();
			expect(p.link.connected).to.equal(false);
			p.link.clearRules();
			p.managers[who].on('channel:final-usable', (): void => {
				p.managers[who].initiateShutdown(p.channelId, p.closeScripts[who]);
			});
			await connectBeforeDepth(p);
			await settleLong(p);
			expectClosed(p);
		});

	it('keeps the depth when the close cannot go on then', async () => {
		const p = await ratedPair(s, { rules: NONE });
		p.link.cutAt({ from: 1, name: 'SHUTDOWN' });
		start(p);
		await p.settle();
		p.link.clearRules();
		p.crash(0, { reopen: true });
		setEraProvider(p);
		await connectBeforeDepth(p);
		p.stores[0].finalSimpleCloseStep = (): never => {
			throw new Error('no fee');
		};
		reportDepth(p, 0);
		await settleLong(p);
		expect(p.ready(0)).to.equal(true);
		expect(p.errors[0]).to.include('Error: no fee');
	});

	it('waits while the depth is lost, and sends nothing twice', async () => {
		const p = await ratedPair(s, { rules: NONE });
		p.link.hold((m): boolean => m.from === 1 && CLOSE.includes(m.name));
		start(p);
		await p.settle();
		p.managers[0].forgetFinalFundingConfirmation(p.channelId);
		p.link.clearRules();
		p.link.release();
		await p.settle();
		expect(p.stores[0].loadFinalSimpleClose(p.id)!.peerShutdown).to.equal(
			undefined
		);
		reportDepth(p, 0);
		await settleLong(p);
		reportDepth(p, 0);
		await settleLong(p);
		expectClosed(p);
		expect(closeMessages(p, 0).sort()).to.deep.equal(
			[0, 1].flatMap((i) => CLOSE.map((name) => i + ':' + name)).sort()
		);
	});
});
