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
 * revoked anchors and taproot keys. They cover the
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
				'f92109b2253698987af824a28cabb75f97dfd118e63e2685a10fc7889fba8947',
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
				'f42aeeb57ad4c7911f1787980458e8abe7ee22d55b474fbba5a4e85aa49c18f9',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:SPEND_CONFIRMED',
			rowsAtEnd:
				'3ef97a44f7db0dc4c19d3b456647d8cf278681d73383fbb97de97e706eced4fd',
			resolved: true
		},
		monitorRowsStored: 370,
		monitorRows:
			'c5ed90a461cd26649dd7a68f097c39715a9a93dd523fe880d845bcfd467b2981',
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
				'2e2b26101329bd8bc87ee67002f33c194f05e2735abd9bd1c6a86f9d26663be1',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:SPEND_CONFIRMED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'4e66884c9afb234dce7c20cc485235f2b3b160676ce2e1076e75679315f73aa0',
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
				'a3d4f6756a891aaa3be2aef8554013c8b3422a74343a766c648a5e9a945274c1',
			resolved: true
		},
		monitorRowsStored: 370,
		monitorRows:
			'76d249aef9b5f522cefa907846af1d97d5e8c34d675c175e4dfd4097d1ec639d',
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
				'73f68c402c80b3d7b0e00e2ddd2cd1f64627d573de7cde9cb2286d6be9d96a70',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'67ea90d13b21b5fba6230c2903fc3fb178ae4d9eee111c0cf72e3c354aeac539',
			resolved: true
		},
		monitorRowsStored: 345,
		monitorRows:
			'4fb35241747d89bc754a051038279bf231ef432dd6b26f6e1909f5c65402061b',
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
				'4222b7b968ca361cfd0132e2f705d6f6872ec7f9587a12d5487e6075329e6387',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'33e07ddaff01a7d8da655c6292532d13d382f4da8a2e999bc65d106162a61171',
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
			'58db5232a8e8cd1ab5ada0c70fe43cab4101ac13fcec6410608cb5c42d4c84cb',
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
				'48fb8ad6756a02f7d7faa77a607d0e11aa35bbc8258be9d55bd6567a9a8ede3d',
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
				'eee4c8ac7f9c631cd76ec9eae0aa535e530efac3024c7907a617bba4db13199e',
			resolved: true
		},
		monitorRowsStored: 376,
		monitorRows:
			'b8fe2b54743e7d7dd352a3ec26d340686fb2bc34b9486852c65b3e1b11f4cefe',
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
				'810a549c5ca0843e7955d0fc2a7cd4c6bef0da6cc358d37db228f6bee744a65f',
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
				'97874d6c4a0c5095dd936023a55f23599a4e7e3ecb34db105a964fc4faf709ba',
			resolved: false
		},
		monitorRowsStored: 389,
		monitorRows:
			'185865024d51cd87e5b9f84f77c4b901ab3a2aaaf660ad295462d06553a508ae',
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
				'218ade3c88e93a8520b1a3e8497c07e5fa16478013759ec90b78d462529481b2',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'47d6ddf860f7ffd038807c6307f769ab44fb8b7856fbd8e65a9b18a1ede6f834',
			resolved: true
		},
		monitorRowsStored: 349,
		monitorRows:
			'a221fd1d26a688e61250ed538266f19ca3415ac2da5f835eb08bc71632d63fd7',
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
				'0b1e6d1599eabc615900f7f24a375273f473f2d840aa16dd1c68c044a1bfad4f',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'fccf9e7dfe4d9c7054f9a1c8b036e29618c2dcae91ed2aac035d17bbe74f55fe',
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
			'cf30998fe0cfbd19b70b8482ad271cfd7e16e652e3ecdb16a80c94c986b49c62',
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
				'd16a95eed7359013bede3ef9e7c8fb79319609651a0bd8e0d6808a82177993cf',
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
				'a95139e86e0af97a7efab97f6c3a4946413e70ae9eaf778508db3734668f3846',
			resolved: true
		},
		monitorRowsStored: 376,
		monitorRows:
			'e2a6698087e32b58fb4193aaa242642681d494ad0f9b832ab9de81b9b8535870',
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
				'a8fea4f48c3509be9c8e3f5a9e7c6c519c6e24637aa9f8233827c0a5218b70e7',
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
				'851e38411815170a6664a82f45d28dc35a0681be5e1bb16c84f31670035294b7',
			resolved: false
		},
		monitorRowsStored: 389,
		monitorRows:
			'c440280894957ef5356da24f3dd9e21193a9db3b356914b53beb09762d123b6a',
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
				'5809e83f6992c860879c8962033565585f4c45494ebe1527bed1cf922d954aec',
			trackedAtEnd:
				'RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'd2e169228d191dd300fa314b23c358936f35798c525c9046f7f996ee504e8d8e',
			resolved: true
		},
		monitorRowsStored: 349,
		monitorRows:
			'ff3206495e571aac2caa039e6ff8fc69a0f11a100245cb307322d136502e23eb',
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
				'83e181cc9719326e3ee1b876fc16c0683e6b5400909e58c73e78ffa7ba125c45',
			trackedAtEnd:
				'OFFERED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED RECEIVED_HTLC:IRREVOCABLY_RESOLVED OFFERED_HTLC:IRREVOCABLY_RESOLVED TO_LOCAL:IRREVOCABLY_RESOLVED TO_REMOTE:IRREVOCABLY_RESOLVED',
			rowsAtEnd:
				'8f5eabf5b10347779a925eedd50bbd4bd776295a0212093ac99a48968b19260f',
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
			'fd70a306d79215aced8846843337afd5c493f209f40a6d0c691a1de3fb30e92e',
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
