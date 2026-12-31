/**
 * `finalChannelPeers` as far as it can be read. A slip in the list does not
 * keep a node from starting, since a node that is off watches no channel: what
 * is no node ID is left out, so that the wallet opens fewer channels and never
 * more, and a wallet that has no use for the list does not read it.
 */
import { validateHexPubkey } from '../lightning/validation';

export interface IFinalChannelPeers {
	/** The node IDs of the list, or undefined where nothing reads one. */
	peers?: string[];
	/** What is left out, for the person who wrote the list. */
	warning?: string;
}

const isNodeId = (entry: unknown): entry is string =>
	validateHexPubkey(entry as string, 'peer') === null;

export function readFinalChannelPeers(options: {
	finalTaprootWallet?: boolean;
	assetConversion?: boolean;
	/** Of any kind: it comes out of a file that a person writes. */
	finalChannelPeers?: unknown;
}): IFinalChannelPeers {
	const { finalChannelPeers: list } = options;
	if (list === undefined) return {};
	if (!options.finalTaprootWallet || !options.assetConversion)
		return {
			warning:
				'finalChannelPeers is not used. Only a final wallet made with assetConversion reads it.'
		};
	if (!Array.isArray(list))
		return {
			peers: [],
			warning: 'finalChannelPeers is not used. It takes a list of node IDs.'
		};
	const others = list.filter((entry): boolean => !isNodeId(entry));
	return {
		peers: list.filter(isNodeId),
		...(others.length && {
			warning: `finalChannelPeers is read without these, which are no node IDs: ${others
				.map(String)
				.join(', ')}`
		})
	};
}
