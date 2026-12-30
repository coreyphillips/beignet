/**
 * #2308: the device's release of wallet input bindings. A release claims
 * `wallet-release/<key>` once, in the device itself, and turns each listed
 * `wallet-input/` slot that holds exactly the ended attempt's family into
 * a released marker, in place; a bind over a marker is an update in
 * place. A binding of another family, a splice's or an opening's, is left
 * alone; those are released at their own ends (#2311).
 */
import { expect } from 'chai';
import { randomBytes } from 'crypto';
import path from 'path';
import { scratch } from './helpers/channel-type-pairs';
import { SqliteStorage } from '../../src/lightning/storage/sqlite-storage';
import { generateFinalDaemonWallet } from '../../src/lightning/storage/final-wallet-generation';
import type { IFinalWalletBinding } from '../../src/lightning/storage/final-wallet-format';
import {
	bindProbe,
	claimCount,
	deviceOf,
	deviceRelease,
	otherFamily,
	TRANSCRIPT_CHANGED,
	walletFamily
} from './helpers/conversion-input-release';

const REFUSED = 'throws: ' + TRANSCRIPT_CHANGED;
const outpoint = (): string => randomBytes(32).toString('hex') + ':0';
const key = (): string => 'conversion/' + randomBytes(32).toString('hex');

