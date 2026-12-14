/**
 * #2187 Step 7, contract section 9 with v1.1 (7b.3): NOTE-R1's guard, the
 * drained stop's `resumedAt` recorded only when the head did not move
 * during the resume task (helpers/asset-payments-drain.ts).
 *
 * - N1 (pin, 5): AST's `replace` wrapped to raise a flag on return, and
 *   `head` wrapped to answer its next height plus one once, for the first
 *   read after the flag (the task's end read; v1.1 NIT-3): `resumedAt` is
 *   not that height.
 * - N2 (control, green at base; section 0.6): S's fee round with all of
 *   R's messages dropped, then a reconnect: both sides hold `reconnect`
 *   after it, and clear after the next.
 *
 * Texts are literals. Mutants are listed in the worker's mutants log.
 */
import { expect } from 'chai';
import { scratch } from './helpers/channel-type-pairs';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { payInvoice, profileNodePair } from './helpers/asset-payments-node';
import { withAssetOpens } from './helpers/auxiliary-nodes';
import {
	holdsOf,
	resumedAtOf,
	updatesOf,
	wrapResume
} from './helpers/asset-payments-drain';

interface IHead {
	nextNumber: bigint;
}

describe("Routed asset payments: the drained stop's resume height when the head moves during the resume task (#2187 Step 7, section 9 with v1.1, N1, N2)", function () {
	this.timeout(90000);
	withAssetOpens();
	const s = scratch('asset-payments-drain-5-');
	afterEach(() => s.release());

	it("N1 (pin, 5). the head read at the task's end answers one past its start: resumedAt is not that height", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			try {
				const inv = w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'n1'
				});
				payInvoice(w, inv);
				await w.settle();
				const S = w.sender.side;
				const real = w.p.stores[S].assetSpliceUpdateHead(w.p.id).nextNumber;
				const t = updatesOf(w.sender.manager) as Record<
					string,
					(...a: unknown[]) => unknown
				>;
				const replace = t.replace;
				const head = t.head;
				let flag = false;
				let answered = false;
				t.replace = async function (...a: unknown[]): Promise<unknown> {
					const out = await (replace.apply(this, a) as Promise<unknown>);
					flag = true;
					return out;
				};
				t.head = function (...a: unknown[]): unknown {
					const h = head.apply(this, a) as IHead;
					if (!flag || answered) return h;
					answered = true;
					return { ...h, nextNumber: h.nextNumber + 1n };
				};
				const resumes = wrapResume(w.sender.manager);
				w.p.disconnect();
				await w.p.reconnect();
				await resumes.idle();
				t.replace = replace;
				t.head = head;
				expect(answered).to.equal(true);
				expect(resumedAtOf(w.sender.manager, w.p.id)).to.not.equal(real + 1n);
			} finally {
				w.close();
			}
		});
	});

	it("N2 (control, green at base). a fee round with all of R's messages dropped, then a reconnect: both sides hold reconnect, and clear after the next reconnect", async () => {
		await withPaymentsSwitch(async () => {
			const w = await profileNodePair(s, { generation: 5 });
			try {
				const S = w.sender.side;
				const R = w.receiver.side;
				const inv = w.receiver.node.createInvoice({
					amountMsat: 5_000n,
					description: 'n2'
				});
				payInvoice(w, inv);
				await w.settle();
				const feerate = w.p.stores[S].assetSpliceUpdateHead(w.p.id).committed!
					.feerate;
				w.p.link.drop((m): boolean => m.from === R);
				await w.sender.manager.startAssetSpliceUpdate(w.p.channelId, [
					{ kind: 'fee', feeratePerKw: feerate }
				]);
				await w.settle();
				w.p.link.clearRules();
				const reconnect = async (): Promise<void> => {
					const a = wrapResume(w.sender.manager);
					const b = wrapResume(w.receiver.manager);
					w.p.disconnect();
					await w.p.reconnect();
					await a.idle();
					await b.idle();
					await w.settle();
				};
				await reconnect();
				expect(holdsOf(w.sender.node, w.p.channelId)).to.deep.equal([
					'reconnect'
				]);
				expect(holdsOf(w.receiver.node, w.p.channelId)).to.deep.equal([
					'reconnect'
				]);
				await reconnect();
				expect(holdsOf(w.sender.node, w.p.channelId)).to.deep.equal([]);
				expect(holdsOf(w.receiver.node, w.p.channelId)).to.deep.equal([]);
			} finally {
				w.close();
			}
		});
	});
});
