export const BITKIT_WALLET_SEED_HASH_PREFIX = Buffer.from(
	'@Bitkit/wallet-uuid'
);

export const WALLET_ID_PREFIX = Buffer.from('@Beignet/wallet-id');

//How many addresses to generate when more are needed.
export const GENERATE_ADDRESS_AMOUNT = 5;

// TODO: Add this as a settings for users to adjust when needed.
export const GAP_LIMIT = 20;
export const GAP_LIMIT_CHANGE = 20;

/**
 * How long stop() waits for an in-flight refresh, and for the storage writes
 * already queued when it was called, before shutting down anyway. The two
 * share this one deadline.
 *
 * A refresh is not itself bounded: it awaits an Electrum client that falls into
 * an untimed server_version handshake whenever a network has no client, plus
 * caller-supplied storage and address callbacks that answer on their own
 * schedule. Anything sequenced behind stop() (closing a wallet, a network
 * switch, releasing an exclusive storage lease) waits with it, so one server
 * that accepts the socket and then says nothing would leave a wallet that
 * cannot be reopened until the process dies.
 *
 * Generous enough that a refresh which is merely slow still finishes and saves
 * its work. A longer scan on a slow server can exceed it and be abandoned mid
 * read, which costs nothing but the unsaved part of that scan; callers who
 * would rather wait can pass their own deadline.
 */
export const STOP_REFRESH_WAIT_MS = 30_000;

/**
 * How many PSBTs buildPsbt remembers for importSignedPsbt to check against.
 * The oldest is forgotten first; importing it then needs the unsigned PSBT.
 */
export const MAX_REMEMBERED_PSBT_BUILDS = 50;

/**
 * How many previous outputs formatTransactions remembers between refreshes.
 * The least recently used is forgotten first and looked up again when needed.
 */
export const MAX_REMEMBERED_PREVOUTS = 5_000;

/**
 * How many derivation branch nodes a wallet keeps. Its own address types
 * need a few dozen. Callers can pass any path to getAddressByPath, and a
 * PSBT to sign can carry any, so past this the cache starts over.
 */
export const MAX_CACHED_BRANCHES = 256;

/**
 * How many blocks deep a coinbase transaction must be before consensus lets a
 * transaction in the next block spend its outputs.
 */
export const COINBASE_MATURITY = 100;

export const TRANSACTION_DEFAULTS = {
	recommendedBaseFee: 256, // Total recommended tx base fee in sats
	dustLimit: 546, // Minimum value in sats for an output. Outputs below the dust limit may not be processed because the fees required to include them in a block would be greater than the value of the transaction itself.
	incrementalRelayFee: 1 // (sats/vbyte) What a replacement must pay for its own size on top of the fee it replaces (BIP 125 rule 4).
};

/**
 * The fewest vbytes a send is priced at for its fee at `satsPerByte`:
 * TRANSACTION_DEFAULTS.recommendedBaseFee (256 vB) below 2 sat/vB, and none
 * from 2 sat/vB up. Coin selection prices its candidate sets on it, and
 * pricing pads a smaller send to it unless skipsSizeFloor spares the send
 * (src/transaction/pricing.ts). The fee advisor's channel-open cost reads it
 * too, and so does a reverse swap's quote when the wallet has no price for
 * the funding (issues #2249 and #2263).
 * @param {number} satsPerByte
 * @returns {number}
 */
export const sizeFloorVbytes = (satsPerByte: number): number =>
	satsPerByte < 2 ? TRANSACTION_DEFAULTS.recommendedBaseFee : 0;
