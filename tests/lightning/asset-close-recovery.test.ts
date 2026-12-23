/**
 * #2226: the cooperative close of an asset channel of the private splice
 * profile across cuts, restarts, lost records and host faults.
 */
import { expect } from 'chai';
import { ChannelState } from '../../src/lightning/channel/types';
import { scratch } from './helpers/channel-type-pairs';
import { settleLong } from './helpers/conversion-two-exits';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { sha256 } from '../../src/lightning/crypto/provider';
import {
	decodeAssetOpenFrame,
	encodeAssetOpenFrame
} from '../../src/lightning/message/asset-open';
import {
	BEIGNET_CUSTOM_MESSAGE_TYPE,
	BeignetCustomSubtype,
	decodeCustomMessage,
	encodeCustomMessage
} from '../../src/lightning/message/custom';
import {
	blocks,
	closeOf,
	closed,
	run,
	start,
	stateOf
} from './helpers/asset-close-run';

describe('Recovery of a cooperative close of an asset channel (#2226)', function () {
	this.timeout(300000);
	const s = scratch('asset-close-recovery-');
	after(() => s.release());

	for (const [mode, who] of [
		['reconnect', 'O'],
		['reconnect', 'A'],
		['restart', 'O'],
		['restart', 'A']
	] as const)
		it(`a cut at any message of the ${
			who === 'O' ? 'opener' : 'acceptor'
		}, then a ${mode}, still ends in one signed transaction, and dropped layouts are released`, async () => {
			await withPaymentsSwitch(async () => {
				const names = [
					'SHUTDOWN',
					'asset_close:layout',
					'asset_close:layout_ack',
					'asset_close_consent',
					'asset_close:authorization',
					'asset_close:final_ack',
					'asset_close:final'
				];
				for (const name of names) {
					const r = await run(s, 5);
					const { p } = r;
					p.link.cutAt({ from: r[who], name });
					expect(start(r, r.O).ok).to.equal(true);
					await settleLong(p);
					expect(p.link.connected, name + ' cuts').to.equal(false);
					if (mode === 'restart') {
						p.crash(0);
						p.crash(1);
					}
					await p.reconnect();
					await settleLong(p);
					const tx = closed(r);
					for (const h of r.hosts) {
						const kept = h.retained.at(-1)!;
						expect(kept.txid).to.equal(tx.getId());
						// Nothing names the signed attempt as dropped, and every
						// other retained attempt is.
						const dropped = h.abandoned.map((a) => a.attempt);
						expect(dropped).to.not.include(kept.attempt.toString('hex'));
						for (const other of h.retained)
							if (!other.attempt.equals(kept.attempt))
								expect(dropped).to.include(other.attempt.toString('hex'));
					}
				}
			});
		});

	it('a device that claimed its signature but lost the record signs the same close again, on either side', async () => {
		await withPaymentsSwitch(async () => {
			for (const who of ['O', 'A'] as const) {
				const r = await run(s, 5);
				const store = r.p.stores[r[who]] as unknown as {
					openingAuthority: {
						finish(slot: string, ...rest: unknown[]): Buffer;
					};
				};
				const authority = store.openingAuthority;
				const finish = authority.finish.bind(authority);
				authority.finish = (slot, ...rest): Buffer => {
					if (!slot.startsWith('asset-close-')) return finish(slot, ...rest);
					delete (authority as Partial<typeof authority>).finish;
					throw new Error('device stopped');
				};
				expect(start(r, r.O).ok).to.equal(true);
				await settleLong(r.p);
				expect(r.p.errors[r[who]].join()).to.contain('device stopped');
				const agreed = closeOf(r, r[who])!.asset!.agreed;
				blocks(r, 1);
				await settleLong(r.p);
				closed(r);
				expect(closeOf(r, r[who])!.asset!.agreed).to.deep.equal(agreed);
				expect(r.hosts[0].retained).to.have.length(1);
			}
		});
	});

	it('a tampered signature is refused without an answer, and the real one still completes the close', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			p.link.drop({ from: O, name: 'asset_close:final' }, true);
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			const sent = decodeCustomMessage(p.link.dropped.at(-1)!.payload);
			const frame = decodeAssetOpenFrame(sent.payload.subarray(32));
			const bytes = Buffer.from(frame.bytes);
			bytes[40] ^= 1;
			p.link.inject(
				O,
				BEIGNET_CUSTOM_MESSAGE_TYPE,
				encodeCustomMessage(
					BeignetCustomSubtype.ASSET_CLOSE,
					Buffer.concat([
						sent.payload.subarray(0, 32),
						encodeAssetOpenFrame({ ...frame, bytes, digest: sha256(bytes) })
					])
				)
			);
			await settleLong(p);
			expect(p.errors[A].join()).to.contain('Invalid asset close signature');
			expect(closeOf(r, A)!.peerTransaction).to.equal(undefined);
			expect(p.stores[A].assetCloseSigning(p.id)).to.equal(false);
			blocks(r, 1);
			await settleLong(p);
			closed(r);
		});
	});

	it('the opener keeps the agreed close across a cut, and releases it once the next one is agreed', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			p.link.cutAt({ from: A, name: 'asset_close:final_ack' });
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			expect(p.link.connected).to.equal(false);
			const { attempt } = closeOf(r, O)!.asset!.agreed;
			for (const h of r.hosts) expect(h.abandoned).to.deep.equal([]);
			await p.reconnect();
			await settleLong(p);
			closed(r);
			const next = closeOf(r, O)!.asset!.agreed.attempt;
			expect(next).to.not.equal(attempt);
			for (const h of r.hosts)
				expect(h.abandoned.map((x) => x.attempt)).to.deep.equal([attempt]);
		});
	});

	it('a layout dropped while the host keeps its proofs is released after them', async () => {
		await withPaymentsSwitch(async () => {
			const r = await run(s, 5);
			const { p, O, A } = r;
			const host = r.hosts[A];
			let kept!: () => void;
			host.gate = (): Promise<void> => {
				host.gate = undefined;
				return new Promise((resolve) => (kept = resolve));
			};
			expect(start(r, O).ok).to.equal(true);
			await settleLong(p);
			p.disconnect();
			await settleLong(p);
			expect(host.abandoned).to.deep.equal([]);
			kept();
			await settleLong(p);
			expect(host.abandoned.map((x) => x.attempt)).to.deep.equal(
				host.retained.map((x) => x.attempt.toString('hex'))
			);
			await p.reconnect();
			await settleLong(p);
			closed(r);
			expect(host.retained).to.have.length(2);
			expect(host.abandoned).to.have.length(1);
		});
	});

	it('a fault of either host drops the layout on both sides, and the opener offers another after 6 blocks', async () => {
		await withPaymentsSwitch(async () => {
			for (const [who, member] of [
				['O', 'proposeClose'],
				['A', 'describeClose'],
				['O', 'prepareClose'],
				['A', 'authorize'],
				['O', 'finalize'],
				['A', 'retainClose']
			] as const) {
				const r = await run(s, 5);
				r.hosts[r[who]].fault = member;
				expect(start(r, r.O).ok).to.equal(true);
				await settleLong(r.p);
				expect(r.p.errors[r[who]].join()).to.contain('host fault in ' + member);
				for (const i of [0, 1] as const) {
					expect(closeOf(r, i)!.locked).to.equal(undefined);
					expect(stateOf(r, i)).to.equal(ChannelState.SHUTTING_DOWN);
				}
				const calls = r.hosts[r.O].calls.length;
				blocks(r, 5);
				await settleLong(r.p);
				expect(r.hosts[r.O].calls).to.have.length(calls);
				blocks(r, 1);
				await settleLong(r.p);
				closed(r);
			}
		});
	});
});
