/** What the tests of the messages of a cooperative close share. */
import type { BIP32Interface } from 'bip32';
import { expect } from 'chai';
import type { ChannelManager } from '../../../src/lightning/channel/channel-manager';
import { getPublicKey } from '../../../src/lightning/crypto/ecdh';
import { encodeShutdownMessage } from '../../../src/lightning/message/channel-close';
import { MessageType } from '../../../src/lightning/message/types';
import type { IConversionPair } from './conversion-managers';
import { settleLong } from './conversion-two-exits';

export interface ICrossing {
	/** Begins what the close crosses. Its caller is told nothing here. */
	begin(): unknown;
	/** The side that closes, and its script. */
	closer: 0 | 1;
	script: Buffer;
	/** How many messages of what begins are read before the close starts. */
	read: number;
	/** Whose messages on their way are read first. */
	first: 0 | 1;
}

/** Everything on its way when the close starts is read after that. */
export async function cross(
	p: IConversionPair,
	{ begin, closer, script, read, first }: ICrossing
): Promise<ReturnType<ChannelManager['initiateShutdown']>> {
	const upTo = p.link.delivered.length + read;
	p.link.hold((): boolean => p.link.delivered.length >= upTo);
	begin();
	await settleLong(p);
	const closing = p.managers[closer].initiateShutdown(p.channelId, script);
	p.link.clearRules();
	p.link.hold((m) => m.from !== first);
	p.link.release((m) => m.from === first);
	await settleLong(p);
	p.link.clearRules();
	p.link.release();
	await settleLong(p);
	return closing;
}

/**
 * Both sides of a plain final channel hold both transactions of its close, and
 * neither asked for another connection.
 */
export function expectClosed(p: IConversionPair): void {
	const [a, b] = p.stores.map((store) => store.loadFinalSimpleClose(p.id)!);
	for (const state of [a, b]) {
		expect(state?.localTransaction).to.be.a('string');
		expect(state.peerTransaction).to.be.a('string');
	}
	expect(a.localTransaction).to.equal(b.peerTransaction);
	expect(b.localTransaction).to.equal(a.peerTransaction);
	expect(p.recycled).to.deep.equal([[], []]);
}

/** What each side sent of `names` since `from`. */
export const sentOf = (
	p: IConversionPair,
	from: number,
	...names: string[]
): string[] =>
	p.link.sent
		.slice(from)
		.filter(({ name }) => names.includes(name))
		.map((m) => m.from + ':' + m.name);

export const rootOf = (p: IConversionPair, i: 0 | 1): BIP32Interface =>
	(
		p.managers[i] as unknown as {
			config: { finalOpening: { root: BIP32Interface } };
		}
	).config.finalOpening.root;

/** A valid `shutdown` of a plain final channel that neither store of the pair made. */
export const madeShutdown = (p: IConversionPair, script: Buffer): Buffer =>
	encodeShutdownMessage({
		channelId: p.channelId,
		scriptPubkey: script,
		shutdownNonce: Buffer.concat(
			[1, 2].map((byte) => getPublicKey(Buffer.alloc(32, byte)))
		)
	});

/** Counts what side i's signer is asked: its keys, its nonces and its file. */
export function signerOf(p: IConversionPair, i: 0 | 1): { asked: number } {
	const count = { asked: 0 };
	const { openingAuthority } = p.stores[i] as unknown as {
		openingAuthority: object;
	};
	for (const [on, names] of [
		[
			openingAuthority,
			['nonceContext', 'commitLifecycleEntry', 'claim', 'finish']
		],
		[rootOf(p, i), ['derive', 'deriveHardened', 'derivePath']]
	] as const) {
		const members = on as Record<string, (...args: unknown[]) => unknown>;
		for (const name of names) {
			const ask = members[name].bind(on);
			members[name] = (...args): unknown => {
				count.asked++;
				return ask(...args);
			};
		}
	}
	return count;
}

/**
 * Side `from`'s `shutdown`, as side `to` has it on record, arrives three times
 * more. Returns what that asked of its signer, and what it sent and reported.
 */
export async function shutdownAgain(
	p: IConversionPair,
	from: 0 | 1
): Promise<{ asked: number; sent: string[]; errors: string[] }> {
	const to = (1 - from) as 0 | 1;
	const close = (): string =>
		JSON.stringify(p.stores[to].loadFinalSimpleClose(p.id));
	const before = close();
	const payload = Buffer.from(
		(JSON.parse(before) as { peerShutdown: string }).peerShutdown,
		'hex'
	);
	const [mark, errors] = [p.link.sent.length, p.errors[to].length];
	const signer = signerOf(p, to);
	for (let n = 0; n < 3; n++)
		p.managers[to].handleMessage(
			p.nodeIds[from],
			MessageType.SHUTDOWN,
			payload
		);
	await settleLong(p);
	const { asked } = signer;
	expect(close(), 'the close on record').to.equal(before);
	return {
		asked,
		sent: p.link.sent.slice(mark).map((m) => m.from + ':' + m.name),
		errors: p.errors[to].slice(errors)
	};
}
/** What a `shutdown` that comes again asks, sends and reports. */
export const NOTHING = { asked: 0, sent: [], errors: [] };
