/**
 * What whoever makes a final wallet on a network with real coins has to accept
 * first: its channels are lost with its folder. Asked once, when the wallet is
 * made, and stored nowhere.
 */
import {
	asksForConsent,
	type IFinalWalletNetwork
} from '../lightning/storage/final-wallet-network';

const sats = (amount = 0): string => `${amount.toLocaleString('en-US')} sats`;

/** An app that makes such a wallet for a person shows this text. */
export function deviceBoundText(network: IFinalWalletNetwork): string {
	return [
		"This wallet's channels live on this disk only.",
		'Your recovery words bring back on-chain bitcoin, never a channel or an asset.',
		'Two copies of this folder that run can lose what is in its channels: ' +
			'moved or restored, it asks for your word that no other one runs.',
		'If the disk is lost while channels are open, their balance is lost ' +
			'unless the other side closes, and even then no tool collects it yet.',
		'Keep it online: never off for more than a few hours, and never while ' +
			'a payment is open.',
		`Keep a confirmed coin of ${sats(network.assetFeeCaps?.claim)} for fees.`,
		`Such wallets are new: one final channel holds ${sats(
			network.channelCap
		)} at most.`,
		'An ordinary channel has no such limit and is lost with the disk too.'
	].join(' ');
}

/** Why no wallet is made on this network without the word `how`, or null. */
export function deviceBoundRefusal(
	network: IFinalWalletNetwork,
	accepted: boolean,
	how: string
): string | null {
	return accepted || !asksForConsent(network)
		? null
		: `A final wallet on ${network.name} is made only with ${how}, ` +
				`which accepts this. ${deviceBoundText(network)}`;
}
