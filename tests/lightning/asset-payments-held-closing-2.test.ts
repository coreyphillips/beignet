/**
 * #2187 Step 7, contract section 11 (3.1's variants of H3): pins of the
 * worker's mutants that H1 to H6 leave alive, in held-closing's world (6b's
 * sponsorWorld, R's fulfils refused by S's host, S pays R's hold invoice,
 * then R's exit).
 *
 * - H2b (pin of `height <= 0`): the node's height 0 after its first block:
 *   Q2 by 'expiry', the payment PENDING.
 * - H3c (pin of the hash check): R's read of the part answers another
 *   hash: Q2 by 'part'.
 * - H3d (pin of the owed fail's read): a part owed a held-forward failure
 *   reads as none, so the closing branch is not taken: Q2 by 'channel'.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { internals } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	pay,
	sponsorWorld,
	type ISponsorWorld
} from './helpers/asset-payments-sponsor';

const Q2 =
	'settleHeldHtlc: a part on a channel of the private splice profile cannot take its fulfil now; the parts stay held';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

interface IClosing {
	c: ISponsorWorld;
	hash: Buffer;
	n: Any;
	/** The reasons R's profileFulfilRefusal answers from now on. */
	reasons: string[];
	settle(): string;
}

/** HTLC 0 held at R, R's exit requested. */
async function closing(s: ReturnType<typeof scratch>): Promise<IClosing> {
	const c = await sponsorWorld(s, {
		generation: 5,
		coins: { R: Array.from({ length: 8 }, (): number => 10_000) }
	});
	c.refuseFulfils(c.R);
	const { hash } = await pay(c, 0, true);
	c.exit(c.R);
	const node = c.w.receiver.node;
	const n = internals(node) as Any;
	const reasons: string[] = [];
	const refusal = n.profileFulfilRefusal.bind(node);
	n.profileFulfilRefusal = (...a: unknown[]): unknown => {
		const r = refusal(...a) as { reason?: string } | undefined;
		reasons.push(String(r?.reason));
		return r;
	};
	return {
		c,
		hash,
		n,
		reasons,
		settle(): string {
			try {
				return String(node.settleHeldHtlc(hash));
			} catch (err) {
				return (err as Error).message;
			}
		}
	};
}

describe("Routed asset payments: the held settle on a closing channel, pins of section 3.1's variants (#2187 Step 7, section 11, H2b, H3c, H3d)", function () {
	this.timeout(120000);
	withAssetOpens();
	const s = scratch('asset-payments-held-closing-2-');
	afterEach(() => s.release());

	it("H2b (pin of height <= 0). the node's height 0 after its first block: Q2 by 'expiry', the payment PENDING", async () => {
		await withPaymentsSwitch(async () => {
			const h = await closing(s);
			try {
				expect(h.n.chainTipSeen).to.equal(true);
				h.n.currentBlockHeight = 0;
				expect(h.settle()).to.equal(Q2);
				expect(h.reasons).to.deep.equal(['expiry']);
				expect(h.c.w.receiver.node.getPayment(h.hash)?.status).to.equal(
					'PENDING'
				);
			} finally {
				h.c.close();
			}
		});
	});

	it("H3c (pin of the hash check). R's read of the part answers another hash: Q2 by 'part'", async () => {
		await withPaymentsSwitch(async () => {
			const h = await closing(s);
			try {
				const m = h.c.w.receiver.manager as unknown as Record<
					string,
					(id: Buffer, htlcId: bigint) => unknown
				>;
				const read = m.assetPaymentsReceivedHtlc.bind(h.c.w.receiver.manager);
				m.assetPaymentsReceivedHtlc = (id: Buffer, htlcId: bigint): unknown => {
					const r = read(id, htlcId) as Record<string, unknown> | undefined;
					return r && { ...r, paymentHash: Buffer.alloc(32, 0xee) };
				};
				expect(h.settle()).to.equal(Q2);
				expect(h.reasons).to.deep.equal(['part']);
			} finally {
				h.c.close();
			}
		});
	});

	it("H3d (pin of the owed fail's read). a part owed a held-forward failure reads as none, so the closing branch is not taken: Q2 by 'channel'", async () => {
		await withPaymentsSwitch(async () => {
			const h = await closing(s);
			try {
				const hex = h.c.w.p.id;
				h.n.owedHeldForwardFailures.set(`${hex}:0`, {
					inChannelIdHex: hex,
					fail: (): boolean => false
				});
				expect(h.settle()).to.equal(Q2);
				expect(h.reasons).to.deep.equal(['channel']);
			} finally {
				h.c.close();
			}
		});
	});
});
