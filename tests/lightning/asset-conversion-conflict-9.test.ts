/**
 * #2151 Step 6b, contract section 13 B7, V14 and R5 and v1.2 item 3: the
 * node's routing of a final channel's verdict and frames (sections 2 and
 * 3), its splice_aborted handler (v1.2 item 3), and the exchange's three
 * constants (section 6). The node is built with `Object.create`, as
 * final-channel-ready-transport.test.ts builds one, with stubs for what
 * each path reads.
 *
 * Assumed, as conversion-conflict.ts names it: the node keeps the handle
 * `attachConversionChain` returns as its private `conversionChain`, beside
 * `chainWatcher` (v1.1 item 5).
 */
import { EventEmitter } from 'events';
import { expect } from 'chai';
import sinon from 'sinon';
import {
	LightningNode,
	SPLICE_CONFLICT_REFUTATION_TTL_MS,
	SPLICE_CONFLICT_REQUEST_BACKOFF_MS,
	SPLICE_CONFLICT_REQUEST_TIMEOUT_MS
} from '../../src/lightning/node/lightning-node';
import { ChainWatcher } from '../../src/lightning/chain/chain-watcher';
import { BeignetCustomSubtype } from '../../src/lightning/message/custom';
import {
	encodeSpliceConflict,
	encodeSpliceConflictAck
} from '../../src/lightning/message/splice-conflict';
import { TwoExitBackend } from './helpers/conversion-two-exits';
import {
	CONFLICT_CONSTANTS,
	conflictModule
} from './helpers/conversion-conflict';

const FINAL = Buffer.alloc(32, 0xf1);
const LEGACY = Buffer.alloc(32, 0x1e);
const PEER = '02' + '7a'.repeat(32);
const SPLICE = 'a1b2c3d4'.repeat(8);
const CONFLICT = '0f1e2d3c'.repeat(8);

interface INodeView {
	onSpliceInputConflict(
		channelId: Buffer,
		spliceTxid: string,
		conflictTxid: string,
		inputIndex: number,
		height: number
	): void;
	handleSpliceConflictMessage(msg: {
		peerPubkey: string;
		subtype: number;
		payload: Buffer;
	}): void;
	wireChannelManagerEvents(): void;
}

/** A node over `fields`, with the members each path reads. */
const nodeOf = (fields: Record<string, unknown>): INodeView =>
	Object.assign(
		Object.create(LightningNode.prototype),
		fields
	) as unknown as INodeView;

/** A legacy channel with nothing in flight: the legacy verdict path stops at once. */
const legacyChannel = {
	getFullState: (): { spliceInFlight: undefined } => ({
		spliceInFlight: undefined
	})
};
const getChannel = (id: Buffer): typeof legacyChannel | undefined =>
	id.equals(LEGACY) ? legacyChannel : undefined;

const request = (id: Buffer): Buffer =>
	encodeSpliceConflict({
		channelId: id,
		spliceTxid: Buffer.from(SPLICE, 'hex'),
		conflictTxid: Buffer.from(CONFLICT, 'hex'),
		inputIndex: 1
	});
const ack = (id: Buffer): Buffer =>
	encodeSpliceConflictAck({
		channelId: id,
		spliceTxid: Buffer.from(SPLICE, 'hex'),
		agreed: true,
		reason: ''
	});

