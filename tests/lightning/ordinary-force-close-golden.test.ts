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
 * spend, and nothing on a revoked commitment. They cover the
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
				'9be11d722e8bacf021c67337a9a9ada4ec8dc4830f280e0b5f48ca77877a2020',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:SPEND_CONFIRMED',
			rowsAtEnd:
				'0aca1d19186492ce0bbe20324772ba6d6b655aee71b7d92569f1d81327f474f0',
			resolved: true
		},
		monitorRowsStored: 370,
		monitorRows:
			'faa413e75eac8dffff0d8b57cc08644f6040f9129cf6ac4273a06c4e7526a34c',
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
				'903a491f8be207700d7fc0745addb62a677692b4199204ebfeb1b85c2768d396',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:SPEND_CONFIRMED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'6bdfc5de0a696429a4eee4680b9d97eb80eb9a2964a901aed9a2a983e7099912',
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
			'58ba577317117ecc53ad3dc10a598e6009dc231a8697dac941766f5509057ff2',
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
				'69fc6bc78b69131c02cfb3e8d8ebe51582a9f10402b014efd18e35f4bdbf3d9a',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'45e482487a39a59c3eb4555a4f5cf25e52827abec98fbe0cb2330de0ce9cec29',
			resolved: true
		},
		monitorRowsStored: 345,
		monitorRows:
			'6cee4da28d5eb456aff6c62f9e8f07c8b9e87c9e41fcccf0a70e0f17df2d3213',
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
				'ba5fc0cdc11cad293fed5469575972b2f191d048c6189228100bf1ac33de20f0',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'81aa4d4979431679b121209323341db4dc8e514e38904614490e46f8c7a7d744',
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
			'd6996f85c91451821358a4f87b39c48db9fb6008f15787d1ffda70aa0943417e',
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
			'dffefe721fd9142cf975389fb887fd24f65cc9b4ae759ce0ae1de2dfd1f3cab7',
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
				'a61613a328bf4c13c230ba767bc6233769e1163b39d84eb23086213d701ceb35',
			trackedAtEnd:
				'OFFERED_HTLC:CONFIRMED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'0f33fc67a48f2e51cefc0840779eab380d8d010165a2d7ba4c97d103cb49080c',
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
			'c9a0024b6d821429f25141f13dc534576ee410f7ab93e703172df9598bcd0c27',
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
				'7c10d93a03f273ebb416984ca4fbc0221236c94c34e918ddf824750d61044535',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'76c1059603617bbcb05c2b230803aef7edd141ffcc4fa5057b53858a1602cc02',
			resolved: true
		},
		monitorRowsStored: 349,
		monitorRows:
			'1514390e5dee19b361e61b92051f6d93758c47709fc57024b523573525d8a315',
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
				'224d5a9d456662c26a1df2b35de18af97f25002e0158b5a6673b73b06e700b42',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'9a3ee092ae10858cf391d38f0a2f5f246fa1da7aff05ab4eff6fa4bbe9e7076a',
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
			'3c7a3b187e71d95b62a29667ad94810eeda47eb6b8a35cc4026a8996af766da6',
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
			'21986b04b549ac2b0e28ccecfd1ebe8b0e2c37f125e157824005681701c3d4de',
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
				'84e39c1a11624392f282848f228a4b537a2a8cdef1cb4b5cfae7973f1d7807d9',
			trackedAtEnd:
				'OFFERED_HTLC:CONFIRMED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'9bcb4c76297b8deb13f406cde9e7523bf18cee26f2152d5d84be85b7bb504d1c',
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
			'1b10a160231e8564a113dbfadf66ca70d6ba4aa66fc7bfb2729e1598dec1010b',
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
				'8e7922a51a0728b31f91e83ccb7abfbe350c538d9b9975bf2d2664843278ccb1',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'261ce8fdf0eccd74e22f6d177c3f6abdd8b18bb034744bde48daa01bc46526d3',
			resolved: true
		},
		monitorRowsStored: 349,
		monitorRows:
			'6f424b1b853396c9175b1438f8711a2c028bac0379296dd08faebd45b3c2f817',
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
				'270668441af67429a1703acd4d334936f5115ac6ace4ee37e646ec4ce9aef562',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'737b4df9166206a1636a814bccc341ae5a25f0ed61e16120a230f31bbdd59acd',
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
			'8a7d9c33e528586205bab1a9c2ad23830a9d595bd1ae7eff9a647c2c4334364f',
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
