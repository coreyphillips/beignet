/**
 * A regtest wallet's whole life, with the keys and the chain hash of regtest
 * only, and byte for byte as it was before a final wallet's network became a
 * record. The goldens (fixtures/final-wallet-network-goldens.json) were
 * captured from this file on the engine without the record: run it with
 * CAPTURE_FINAL_NETWORK_GOLDENS=1 to capture them again.
 *
 * Two have changed since. This side now stores why it closes a channel
 * (#2471), and the nonce that encrypts the row is one more draw from the fixed
 * randomness. So the random bytes that an asset channel's close sends after it
 * are other ones. The same goes for what follows a switch to an asset, which
 * now stores the IDs of what it puts into the channel. And since the signer
 * encrypts the entry of an asset record once, no longer twice, each such record
 * is one draw less: the same two parts send and sign with other random bytes
 * after it. With the draws of encryption.ts taken from a stream of their own,
 * each part is byte for byte what it was before that.
 */
import fs from 'fs';
import path from 'path';
import { expect } from 'chai';
import { finalWalletBinding } from '../../src/cli/final-wallet-init';
import { finalWalletIdentity } from '../../src/lightning/storage/final-wallet-format';
import { itLivesOn } from './helpers/final-life';
import { fixtureRecord } from './helpers/final-network';

const FILE = path.join(
	__dirname,
	'fixtures',
	'final-wallet-network-goldens.json'
);
const WORDS =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

function expectGolden(title: string, value: unknown): void {
	const goldens = fs.existsSync(FILE)
		? (JSON.parse(fs.readFileSync(FILE, 'utf8')) as Record<string, unknown>)
		: {};
	if (process.env.CAPTURE_FINAL_NETWORK_GOLDENS) {
		goldens[title] = value;
		fs.writeFileSync(FILE, JSON.stringify(goldens, null, '\t') + '\n');
	}
	expect(value).to.deep.equal(goldens[title]);
}

describe('A regtest wallet keeps the bytes of its whole life', function () {
	this.timeout(180000);

	it('seals the same identity in every generation', function () {
		expectGolden(
			this.test!.title,
			([1, 2, 3, 4, 5, 6] as const).map((generation): string =>
				finalWalletIdentity(
					'regtest.db',
					finalWalletBinding(WORDS, generation, fixtureRecord())
				)
			)
		);
	});

	itLivesOn('regtest', expectGolden);
});
