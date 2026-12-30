/**
 * A cooperative close of an asset channel that the other side begins while this
 * side's import of an adopted splice is not on record yet. This side's
 * `shutdown` has a nonce that is made with the key of the channel's funding, and
 * each splice brings a new key: made before the import, an acceptor could never
 * sign with it, and the close stood still until a force close. Its host was
 * asked about the balances before the splice, too. So the peer's `shutdown`
 * waits for the import, with nothing on record.
 */
import { expect } from 'chai';
import type { IAssetSpliceAnchor } from '../../src/lightning/channel/asset-splice-lock';
import { CloseHostStub } from './helpers/asset-close-host';
import {
	SCRIPTS,
	closeOf,
	closed,
	start,
	type IRun
} from './helpers/asset-close-run';
import { withPaymentsSwitch } from './helpers/asset-payments-round';
import { scratch } from './helpers/channel-type-pairs';
import {
	adoptBoth,
	fundAssetEraSplice,
	importedOf,
	lockRun
} from './helpers/conversion-lock';
import { settleLong } from './helpers/conversion-two-exits';

describe('an asset close that begins before the import of a splice is over', function () {
	this.timeout(240000);
	const s = scratch('asset-close-import-');
	afterEach((): void => s.release());

	for (const [side, name] of [
		['A', 'the acceptor'],
		['O', 'the opener']
	] as const)
		for (const overtaken of [false, true])
			it(`${name} ${
				overtaken
					? 'has its import overtaken by a newer look at the splice'
					: 'still has its host at the import'
			}`, async (): Promise<void> => {
				await withPaymentsSwitch(async (): Promise<void> => {
					const hosts: IRun['hosts'] = [
						new CloseHostStub(0),
						new CloseHostStub(1)
					];
					for (const h of hosts)
						Object.assign(h, { assetSplicePaymentsVersion: 1 });
					const lock = await lockRun(s, 'plain', {
						payments: true,
						closeHosts: hosts,
						built: (m, k): void => m.setMonitorDestinationScript(SCRIPTS[k])
					});
					await adoptBoth(lock);
					const { p, chain } = lock;
					const O = p.opener;
					const r: IRun = { p, hosts, O, A: (1 - O) as 0 | 1 };
					const i = r[side];
					const j = (1 - i) as 0 | 1;
					const child = await fundAssetEraSplice(lock, 'child');

					let release = (): void => undefined;
					const held = new Promise<void>((done): void => {
						release = done;
					});
					const height = chain.tipHeight + 1;
					const observed: Promise<void>[] = [];
					const observe = (k: 0 | 1, slow = false): void => {
						observed.push(
							p.managers[k].observeAssetSpliceFunding(
								p.id,
								child.txid,
								height,
								async (h: number): Promise<IAssetSpliceAnchor> => {
									if (slow) await held;
									return chain.prove(child.txid, h);
								},
								(): boolean => true
							)
						);
					};
					const host = p.dualFunding[i] as unknown as {
						confirmSpliceFunding(ctx: unknown): Promise<void>;
					};
					const confirm = host.confirmSpliceFunding.bind(host);
					let imports = 0;
					host.confirmSpliceFunding = async (ctx): Promise<void> => {
						const first = ++imports === 1;
						const answer = confirm(ctx);
						// The newer one takes its place, so this answer is not recorded.
						if (overtaken && first) observe(i, true);
						await answer;
						if (!overtaken) await held;
					};
					chain.include(child.txid, height, height + child.depth - 1);
					for (const m of p.managers) {
						m.handleNewBlock(chain.tipHeight);
						m.observeFinalFunding(p.id, child.txid, height, false);
						m.handleFundingConfirmed(p.channelId, child.txid as never);
					}
					for (const k of [0, 1] as const) observe(k);
					await settleLong(p);
					expect(
						[i, j].map((k) => importedOf(r, k as 0 | 1).includes(child.txid))
					).to.deep.equal([false, true]);

					expect(start(r, j)).to.deep.include({ ok: true });
					await settleLong(p);
					expect(closeOf(r, i), 'nothing on record yet').to.equal(null);
					expect(hosts[i].asked).to.deep.equal([]);
					expect(closeOf(r, j)!.peerShutdown, 'nor answered').to.equal(
						undefined
					);

					release();
					await Promise.all(observed);
					await settleLong(p);
					// Signed by both with no block between.
					const tx = closed(r);
					expect(tx.ins[0].hash.reverse().toString('hex')).to.equal(child.txid);
					expect(hosts[i].asked).to.have.length(1);
					const { fundingSats, balances } = hosts[i].asked[0].bitcoin;
					expect([fundingSats, balances[0] + balances[1]]).to.deep.equal([
						BigInt(child.value),
						BigInt(child.value)
					]);
				});
			});
});
