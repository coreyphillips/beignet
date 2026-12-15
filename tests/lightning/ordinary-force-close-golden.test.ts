/**
 * An ordinary channel ends on chain as it did before asset channels existed
 * (issue #2093): a force close by either side with five HTLCs in flight, and
 * an old, revoked commitment of either side put on the chain, for the three
 * kinds of ordinary channel. Both nodes follow a chain through their own
 * watcher until nothing is left to do.
 *
 * The digests were captured from the source of the previous release
 * (4fdaeb60) by running tests/lightning/helpers/ordinary-force-close.ts
 * against it under the same counter in place of randomness, and captured
 * again when sweeps came to be priced on their signed size (#2106): only
 * the bytes, the rows and the txids in the refusals moved. Captured again
 * when a raise came to wait for the spends of its block (#2187, 7d): the
 * refusals were the node's own rebids, and one early 1.5x claim on the
 * revoked anchors and taproot keys. Then only the rows moved: a received
 * HTLC's output keeps what its own input showed in place of the whole
 * spend, and nothing on a revoked commitment. Again only the rows moved
 * when a monitor made between blocks came to start at the tip (#2213): a
 * claim sent at a mempool sighting records the height it went out at, not
 * 0. They cover the
 * outputs each node tracked once the commitment confirmed and at the end,
 * the bytes of every transaction each node handed on to be published in the
 * order it did, what the chain would not take, and every monitor row stored.
 */

import { expect } from 'chai';
import crypto from 'crypto';
import { ChannelManager } from '../../src/lightning/channel/channel-manager';
import { ChainWatcher } from '../../src/lightning/chain/chain-watcher';
import { signRemoteCommitment } from '../../src/lightning/channel/commitment-builder';
import { isTaprootChannel } from '../../src/lightning/channel/types';
import { randomBytes } from '../../src/lightning/crypto/provider';
import { createFundingScript } from '../../src/lightning/script/funding';
import { createTaprootFundingScript } from '../../src/lightning/script/funding-taproot';
import {
	serializeChainMonitorState,
	serializeChannelState
} from '../../src/lightning/storage/serialization';
import type {
	IOrdinaryForceCloseDigests,
	IOrdinaryForceCloseEngine,
	IOrdinaryForceCloseSide
} from './helpers/ordinary-force-close';
import { ordinaryForceClose } from './helpers/ordinary-force-close';
import { configOf, privAt, seedFor } from './helpers/taproot-revoked-fixture';
import { ORDINARY_NODES } from './helpers/untouchable-provider';

const ENGINE: IOrdinaryForceCloseEngine = {
	ChannelManager,
	ChainWatcher,
	configOf,
	seedFor,
	privAt,
	signRemoteCommitment,
	isTaprootChannel,
	serializeChannelState,
	serializeChainMonitorState,
	createFundingScript,
	createTaprootFundingScript,
	randomBytes
};

interface IGoldenSide {
	/** How many transactions the node handed on, and a digest of their bytes in order. */
	published: number;
	bytes: string;
	/** How many of them the chain would not take, and a digest of which and why. */
	refused: number;
	refusals: string;
	trackedAtClose: string;
	rowsAtClose: string;
	trackedAtEnd: string;
	rowsAtEnd: string;
	resolved: boolean;
}

interface IGolden {
	alice: IGoldenSide;
	bob: IGoldenSide;
	monitorRowsStored: number;
	monitorRows: string;
	height: number;
}

const reduceSide = (side: IOrdinaryForceCloseSide): IGoldenSide => ({
	published: side.order === '' ? 0 : side.order.split(' ').length,
	bytes: side.bytes,
	refused: side.refused.length,
	refusals: crypto
		.createHash('sha256')
		.update(side.refused.join('\n'))
		.digest('hex'),
	trackedAtClose: side.trackedAtClose,
	rowsAtClose: side.rowsAtClose,
	trackedAtEnd: side.trackedAtEnd,
	rowsAtEnd: side.rowsAtEnd,
	resolved: side.resolved
});

const reduce = (ended: IOrdinaryForceCloseDigests): IGolden => ({
	alice: reduceSide(ended.alice),
	bob: reduceSide(ended.bob),
	monitorRowsStored: ended.monitorRowsStored,
	monitorRows: ended.monitorRows,
	height: ended.height
});

