/**
 * Script histories read through a real ElectrumBackend, from a server that
 * answers the scripts in `refused` with an error inside an answered batch, as
 * a busy one does or one that finds a history too long (#2440).
 */
import { ElectrumBackend } from '../../../src/lightning/chain/electrum-backend';
import { ok } from '../../../src/utils';

export type HistoryRow = { txid: string; height: number };

export const TOO_LONG = { code: 1, message: 'history too large' };

export class RefusingServer {
	/** The error each refused script gets, by script hash. */
	readonly refused = new Map<string, unknown>();
	/** Whether a script is refused once only, as by a busy server. */
	passing = false;
	/** The scripts asked for, in order. */
	readonly asked: string[] = [];
	readonly backend: ElectrumBackend;

	constructor(rows: (scriptHash: string) => Promise<HistoryRow[]>) {
		this.backend = new ElectrumBackend({
			getAddressScriptHashesHistory: async ([
				script
			]: string[]): Promise<unknown> => {
				this.asked.push(script);
				const error = this.refused.get(script);
				if (this.passing) this.refused.delete(script);
				const answer = error
					? { error }
					: {
							result: (await rows(script)).map(({ txid, height }) => ({
								tx_hash: txid,
								height
							}))
					  };
				return ok({
					error: false,
					data: [{ id: 1, jsonrpc: '2.0', param: script, data: {}, ...answer }]
				});
			}
		} as never);
	}

	readonly history = (scriptHash: string): Promise<HistoryRow[]> =>
		this.backend.getScriptHashHistory(scriptHash);

	/** Refuse `scripts`, or every script asked for so far. */
	refuse(...scripts: string[]): void {
		for (const script of scripts.length ? scripts : this.asked)
			this.refused.set(script, TOO_LONG);
	}
}

/** Put such a server between a source of histories and whoever reads it. */
export function refusingHistories(source: {
	getScriptHashHistory(scriptHash: string): Promise<HistoryRow[]>;
}): RefusingServer {
	const server = new RefusingServer(source.getScriptHashHistory.bind(source));
	source.getScriptHashHistory = server.history;
	return server;
}
