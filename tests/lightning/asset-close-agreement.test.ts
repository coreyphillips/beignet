/** #2226: the engine's rules for a cooperative close a host describes. */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	checkAssetCloseDescription,
	prepareAssetCloseAgreement
} from '../../src/lightning/channel/asset-close-agreement';
import { completeAssetCloseHost } from '../../src/lightning/channel/asset-close-provider';
import { assetCloseNegotiated } from '../../src/lightning/features/asset-close';
import { Feature, FeatureFlags } from '../../src/lightning/features/flags';
import type {
	IAssetCloseBitcoin,
	IAssetCloseContext,
	IAssetCloseDescription,
	IAssetCloseOutput,
	IAssetCloseParent
} from '../../src/lightning/channel';
import { sha256 } from '../../src/lightning/crypto/provider';
import { fixtureRecord } from './helpers/final-network';
import {
	CLOSE_ASSET,
	CloseHostStub,
	assetScript,
	closeDescription
} from './helpers/asset-close-host';
import {
	completeRecoveryHost,
	finalTestNode
} from './helpers/asset-conversion-node';

const SCRIPTS = [0x11, 0x22].map((n) =>
	Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, n)])
) as [Buffer, Buffer];
const facts = (opener = 60_000n, acceptor = 40_000n): IAssetCloseBitcoin => ({
	fundingKeys: [Buffer.alloc(33, 2), Buffer.alloc(33, 3)],
	fundingRoot: Buffer.alloc(32, 9),
	fundingSats: opener + acceptor,
	balances: [opener, acceptor],
	scripts: SCRIPTS,
	feeratePerKw: 2000
});
const PROPOSALS: [Buffer, Buffer] = [assetScript(0), assetScript(1)];
type Mutable = {
	outputs: { -readonly [K in keyof IAssetCloseOutput]: IAssetCloseOutput[K] }[];
	parentUnits: {
		assetId: string;
		initiator: bigint;
		acceptor: bigint;
	}[];
};
const described = (
	b = facts(),
	units: [bigint, bigint] = [700n, 300n]
): Mutable => closeDescription(units, PROPOSALS, b) as Mutable;
const refused = (
	text: string,
	change: (d: Mutable) => void,
	b = facts()
): void => {
	const d = described(b);
	change(d);
	expect(() => checkAssetCloseDescription(d, b)).to.throw(text);
};