describe('Asset conversion conflict 9 (#2151 Step 6b, B7, V14 and R5: the node)', function () {
	this.timeout(60000);
	afterEach(() => sinon.restore());

	it("B7. the watcher's verdict for a channel with no legacy Channel reaches the conversion's handle, and one for a legacy channel does not (section 2, v1.1 item 5)", () => {
		const verdicts: unknown[][] = [];
		const node = nodeOf({
			channelManager: { getChannel },
			conversionChain: {
				verdict: (...a: unknown[]): void => {
					verdicts.push(a);
				}
			}
		});
		node.onSpliceInputConflict(FINAL, SPLICE, CONFLICT, 1, 600_002);
		// Since #2151 Step 6c2 (v1.4 item 7) the node passes the emit's
		// sixth argument, current, as it comes: undefined from this
		// five-argument call.
		expect(verdicts, 'a final channel').to.deep.equal([
			[FINAL.toString('hex'), SPLICE, CONFLICT, 1, 600_002, undefined]
		]);
		node.onSpliceInputConflict(LEGACY, SPLICE, CONFLICT, 1, 600_002);
		expect(verdicts, 'a legacy channel').to.have.length(1);
	});

	it("V14. subtypes 64 and 65 for a channel with no legacy Channel reach the manager raw, and a legacy channel's still reach the legacy handlers (section 3)", () => {
		const frames: unknown[][] = [];
		const legacy: unknown[][] = [];
		const node = nodeOf({
			channelManager: {
				getChannel,
				handleAssetOpenFrame: (
					peer: string,
					subtype: number,
					raw: Buffer
				): void => {
					frames.push([peer, subtype, raw.toString('hex')]);
				}
			},
			handleSpliceConflict: async (
				peer: string,
				m: { channelId: Buffer }
			): Promise<void> => {
				legacy.push(['request', peer, m.channelId.toString('hex')]);
			},
			handleSpliceConflictAck: (
				peer: string,
				m: { channelId: Buffer }
			): void => {
				legacy.push(['ack', peer, m.channelId.toString('hex')]);
			}
		});
		const S = BeignetCustomSubtype.SPLICE_CONFLICT;
		const A = BeignetCustomSubtype.SPLICE_CONFLICT_ACK;
		node.handleSpliceConflictMessage({
			peerPubkey: PEER,
			subtype: S,
			payload: request(FINAL)
		});
		node.handleSpliceConflictMessage({
			peerPubkey: PEER,
			subtype: A,
			payload: ack(FINAL)
		});
		expect(frames, 'a final channel: the manager').to.deep.equal([
			[PEER, S, request(FINAL).toString('hex')],
			[PEER, A, ack(FINAL).toString('hex')]
		]);
		expect(legacy, 'a final channel: no legacy handler').to.deep.equal([]);
		node.handleSpliceConflictMessage({
			peerPubkey: PEER,
			subtype: S,
			payload: request(LEGACY)
		});
		node.handleSpliceConflictMessage({
			peerPubkey: PEER,
			subtype: A,
			payload: ack(LEGACY)
		});
		expect(legacy, 'a legacy channel: the legacy handlers').to.deep.equal([
			['request', PEER, LEGACY.toString('hex')],
			['ack', PEER, LEGACY.toString('hex')]
		]);
		expect(frames, 'a legacy channel: not the manager').to.have.length(2);
	});

	it("SA1. the manager's splice:aborted for a final channel leaves its conversion's input watches armed; a legacy channel's are still dropped (v1.2 item 3)", async () => {
		const cm = Object.assign(new EventEmitter(), { getChannel });
		const watcher = new ChainWatcher({
			backend: new TwoExitBackend(),
			channelManager: cm,
			missingDebounceMs: 0
		} as never);
		watcher.on('error', (): undefined => undefined);
		await watcher.start();
		try {
			for (const id of [FINAL, LEGACY])
				watcher.watchSpliceInput(id, SPLICE, {
					txid: CONFLICT,
					vout: 0,
					script: Buffer.from('0014' + '11'.repeat(20), 'hex'),
					inputIndex: 1
				});
			const node = nodeOf({
				channelManager: cm,
				chainWatcher: watcher,
				emitStructuredLog: (): void => undefined,
				notifySpliceAbortedObservers: (): void => undefined,
				fulfillSettledReceivedHtlcsAfterSplice: (): void => undefined
			});
			node.wireChannelManagerEvents();
			cm.emit('splice:aborted', FINAL, 'aborted');
			expect(
				watcher.spliceInputWatchesFor(FINAL).map((w): number => w.inputIndex),
				'a final channel keeps its input watch'
			).to.deep.equal([1]);
			cm.emit('splice:aborted', LEGACY, 'aborted');
			expect(
				watcher.spliceInputWatchesFor(LEGACY),
				"a legacy channel's are dropped, as today"
			).to.deep.equal([]);
			expect(
				watcher.spliceInputWatchesFor(FINAL),
				'still armed'
			).to.have.length(1);
		} finally {
			watcher.stop();
		}
	});

	it("R5. the exchange's three constants equal the node's legacy ones (section 6)", () => {
		const mod = conflictModule();
		expect({
			CONVERSION_CONFLICT_TIMEOUT_MS: mod.CONVERSION_CONFLICT_TIMEOUT_MS,
			CONVERSION_CONFLICT_BACKOFF_MS: mod.CONVERSION_CONFLICT_BACKOFF_MS,
			CONVERSION_CONFLICT_REFUTATION_TTL_MS:
				mod.CONVERSION_CONFLICT_REFUTATION_TTL_MS
		}).to.deep.equal({
			CONVERSION_CONFLICT_TIMEOUT_MS: SPLICE_CONFLICT_REQUEST_TIMEOUT_MS,
			CONVERSION_CONFLICT_BACKOFF_MS: SPLICE_CONFLICT_REQUEST_BACKOFF_MS,
			CONVERSION_CONFLICT_REFUTATION_TTL_MS: SPLICE_CONFLICT_REFUTATION_TTL_MS
		});
		expect(CONFLICT_CONSTANTS, 'the contract values').to.deep.equal({
			CONVERSION_CONFLICT_TIMEOUT_MS: SPLICE_CONFLICT_REQUEST_TIMEOUT_MS,
			CONVERSION_CONFLICT_BACKOFF_MS: SPLICE_CONFLICT_REQUEST_BACKOFF_MS,
			CONVERSION_CONFLICT_REFUTATION_TTL_MS: SPLICE_CONFLICT_REFUTATION_TTL_MS
		});
	});
});
