/**
 * Two channel managers over enrolled stores whose hosts close asset channels
 * (#2226).
 */
import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { ecc } from '../../../src/utils/ecc';
import { ChannelState } from '../../../src/lightning/channel/types';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import { scratch } from './channel-type-pairs';
import {
	conversionPair,
	type IConversionPair,
	type IPairOptions
} from './conversion-managers';
import { adoptBoth, lockRun } from './conversion-lock';
import { CloseHostStub } from './asset-close-host';

export const SCRIPTS = [
	Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, 0x11)]),
	Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, 0x22)])
];

export interface IRun {
	p: IConversionPair;
	/** By side: the opener's is `hosts[p.opener]`. */
	hosts: [CloseHostStub, CloseHostStub];
	O: 0 | 1;
	A: 0 | 1;
}
type Scratch = ReturnType<typeof scratch>;
export type Kind = 5 | 6 | 'era';

export async function run(
	s: Scratch,
	kind: Kind,
	options: IPairOptions = {}
): Promise<IRun> {
	const hosts: [CloseHostStub, CloseHostStub] = [
		new CloseHostStub(0),
		new CloseHostStub(1)
	];
	for (const h of hosts)
		Object.assign(h, {
			assetSplicePaymentsVersion: 1,
			checkAssetUpdate: (): void => undefined
		});
	const all: IPairOptions = {
		payments: true,
		closeHosts: hosts,
		...options,
		built: (m, i): void => {
			m.setMonitorDestinationScript(SCRIPTS[i]);
			options.built?.(m, i);
		}
	};
	let p: IConversionPair;
	if (kind === 'era') {
		const r = await lockRun(s, 'plain', all);
		await adoptBoth(r);
		p = r.p;
	} else
		p = await conversionPair(s, 'asset', {
			generations: [kind, kind],
			...all
		});
	return { p, hosts, O: p.opener, A: (1 - p.opener) as 0 | 1 };
}

export const tipOf = (m: ChannelManager): number =>
	(m as unknown as { _currentBlockHeight: number })._currentBlockHeight;
export const stateOf = (r: IRun, i: 0 | 1): ChannelState =>
	r.p.managers[i].finalOpeningInfo(r.p.channelId)[0].state;
export const closeOf = (
	r: IRun,
	i: 0 | 1
): ReturnType<IConversionPair['stores'][0]['loadFinalSimpleClose']> =>
	r.p.stores[i].loadFinalSimpleClose(r.p.id);
export const start = (r: IRun, i: 0 | 1): { ok: boolean; error?: string } =>
	r.p.managers[i].initiateShutdown(r.p.channelId, SCRIPTS[i]);
export function blocks(r: IRun, n: number): void {
	for (const m of r.p.managers) {
		const tip = tipOf(m);
		for (let k = 1; k <= n; k++) m.handleNewBlock(tip + k);
	}
}

/** Both sides hold and broadcast one transaction, whose witness spends the funding. */
export function closed(r: IRun): Transaction {
	const raws = ([0, 1] as const).map((i) => {
		const close = closeOf(r, i)!;
		const raw = i === r.O ? close.localTransaction : close.peerTransaction;
		expect(raw, 'side ' + i + ' holds the close').to.be.a('string');
		expect(
			r.p.broadcasts[i].some((b) => b.toString('hex') === raw),
			'side ' + i + ' broadcasts it'
		).to.equal(true);
		expect(stateOf(r, i)).to.equal(ChannelState.CLOSED);
		return raw!;
	});
	expect(raws[0]).to.equal(raws[1]);
	const tx = Transaction.fromHex(raws[0]);
	const { script, value } = closeOf(r, 0)!.funding!;
	const prev = Buffer.from(script, 'hex');
	expect(
		ecc.verifySchnorr(
			tx.hashForWitnessV1(0, [prev], [value], Transaction.SIGHASH_DEFAULT),
			prev.subarray(2),
			tx.ins[0].witness[0]
		)
	).to.equal(true);
	return tx;
}
