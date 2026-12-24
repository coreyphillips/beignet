import { expect } from 'chai';
import crypto from 'crypto';
import sinon from 'sinon';
import * as ecdh from '../../src/lightning/crypto/ecdh';
import {
	derivePublicKey,
	deriveRevocationPubkey
} from '../../src/lightning/keys/derivation';
import {
	deriveCommitmentKeys,
	ICommitmentKeys
} from '../../src/lightning/channel/commitment-builder';

const point = (): Buffer => ecdh.getPublicKey(crypto.randomBytes(32));
const side = () => ({
	revocationBasepoint: point(),
	paymentBasepoint: point(),
	delayedPaymentBasepoint: point(),
	htlcBasepoint: point()
});
type Side = ReturnType<typeof side>;

/** BOLT 3, written out again rather than read from what is under test. */
function expected(local: Side, remote: Side, at: Buffer, isLocal: boolean) {
	const [holder, other] = isLocal ? [local, remote] : [remote, local];
	return {
		revocationPubkey: deriveRevocationPubkey(other.revocationBasepoint, at),
		localDelayedPubkey: derivePublicKey(holder.delayedPaymentBasepoint, at),
		remotePaymentPubkey: other.paymentBasepoint,
		localHtlcPubkey: derivePublicKey(holder.htlcBasepoint, at),
		remoteHtlcPubkey: derivePublicKey(other.htlcBasepoint, at)
	};
}
const hex = (keys: ICommitmentKeys) =>
	Object.fromEntries(
		Object.entries(keys).map(([k, v]) => [k, (v as Buffer).toString('hex')])
	);

describe('commitment keys kept between builds', function () {
	this.timeout(60_000);

	it('are derived once, however many times the commitment is built', () => {
		const [a, b, at] = [side(), side(), point()];
		const multiply = sinon.spy(ecdh, 'pointMultiply');
		const add = sinon.spy(ecdh, 'pointAdd');
		try {
			const first = hex(deriveCommitmentKeys(a, b, at, false));
			// The revocation key's two products, and one sum for each of the
			// four keys that are derived.
			expect([multiply.callCount, add.callCount]).to.deep.equal([2, 4]);
			for (let i = 0; i < 5; i++)
				expect(hex(deriveCommitmentKeys(a, b, at, false))).to.deep.equal(first);
			expect([multiply.callCount, add.callCount]).to.deep.equal([2, 4]);
		} finally {
			sinon.restore();
		}
	});

	it('are the keys BOLT 3 derives, first asked and asked again, past what is kept', () => {
		const [a, b, c] = [side(), side(), side()];
		const cases: [Side, Side, Buffer, boolean][] = [];
		for (let i = 0; i < 15; i++) {
			const at = point();
			for (const isLocal of [true, false])
				for (const peer of [b, c]) cases.push([a, peer, at, isLocal]);
		}
		// 60 sets, more than are kept: some are found and some derived afresh.
		for (let round = 0; round < 3; round++)
			for (const args of [...cases].sort(() => Math.random() - 0.5))
				expect(hex(deriveCommitmentKeys(...args))).to.deep.equal(
					hex(expected(...args))
				);
	});

	it('are told apart by every basepoint, the point and the holder', () => {
		const [a, b, at] = [side(), side(), point()];
		deriveCommitmentKeys(a, b, at, true);
		for (const field of Object.keys(a) as (keyof Side)[])
			for (const [l, r] of [
				[{ ...a, [field]: point() }, b],
				[a, { ...b, [field]: point() }]
			] as [Side, Side][])
				for (const isLocal of [true, false])
					expect(hex(deriveCommitmentKeys(l, r, at, isLocal))).to.deep.equal(
						hex(expected(l, r, at, isLocal))
					);
	});

	it('cannot be changed for the next caller by this one', () => {
		const [a, b, at] = [side(), side(), point()];
		const want = hex(expected(a, b, at, false));
		for (let i = 0; i < 3; i++) {
			const keys = deriveCommitmentKeys(a, b, at, false);
			expect(hex(keys)).to.deep.equal(want);
			for (const value of Object.values(keys)) (value as Buffer).fill(0);
		}
		expect(a.paymentBasepoint.equals(Buffer.alloc(33))).to.equal(false);
	});
});