const GOLDEN: Record<string, IGolden> = {
	'static_remotekey:current:alice': {
		alice: {
			published: 6,
			bytes: '5614198b71adadafe4ba4acfbf17665a589c8858ff0e58a3e5bb250447392201',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'OFFERED_HTLC:CONFIRMED RECEIVED_HTLC:SPEND_BROADCAST RECEIVED_HTLC:CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED TO_REMOTE:SPEND_CONFIRMED TO_LOCAL:CONFIRMED',
			rowsAtClose:
				'a3d8bf287aa1158125e022f03bf92ef263bf289b64506ecdfbd0aad3e1894812',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'a82f04b27ad744ed71e68d5e31e39539f3ebbdc3dbd765c73b653e1b8118c0ad',
			resolved: true
		},
		bob: {
			published: 3,
			bytes: '28d6133130ac653b0c367628f91740ca2140442ebbf86c514b2157085baa0c8b',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'RECEIVED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED TO_REMOTE:SPEND_CONFIRMED TO_LOCAL:CONFIRMED',
			rowsAtClose:
				'8aa71a976d8712e7a6113bd8f1e6e9f18632c1d677971c49efb244518835e3b2',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:SPEND_CONFIRMED',
			rowsAtEnd:
				'8938a9882ab969796762f05d6c469aee3acb19b118711e3c3677956eb7b5255a',
			resolved: true
		},
		monitorRowsStored: 370,
		monitorRows:
			'59e85850807b7c8e149c0b5da7caf78c70fed1562abeeb54ddead6ee61b0ab51',
		height: 447
	},
	'static_remotekey:current:bob': {
		alice: {
			published: 3,
			bytes: 'f1526b05e7d46e00977229f525a8a0b618ee47c381cb18824ed9ed888d647647',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'OFFERED_HTLC:CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED RECEIVED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED TO_LOCAL:CONFIRMED TO_REMOTE:SPEND_CONFIRMED',
			rowsAtClose:
				'3c894b007604f1a7a9f9d2a71c8467f6b7ff2d37749084fcf24aecb22b953d8a',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:SPEND_CONFIRMED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'05e1a04b8f99fb3c0e30c25b93e0a26a493b5c239e8a7c33b75e92d934a4f3a0',
			resolved: true
		},
		bob: {
			published: 6,
			bytes: '804a72a234c319e1890be0db781c552313a5b089087e17c28f1330dc30c033b7',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'RECEIVED_HTLC:CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED OFFERED_HTLC:CONFIRMED RECEIVED_HTLC:SPEND_BROADCAST TO_LOCAL:CONFIRMED TO_REMOTE:SPEND_CONFIRMED',
			rowsAtClose:
				'3c31f3dbf6de68d9068e14c15f9f064173d630194b93a0444064e0198d55e5be',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'1da5e9b8854a91499b08c187879ab113af1136951b2a032958916fbfcc7b14fa',
			resolved: true
		},
		monitorRowsStored: 370,
		monitorRows:
			'aa789d512360f4d083e929205eb387bc498b23d0303015fe06ee1fbecad9ac37',
		height: 447
	},
	'static_remotekey:revoked:alice': {
		alice: {
			published: 0,
			bytes: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose: '',
			rowsAtClose:
				'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
			trackedAtEnd: '',
			rowsAtEnd:
				'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
			resolved: false
		},
		bob: {
			published: 2,
			bytes: '6396b97b461dde9e0eaa1c1fc491a95896009adeb61590c797515db0d7086d42',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'RECEIVED_HTLC:SPEND_CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED TO_REMOTE:SPEND_CONFIRMED TO_LOCAL:SPEND_CONFIRMED',
			rowsAtClose:
				'c2ea82702601d1bf436ab2e0f18d39a6e8f5fc343c18c4aa60e892274c65078f',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'08bab79687f47208cea6c83bb84ecade15a72f78a4ff7b647ec52791049847c1',
			resolved: true
		},
		monitorRowsStored: 345,
		monitorRows:
			'f3b69a1668826645ec07eb55924088f7d2066be69cde59290073de27e801f628',
		height: 447
	},
	'static_remotekey:revoked:bob': {
		alice: {
			published: 2,
			bytes: 'd98234d348372189b6bb66ad6e290e8f7f238e7abd32662ad05a21746ceed910',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'OFFERED_HTLC:SPEND_CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED TO_LOCAL:SPEND_CONFIRMED TO_REMOTE:SPEND_CONFIRMED',
			rowsAtClose:
				'ac56214b61ecb8c5875fd8b3744f52c4ef9499db0caceb62d93f1495cff83f22',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'6ae397e71b32e93959e3d806683980235347e2c1993f00c0da0890707be1f78b',
			resolved: true
		},
		bob: {
			published: 0,
			bytes: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose: '',
			rowsAtClose:
				'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
			trackedAtEnd: '',
			rowsAtEnd:
				'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
			resolved: false
		},
		monitorRowsStored: 345,
		monitorRows:
			'8504c1ba5d2ecf9c564ccda25c2219239de4233d89f602267908fcc699c62d20',
		height: 447
	},
	'anchors:current:alice': {
		alice: {
			published: 8,
			bytes: '78b3fcdd9ac50df3c9c307f6138e7e2508b03d329b0f5fed5596415001621b65',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'OFFERED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED TO_REMOTE:CONFIRMED TO_LOCAL:CONFIRMED',
			rowsAtClose:
				'de4fb8b5b5ca059cfc46dc5cb090ae437541032797c6ab1b4a0d1b4373da8e0f',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_LOCAL:CONFIRMED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'0e65201b6132d7e2e2890763c71a71da2f1b73d0d769639d4144a012abfd4a63',
			resolved: false
		},
		bob: {
			published: 4,
			bytes: 'c6133b4dfba29546d11fc846ed79b0d54d3cc80b58dbe9dab82a7071e99564d5',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'RECEIVED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED TO_REMOTE:CONFIRMED TO_LOCAL:CONFIRMED',
			rowsAtClose:
				'63f8c180a3e23c28a848280a9c9351e8d22bc0c39bde7aa13a54aa15ab0b4a9f',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:SPEND_CONFIRMED',
			rowsAtEnd:
				'2f38ca433f0eb909a47aa8899dec084875f8cfa63a061db34c5dd6a4dcbc1318',
			resolved: true
		},
		monitorRowsStored: 376,
		monitorRows:
			'a455e92a7e0d871bb44c08f62dd2cce84347f65aa220b5e7d49c42a4a7abdea5',
		height: 447
	},
	'anchors:current:bob': {
		alice: {
			published: 4,
			bytes: '0f1c117e62c3984cc4b9213cd4a504a534d3be4cb21fd5456abdec4db0c1eda9',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'OFFERED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED TO_LOCAL:CONFIRMED TO_REMOTE:CONFIRMED',
			rowsAtClose:
				'c22331c4dd5a1c81f46369a5e19304bf5ed9c92c643c4bfdaee2a8fd4f45c411',
			trackedAtEnd:
				'OFFERED_HTLC:CONFIRMED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'4ebd3a1a99aa7d555bb9d9487df8bd46208501cc8d90fbce3d23fb35446754e5',
			resolved: false
		},
		bob: {
			published: 7,
			bytes: '4000d80e14b0366bc35fda07e05ebda7c7d18f13bf2fa4da1fab1a86a6b440a1',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'RECEIVED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED TO_LOCAL:CONFIRMED TO_REMOTE:CONFIRMED',
			rowsAtClose:
				'c3f57a56e2ef9a5631a1aa0a8da6b263791825c0bd9ceafc1dcb5eb34eff13f7',
			trackedAtEnd:
				'RECEIVED_HTLC:CONFIRMED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'46bc4c0c768acb9a39ed16b05f8baf2ec99ac6c59e4fd6bb997b94003be337fa',
			resolved: false
		},
		monitorRowsStored: 389,
		monitorRows:
			'656e0a6e8f0293718f3627a2751a81cb898ae17375c8d7f1ee27b869d0692e6f',
		height: 447
	},
	'anchors:revoked:alice': {
		alice: {
			published: 1,
			bytes: 'ea3576b70df603927f7ff46d7cac8c30a698b40f6dce2b34758cc0c8ffa8c4b1',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose: '',
			rowsAtClose:
				'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
			trackedAtEnd: '',
			rowsAtEnd:
				'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
			resolved: false
		},
		bob: {
			published: 5,
			bytes: '791e8ac489665f265e090f41130b2454324eaa57797b3a6a291c1b5de8fb7d4c',
			refused: 1,
			refusals:
				'c3fdb4a668d9bb47435f5890767e9ee4cbe432c6e4eb60d1b56d776bfc3e5987',
			trackedAtClose:
				'RECEIVED_HTLC:SPEND_CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED TO_REMOTE:CONFIRMED TO_LOCAL:SPEND_CONFIRMED',
			rowsAtClose:
				'28ae7135be1d57e3daeb4db3f97d798eeb851d0d8c54529deddd875947b03cfe',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'60f8e7d31f0c4f54f8830e85631529975d512d113913381098f0e5550814c9f9',
			resolved: true
		},
		monitorRowsStored: 349,
		monitorRows:
			'a91376dd41fbbf2823947ce083c7508a22cde5f8b7307131402d2b274a9f2ff6',
		height: 447
	},
	'anchors:revoked:bob': {
		alice: {
			published: 5,
			bytes: '23f08503187cf0af9c11d05cb6a688aad3a7e8a5100606a370e91b761f603da9',
			refused: 1,
			refusals:
				'b5a11f86246c3c0138e6697c2f29565824df5ee1279b8c395c727c88bcbe6a3e',
			trackedAtClose:
				'OFFERED_HTLC:SPEND_CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED TO_LOCAL:SPEND_CONFIRMED TO_REMOTE:CONFIRMED',
			rowsAtClose:
				'c86087022774946fc09ffa053b150bb684e5b928a4d7cad9984d680be7c6b556',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'2bd9775c741fede7e2f1dfb486da51e4557ca35352b2d061f9172e0a0fa500c2',
			resolved: true
		},
		bob: {
			published: 1,
			bytes: '1af54b8ae272beca514ece3d8d567d434345546c6404a61a2d52e89c47ba2b53',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose: '',
			rowsAtClose:
				'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
			trackedAtEnd: '',
			rowsAtEnd:
				'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
			resolved: false
		},
		monitorRowsStored: 349,
		monitorRows:
			'42aa3a08074c8703151c4147c007b354aff5c14b4b75b515f0772a6d877733d9',
		height: 447
	},
	'taproot:current:alice': {
		alice: {
			published: 8,
			bytes: 'a74ab5bf35c7791fbe4fbb2ed796b476913dafa45d665c0c14535ce8314facec',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'OFFERED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED TO_REMOTE:CONFIRMED TO_LOCAL:CONFIRMED',
			rowsAtClose:
				'315730c0fc88abf9b5e69a61d2eaf7079881846d8fe4d842ea04e9a296166b39',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_LOCAL:CONFIRMED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'a6077796dea852719a4b9843d46ac17cf074d0a821b8924697228aa3057b920f',
			resolved: false
		},
		bob: {
			published: 4,
			bytes: '4ed68c103b8177938bec79ea713b2293df012b7979374d1f98918de02e8861c2',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'RECEIVED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED TO_REMOTE:CONFIRMED TO_LOCAL:CONFIRMED',
			rowsAtClose:
				'de5812d6e8c9fa0fb7463d43c7eacfb17dc7fc6105eebf5ba7ffd8269b3d9b94',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:SPEND_CONFIRMED',
			rowsAtEnd:
				'5dcfead933510cd6924dd7c9f6cae91ac8d3892ed217712cacdf6d29a355e7b9',
			resolved: true
		},
		monitorRowsStored: 376,
		monitorRows:
			'1d099b7e01363b41544e0facdc92d8479b85858d3733f7c911bc551a1be94175',
		height: 447
	},
	'taproot:current:bob': {
		alice: {
			published: 4,
			bytes: '42763f350d0a7a95446122ee7ac5a09a039b837badcd9215d0211a15e4d691d4',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'OFFERED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED TO_LOCAL:CONFIRMED TO_REMOTE:CONFIRMED',
			rowsAtClose:
				'020661647d43297ced2eabb9aeb8d7c0dafe004dad2eca3a322879081d5979fe',
			trackedAtEnd:
				'OFFERED_HTLC:CONFIRMED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'92919c6535c302e8180b56c44bf1981f8a4d720bdc76d91a8561d52c36f48244',
			resolved: false
		},
		bob: {
			published: 7,
			bytes: '24daaeeeac4da023e21a1c37cbab3ab9a6866695447b18bcae0539c4fec39308',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose:
				'RECEIVED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED OFFERED_HTLC:CONFIRMED RECEIVED_HTLC:CONFIRMED TO_LOCAL:CONFIRMED TO_REMOTE:CONFIRMED',
			rowsAtClose:
				'3a22f23d6f268705ac6869d91e1eff48762f9457b9b5a72667681e766c1c5e2c',
			trackedAtEnd:
				'RECEIVED_HTLC:CONFIRMED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'57cb74668da99d039775752fdca50dab5d6db9b3f2b4d284c912eb5930f543ac',
			resolved: false
		},
		monitorRowsStored: 389,
		monitorRows:
			'f44bfa10e5d0a439c0b1ef808d4db5e43ae18baaf1c315e67e297b0f7d232ba4',
		height: 447
	},
	'taproot:revoked:alice': {
		alice: {
			published: 0,
			bytes: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose: '',
			rowsAtClose:
				'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
			trackedAtEnd: '',
			rowsAtEnd:
				'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
			resolved: false
		},
		bob: {
			published: 5,
			bytes: 'b547422c5992bda10ceb32b0e972a648f506edd79f2401ab029ebcc57c757686',
			refused: 1,
			refusals:
				'741087db5b59159ee8de91d1f35d2eacac787488bec5ac709ea84c7f020a493b',
			trackedAtClose:
				'RECEIVED_HTLC:SPEND_CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED TO_REMOTE:CONFIRMED TO_LOCAL:SPEND_CONFIRMED',
			rowsAtClose:
				'77443f7a9a4f5ec47b9377fe9af91a88819d801f8238554d9de789936e4607a4',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'79bd9b6e9933994c1d95d60c8b810c6370ae1f96db6d13cbbd46a6ad6ad02bdf',
			resolved: true
		},
		monitorRowsStored: 349,
		monitorRows:
			'835875b4cdf4fb24d1746ef6e200d4e61cda91e9b7e205dc5111b262ddd8cfcf',
		height: 447
	},
	'taproot:revoked:bob': {
		alice: {
			published: 5,
			bytes: 'ba66f96dd31202607d608d651576bfd30ec0449722e2a32be4c8f8061b39a8b9',
			refused: 1,
			refusals:
				'bb64e6c70061fc721263918a1af802205c54705d66630f350ba7ed5c2b096e22',
			trackedAtClose:
				'OFFERED_HTLC:SPEND_CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED RECEIVED_HTLC:SPEND_CONFIRMED OFFERED_HTLC:SPEND_CONFIRMED TO_LOCAL:SPEND_CONFIRMED TO_REMOTE:CONFIRMED',
			rowsAtClose:
				'7698f8509fb245e53d2f6639498d2b8b9fd99574804cf5620c8a1f313817273f',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'ab63da311e90aecfb1ced688798c02d89882b176fb6f6b548a32d026db19de90',
			resolved: true
		},
		bob: {
			published: 0,
			bytes: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			refused: 0,
			refusals:
				'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			trackedAtClose: '',
			rowsAtClose:
				'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
			trackedAtEnd: '',
			rowsAtEnd:
				'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
			resolved: false
		},
		monitorRowsStored: 349,
		monitorRows:
			'7027e38765e26b5e57d88b3904fa9a5ab2635773293ab069355958f1cf991d48',
		height: 447
	}
};

