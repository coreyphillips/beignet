import { expect } from 'chai';
import { payments, script, Transaction } from 'bitcoinjs-lib';
import { mnemonicToSeedSync } from 'bip39';
import { getPublicKey } from '../../../src/lightning/crypto/ecdh';
import {
	generateFromSeed,
	MAX_INDEX
} from '../../../src/lightning/keys/shachain';
import { bip32RootFromSeed } from '../../../src/lightning/keys/wallet-keys';
import type { SqliteStorage } from '../../../src/lightning/storage/sqlite-storage';
import { ecc } from '../../../src/utils/ecc';
import { boundParticipant, signingFixture } from './final-opening-signing';
import { otherOpeningView } from './final-opening-commitment';
import {
	generateFinalGeneration,
	type FinalGeneration
} from './final-generation';
export type Side = ReturnType<typeof boundParticipant>;
/** A fresh original of the given generation, by default the plain update generation 2. */
export function generateSide(generation: FinalGeneration = 2) {
	const { binding, mnemonic } = generateFinalGeneration(generation);
	return boundParticipant(
		bip32RootFromSeed(mnemonicToSeedSync(mnemonic)),
		1,
		binding
	);
}
const policy = {
	htlcMinimumMsat: '1',
	maxHtlcValueInFlightMsat: '4000000000',
	maxAcceptedHtlcs: 40,
	channelReserveSats: '1000'
};
const defaultLimits = { local: policy, remote: policy };
/**
 * Opening terms a test may override. The defaults are the fixture's: dust
 * 354 on the opener's side and 1000 on the acceptor's, and at most 40
 * accepted HTLCs on each side.
 */
export interface IReadyPairTerms {
	localDustLimitSatoshis?: number;
	remoteDustLimitSatoshis?: number;
	maxAcceptedHtlcs?: number;
	/**
	 * #2365, opt-in: the acceptor's contribution in sats, 50 000 when unset.
	 * The opener funds the rest of the 140 000, from its own input.
	 */
	acceptorSats?: number;
	/** Opt-in: what the opener funds on top of that, so the channel holds as much more. */
	moreSats?: number;
}
function openingWithChange(
	alice: Side,
	bob: Side,
	overrides: IReadyPairTerms = {}
): ReturnType<typeof signingFixture> {
	const fixture = signingFixture(false, alice, bob);
	const { candidate, funding } = fixture;
	const terms = {
		...fixture.terms,
		...(overrides.localDustLimitSatoshis !== undefined && {
			localDustLimitSatoshis: overrides.localDustLimitSatoshis
		}),
		...(overrides.remoteDustLimitSatoshis !== undefined && {
			remoteDustLimitSatoshis: overrides.remoteDustLimitSatoshis
		})
	};
	const scripts = [alice, bob].map(
		(side) =>
			payments.p2wpkh({ pubkey: side.keys.channelBasepoints.fundingPubkey })
				.output!
	);
	// The value the acceptor's contribution moves to the opener's input.
	const moved =
		overrides.acceptorSats === undefined
			? 0
			: candidate.remoteContributionSats - overrides.acceptorSats;
	const more = overrides.moreSats ?? 0;
	candidate.localContributionSats += moved + more;
	candidate.remoteContributionSats -= moved;
	funding.outs[candidate.fundingOutputIndex].value += more;
	for (const [i, input] of candidate.inputs.entries()) {
		const prev = Transaction.fromHex(input.prevTxHex);
		prev.outs[0].script = scripts[i];
		prev.outs[0].value += i === 1 ? 110_030 - moved : 70 + moved + more;
		input.prevTxHex = prev.toHex();
		funding.ins[i].hash = prev.getHash();
	}
	funding.addOutput(scripts[1], 110_000);
	candidate.outputSerialIds.push('3');
	candidate.fundingTxHex = funding.toHex();
	return {
		...fixture,
		terms,
		counterpart: otherOpeningView(candidate, terms)
	};
}

export function walletSigner(
	key: Buffer,
	index: number,
	calls: number[]
): (
	tx: Transaction,
	indices: readonly number[],
	prevouts: { scripts: Buffer[]; values: bigint[] }
) => Buffer[][] {
	return (tx, indices, prevouts) => {
		calls.push(index);
		expect(indices).to.deep.equal([index]);
		const pubkey = getPublicKey(key);
		expect(prevouts.scripts[index]).to.deep.equal(
			payments.p2wpkh({ pubkey }).output
		);
		const digest = tx.hashForWitnessV0(
			index,
			payments.p2pkh({ pubkey }).output!,
			Number(prevouts.values[index]),
			Transaction.SIGHASH_ALL
		);
		return [
			[
				script.signature.encode(
					Buffer.from(ecc.sign(digest, key)),
					Transaction.SIGHASH_ALL
				),
				pubkey
			]
		];
	};
}

export function fundReadyPair(
	a: SqliteStorage,
	b: SqliteStorage,
	alice: Side,
	bob: Side,
	overrides: IReadyPairTerms = {}
): string {
	const { candidate, counterpart, terms, id } = openingWithChange(
		alice,
		bob,
		overrides
	);
	const htlcs = overrides.maxAcceptedHtlcs;
	const limits =
		htlcs === undefined
			? defaultLimits
			: {
					local: { ...policy, maxAcceptedHtlcs: htlcs },
					remote: { ...policy, maxAcceptedHtlcs: htlcs }
			  };
	const second = (p: typeof alice): string =>
		getPublicKey(
			generateFromSeed(p.keys.perCommitmentSeed, MAX_INDEX - 1n)
		).toString('hex');
	a.allocateFinalChannelKeyIndex(alice.index);
	b.allocateFinalChannelKeyIndex(bob.index);
	a.rememberFinalOpeningSession(
		candidate,
		bob.binding.nodeId,
		terms,
		alice.index,
		second(bob),
		limits
	);
	b.rememberFinalOpeningSession(
		counterpart.candidate,
		alice.binding.nodeId,
		counterpart.terms,
		bob.index,
		second(alice),
		limits
	);
	const local = a.finalOpeningTxComplete(id, alice.keys.fundingPrivkey);
	const peer = b.finalOpeningTxComplete(id, bob.keys.fundingPrivkey);
	a.rememberFinalPeerTxComplete(id, peer);
	b.rememberFinalPeerTxComplete(id, local);
	expect(() => a.finalOpeningChannelReady(id, alice.root)).to.throw();
	expect(() => a.renewFinalReestablishNonce(id, alice.root)).to.throw();
	const sa = a.signFinalPeerCommitment(id, terms, alice.root, alice.index);
	const sb = b.signFinalPeerCommitment(
		id,
		counterpart.terms,
		bob.root,
		bob.index
	);
	a.acceptFinalPeerCommitment(id, terms, alice.root, alice.index, sb);
	b.acceptFinalPeerCommitment(id, counterpart.terms, bob.root, bob.index, sa);
	const fa = a.finalOpeningTxSignatures(
		id,
		walletSigner(alice.keys.fundingPrivkey, 0, [])
	);
	b.rememberFinalPeerTxSignatures(id, fa);
	const fb = b.finalOpeningTxSignatures(
		id,
		walletSigner(bob.keys.fundingPrivkey, 1, [])
	);
	a.rememberFinalPeerTxSignatures(id, fb);
	const ra = a.finalOpeningChannelReady(id, alice.root),
		rb = b.finalOpeningChannelReady(id, bob.root);
	a.rememberFinalPeerChannelReady(id, rb, true);
	b.rememberFinalPeerChannelReady(id, ra, true);
	return id;
}