describe('Asset close agreement (#2226)', function () {
	this.timeout(60000);

	it('takes a payout of every unit and satoshi, the opener paying the fee', () => {
		for (const b of [
			facts(),
			// An acceptor with no satoshis is carried at the smallest output.
			facts(99_900n, 100n),
			// One split satoshi goes to the fee.
			{ ...facts(), fundingSats: 100_001n }
		])
			expect(() => checkAssetCloseDescription(described(b), b)).to.not.throw();
		// An acceptor with no units and a dust balance gets no output.
		const dust = facts(99_900n, 100n);
		expect(() =>
			checkAssetCloseDescription(described(dust, [1000n, 0n]), dust)
		).to.not.throw();
	});

	it('refuses units that leave their holder, are invented, repeated or left out', () => {
		const units = 'pays units its holder does not have';
		refused(units, (d) => {
			d.outputs[0].units = [{ assetId: CLOSE_ASSET, units: 701n }];
		});
		refused(units, (d) => {
			d.outputs[2].owner = 'initiator';
		});
		refused(units, (d) => {
			d.outputs[0].units = [{ assetId: 'b1'.repeat(32), units: 1n }];
		});
		refused(units, (d) => {
			d.outputs[0].units = [
				{ assetId: CLOSE_ASSET, units: 350n },
				{ assetId: CLOSE_ASSET, units: 350n }
			];
		});
		refused('leaves units of the channel unpaid', (d) => {
			d.outputs[0].units = [{ assetId: CLOSE_ASSET, units: 699n }];
		});
		refused('Repeated asset close issuance', (d) => {
			d.parentUnits.push({ ...d.parentUnits[0] });
		});
	});

	it("refuses a short acceptor, a fee off its rate, dust and another output's script", () => {
		refused('does not pay the acceptor its balance', (d) => {
			d.outputs[3].valueSats -= 1n;
		});
		refused('does not pay the acceptor its balance', (d) => {
			d.outputs[3].valueSats += 1n;
		});
		refused('fee does not match its feerate', (d) => {
			d.outputs[1].valueSats += 1n;
		});
		refused('fee does not match its feerate', (d) => {
			d.outputs[1].valueSats -= 1100n;
		});
		refused('below dust', (d) => {
			d.outputs[0].valueSats = 329n;
		});
		refused('Invalid asset close bitcoin output', (d) => {
			d.outputs[1].descriptorHash = sha256(SCRIPTS[1]);
		});
		refused('Invalid asset close bitcoin output', (d) => {
			d.outputs.push({ ...d.outputs[3] });
		});
		const b = { ...facts(), fundingSats: 100_002n };
		refused('balances differ from the funding value', () => undefined, b);
	});

	const parent = (): IAssetCloseParent => ({
		oldOutpoint: { hash: Buffer.alloc(32, 7), index: 1 },
		stateNumber: 4n,
		priorDigest: Buffer.alloc(32, 8)
	});
	const context = (
		isInitiator: boolean,
		now: () => IAssetCloseParent | undefined = parent
	): IAssetCloseContext => ({
		...parent(),
		channelId: 'c1'.repeat(32),
		peer: '02'.repeat(33),
		attempt: Buffer.alloc(32, 5),
		isInitiator,
		walletGeneration: 5,
		currentParent: now
	});
	const agree = async (
		host: CloseHostStub,
		ctx = context(true)
	): Promise<{ agreement: Buffer; finalDigest: Buffer; tx: Transaction }> => {
		const a = await prepareAssetCloseAgreement(
			host,
			ctx,
			facts(),
			PROPOSALS,
			fixtureRecord()
		);
		const result = await a.finalize(
			[Buffer.alloc(64, 1), Buffer.alloc(64, 2)],
			[Buffer.of(3), Buffer.of(4)]
		);
		return {
			agreement: a.agreement,
			finalDigest: result.finalDigest,
			tx: result.transaction
		};
	};

	it('both sides derive one agreement and one final digest', async () => {
		const ours = await agree(new CloseHostStub(0));
		const theirs = await agree(new CloseHostStub(1), context(false));
		expect(ours).to.deep.equal(theirs);
		expect(ours.tx.outs).to.have.length(4);
		const other = await agree(new CloseHostStub(0, [600n, 400n]));
		expect(other.agreement.equals(ours.agreement)).to.equal(false);
	});

	it('refuses a transaction that differs from the description, and a state that moved', async () => {
		const changes: [string, (tx: Transaction) => void][] = [
			['value', (tx): void => void (tx.outs[0].value += 1)],
			['script', (tx): void => void (tx.outs[1].script = SCRIPTS[1])],
			['sequence', (tx): void => void (tx.ins[0].sequence = 0xffffffff)],
			['locktime', (tx): void => void (tx.locktime = 1)],
			['input', (tx): void => void (tx.ins[0].index = 0)],
			['output', (tx): void => void tx.addOutput(SCRIPTS[0], 1000)],
			['asset output', (tx): void => void (tx.outs[0].script = SCRIPTS[0])]
		];
		for (const [name, change] of changes) {
			const host = new CloseHostStub(0);
			const prepare = host.prepareClose;
			host.prepareClose = async (...args): ReturnType<typeof prepare> => {
				const plan = await prepare(...args);
				return {
					...plan,
					finalize: async (...both): ReturnType<typeof plan.finalize> => {
						const result = await plan.finalize(...both);
						const tx = Transaction.fromBuffer(result.transaction);
						change(tx);
						return { ...result, transaction: tx.toBuffer() };
					}
				};
			};
			let error = '';
			await agree(host).catch((e: Error) => (error = e.message));
			expect(error, name).to.equal(
				'Asset close transaction differs from its description'
			);
		}
		for (const now of [
			(): undefined => undefined,
			(): IAssetCloseParent => ({ ...parent(), stateNumber: 5n }),
			(): IAssetCloseParent => ({ ...parent(), priorDigest: undefined }),
			(): IAssetCloseParent => ({
				...parent(),
				oldOutpoint: { hash: Buffer.alloc(32, 6), index: 1 }
			})
		]) {
			let error = '';
			await agree(new CloseHostStub(0), context(true, now)).catch(
				(e: Error) => (error = e.message)
			);
			expect(error).to.equal('Stale asset close funding or commitment state');
		}
	});

	it('refuses a malformed description', async () => {
		for (const change of [
			(d: Mutable): void => void (d.outputs = []),
			(d: Mutable): void => void (d.outputs[0].units = []),
			(d: Mutable): void => void (d.outputs[0].descriptorHash = Buffer.of(1)),
			(d: Mutable): void => void (d.parentUnits[0].assetId = 'A7'),
			(d: Mutable): void => void (d.parentUnits[0].acceptor = 1n << 64n)
		]) {
			const host = new CloseHostStub(0);
			host.describeClose = async (): Promise<IAssetCloseDescription> => {
				const d = described();
				change(d);
				return d;
			};
			let error = '';
			await agree(host).catch((e: Error) => (error = e.message));
			expect(error).to.contain('Invalid asset close');
		}
	});

	it('a node advertises bit 467 only over the recovery profile with a complete close host, and never 466', () => {
		const close = new CloseHostStub(0);
		const { proposeClose: _omitted, ...partial } = { ...close };
		const bits = (generation: 4 | 5 | 6, members: object): number[] => {
			const n = finalTestNode(generation, {
				host: Object.assign({}, completeRecoveryHost(), members) as never
			});
			try {
				return n.node
					.getLocalFeatures()
					.listSetBits()
					.filter((b) => b === 466 || b === 467);
			} finally {
				n.close();
			}
		};
		expect(completeAssetCloseHost(close)).to.equal(true);
		expect(bits(5, close)).to.deep.equal([467]);
		expect(bits(6, close)).to.deep.equal([467]);
		expect(bits(4, close)).to.deep.equal([]);
		expect(bits(6, {})).to.deep.equal([]);
		expect(bits(6, partial)).to.deep.equal([]);
		expect(bits(6, { ...close, assetCloseVersion: 2 })).to.deep.equal([]);
	});

	it('is negotiated only when both sides carry the recovery profile and the close', () => {
		const flags = (...features: Feature[]): FeatureFlags => {
			const f = new FeatureFlags();
			for (const feature of features) f.setOptional(feature);
			return f;
		};
		const all = flags(
			Feature.OPTION_ASSET_SPLICE_RECOVERY,
			Feature.OPTION_ASSET_CLOSE
		);
		expect(assetCloseNegotiated(all, all)).to.equal(true);
		expect(assetCloseNegotiated(all, undefined)).to.equal(false);
		for (const less of [
			flags(Feature.OPTION_ASSET_CLOSE),
			flags(Feature.OPTION_ASSET_SPLICE_RECOVERY)
		]) {
			expect(assetCloseNegotiated(all, less)).to.equal(false);
			expect(assetCloseNegotiated(less, all)).to.equal(false);
		}
	});
});