describe('an ordinary channel ends on chain as it did before (issue #2093)', function () {
	this.timeout(120_000);

	it('a taproot channel with a revoked commitment of bob put on the chain, while something else in the process draws randomness', async () => {
		// What made this file fail once in a full run. The counter that
		// stands in for randomness was one for the whole process, so a draw
		// by anything else while the scenario waited, such as a timer another
		// test file left behind, moved every later draw of the scenario by
		// one. The MuSig2 nonces of the commitment signatures are such draws.
		// The revoked commitment is kept with its witness in the monitor's
		// row, and nothing else that is compared here holds that witness.
		let drawing = true;
		const draw = (): void => {
			if (!drawing) return;
			crypto.randomBytes(32);
			setImmediate(draw);
		};
		setImmediate(draw);
		try {
			const ended = await ordinaryForceClose(
				ENGINE,
				'taproot',
				'revoked',
				'bob'
			);
			expect(ended.errors).to.deep.equal([]);
			expect(reduce(ended)).to.deep.equal(GOLDEN['taproot:revoked:bob']);
		} finally {
			drawing = false;
		}
	});

	for (const [who, extra] of ORDINARY_NODES) {
		for (const kind of ['static_remotekey', 'anchors', 'taproot'] as const) {
			for (const scenario of ['current', 'revoked'] as const) {
				for (const actor of ['alice', 'bob'] as const) {
					const what =
						scenario === 'current'
							? `force closed by ${actor}`
							: `with a revoked commitment of ${actor} put on the chain`;
					it(`a ${kind} channel between ${who}, ${what}`, async () => {
						const ended = await ordinaryForceClose(
							ENGINE,
							kind,
							scenario,
							actor,
							extra
						);
						expect(ended.errors).to.deep.equal([]);
						expect(reduce(ended)).to.deep.equal(
							GOLDEN[`${kind}:${scenario}:${actor}`]
						);
					});
				}
			}
		}
	}
});