describe('Final opening authority: wallet input release (#2308)', function () {
	this.timeout(60000);
	const s = scratch('final-opening-authority-release-');
	after(() => s.release());

	function wallet(): {
		store: SqliteStorage;
		file: string;
		binding: IFinalWalletBinding;
	} {
		const { binding } = generateFinalDaemonWallet(true);
		const file = path.join(s.dir(), 'wallet.db');
		const store = SqliteStorage.createFinalWallet(file, binding);
		s.closing(() => store.close());
		expect(deviceOf(store), 'fixture: an original device').to.not.equal(null);
		return { store, file, binding };
	}

	it('U1. a release is a no-op on a slot of another family', () => {
		const { store } = wallet();
		const a = outpoint();
		const mine = otherFamily();
		deviceOf(store).bindFundingInputs([a], mine);
		expect(
			deviceRelease(store)(key(), [a], otherFamily()),
			'the release claims its key'
		).to.equal(true);
		expect(bindProbe(store, a), 'still bound').to.equal(REFUSED);
		expect(bindProbe(store, a, mine), 'to its own family').to.equal('binds');
	});

	it('U2. a release happens once per key: a repeat never undoes a later binding of the same family', () => {
		const { store } = wallet();
		const a = outpoint();
		const family = otherFamily();
		const k = key();
		const release = deviceRelease(store);
		deviceOf(store).bindFundingInputs([a], family);
		expect(release(k, [a], family), 'the first release').to.equal(true);
		expect(
			bindProbe(store, a, family),
			'attempt 2 binds the same family'
		).to.equal('binds');
		expect(release(k, [a], family), 'a repeat').to.equal(false);
		expect(bindProbe(store, a), "attempt 2's binding holds").to.equal(REFUSED);
		const other = otherFamily();
		expect(
			release(key(), [a], other),
			'another key of another family'
		).to.equal(true);
		expect(bindProbe(store, a), 'still held').to.equal(REFUSED);
	});

	it('U3. a bind over a released marker is an update in place: the claim count moves by the release claim alone, and the device opens again', () => {
		const { store, file, binding } = wallet();
		const a = outpoint();
		const b = outpoint();
		const family = otherFamily();
		deviceOf(store).bindFundingInputs([a, b], family);
		const before = claimCount(store);
		expect(deviceRelease(store)(key(), [a, b, a], family)).to.equal(true);
		expect(claimCount(store), 'one release claim').to.equal(before + 1);
		const next = otherFamily();
		deviceOf(store).bindFundingInputs([a, b], next);
		expect(claimCount(store), 'the rebind adds no claim').to.equal(before + 1);
		expect(deviceOf(store).claimed('wallet-input/' + a)).to.equal(true);
		store.close();
		const reopened = SqliteStorage.openFinalWallet(file, binding);
		s.closing(() => reopened.close());
		expect(
			deviceOf(reopened),
			'the authenticated count and every claim read'
		).to.not.equal(null);
		expect(claimCount(reopened)).to.equal(before + 1);
		for (const o of [a, b]) {
			expect(bindProbe(reopened, o), 'bound to the new family').to.equal(
				REFUSED
			);
			expect(bindProbe(reopened, o, next)).to.equal('binds');
		}
	});

	it('U4. an unknown key with no slot is harmless: no input slot appears, and a later bind is an ordinary claim', () => {
		const { store } = wallet();
		const a = outpoint();
		const before = claimCount(store);
		expect(deviceRelease(store)(key(), [a], otherFamily())).to.equal(true);
		expect(deviceRelease(store)(key(), [], otherFamily())).to.equal(true);
		expect(claimCount(store), 'the two release claims only').to.equal(
			before + 2
		);
		expect(deviceOf(store).claimed('wallet-input/' + a)).to.equal(false);
		const family = otherFamily();
		deviceOf(store).bindFundingInputs([a], family);
		expect(claimCount(store), 'the bind claims its slot').to.equal(before + 3);
		expect(bindProbe(store, a)).to.equal(REFUSED);
	});

	it('U5. a malformed release or a bind to the marker is refused before anything is written', () => {
		const { store } = wallet();
		const a = outpoint();
		const family = otherFamily();
		deviceOf(store).bindFundingInputs([a], family);
		const release = deviceRelease(store);
		const before = claimCount(store);
		const cases: [string, () => unknown][] = [
			[
				'an outpoint that is not one',
				(): unknown => release(key(), [a, 'zz:0'], family)
			],
			[
				'a family that is not 32 bytes',
				(): unknown => release(key(), [a], 'ab')
			],
			['an empty key', (): unknown => release('', [a], family)],
			['a key with a space', (): unknown => release('a b', [a], family)],
			[
				'a bind to the marker',
				(): void => deviceOf(store).bindFundingInputs([outpoint()], 'released')
			],
			[
				'a bind to a transcript that is not 32 bytes',
				(): void => deviceOf(store).bindFundingInputs([outpoint()], 'ab')
			]
		];
		for (const [what, run] of cases)
			expect(run, what).to.throw(/^Invalid wallet input/);
		expect(claimCount(store), 'nothing written').to.equal(before);
		expect(bindProbe(store, a), 'still bound').to.equal(REFUSED);
	});

	it("U6. a conversion's release leaves the splice and opening bindings, which still refuse another family", () => {
		const { store } = wallet();
		const channel = randomBytes(32).toString('hex');
		const parent = { txid: randomBytes(32).toString('hex'), outputIndex: 1 };
		const splice = outpoint();
		const opening = outpoint();
		const spliceFamily = walletFamily(channel, parent);
		const openingTranscript = otherFamily();
		deviceOf(store).bindFundingInputs([splice], spliceFamily);
		deviceOf(store).bindFundingInputs([opening], openingTranscript);
		expect(
			deviceRelease(store)(
				key(),
				[splice, opening],
				walletFamily(randomBytes(32).toString('hex'), parent)
			)
		).to.equal(true);
		for (const [what, o, own] of [
			['the plain splice input', splice, spliceFamily],
			['the opening input', opening, openingTranscript]
		] as const) {
			expect(bindProbe(store, o), what + ' refuses another family').to.equal(
				REFUSED
			);
			expect(bindProbe(store, o, own), what + ' keeps its own').to.equal(
				'binds'
			);
		}
	});

	it('U7. a bind that names a claimed release key is refused, and writes nothing (#2311)', () => {
		const { store } = wallet();
		const [a, b] = [outpoint(), outpoint()];
		const ended = 'opening/' + randomBytes(32).toString('hex');
		const family = otherFamily();
		const device = deviceOf(store);
		device.bindFundingInputs([a], family, ended);
		expect(device.fundingInputsReleased(ended)).to.equal(false);
		expect(device.releaseFundingInputs(ended, [a], family)).to.equal(true);
		expect(device.fundingInputsReleased(ended)).to.equal(true);
		const before = claimCount(store);
		expect(() => device.bindFundingInputs([a, b], family, ended)).to.throw(
			'Funding attempt has ended'
		);
		expect(claimCount(store)).to.equal(before);
		expect(bindProbe(store, a)).to.equal('binds');
	});
});
