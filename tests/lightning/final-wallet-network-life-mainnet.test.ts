/**
 * A mainnet wallet's whole life with the gate opened by the test: the keys
 * and the chain hash of mainnet only. A place that takes regtest's fails
 * here, since the watch throws for any other coin type.
 */
import { itLivesOn } from './helpers/final-life';

describe('A mainnet wallet lives with the keys and the chain hash of mainnet', function () {
	this.timeout(180000);
	itLivesOn('mainnet');
});
