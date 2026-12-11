/**
 * Whether this build opens and accepts asset channels (issue #2093).
 *
 * On since an asset channel can also be closed and defended on chain: it
 * is closed cooperatively, swept after a force close, and a revoked
 * commitment of it is punished, HTLC outputs included. With this off an
 * asset opening is refused in both directions, by the channel manager,
 * before a key is derived or a message sent; every other channel is as it
 * was. Tests turn it off to reach that refusal; nothing else may, and the
 * package does not export it. A node without a provider opens and accepts
 * no asset channel whatever this says.
 */
export const auxiliaryChannelOpens = { enabled: true };

/**
 * Whether this build forwards an HTLC with an asset leg (issue #2098).
 *
 * On since such a forward can also be defended on the chain: in every
 * direction, with either channel closed by either side, a preimage the
 * outgoing leg gives up claims the incoming one, an outgoing leg that timed
 * out fails the incoming one back, and each leg's end is told to the host
 * durably. A node asks its host about a forward with an asset leg only when
 * the host supplies prepareForward; one that does not refuses every such
 * forward before anything is offered, as before. Tests turn it off to reach
 * that refusal; nothing else may, and the package does not export it.
 */
export const auxiliaryForwards = { enabled: true };

/**
 * Whether this build collects the parts of an asset payment into one set
 * (issue #2098, step 8): HTLCs that carry units under one payment hash,
 * each at the value the host's valueIncomingHtlc gives, settled together
 * once they are worth the invoice. On since a committed set is also
 * defended on the chain: every part has its decision to settle, written
 * again until it lands, and a part whose fulfil is not made is claimed at
 * the claim buffer, never failed back. A node collects them only while
 * this is on, the host's configuration sets `receiveInParts`, and the
 * node's own features include basic_mpp; otherwise such a part is failed
 * back as before, and an asset invoice does not offer basic_mpp (step 10).
 * Nothing that follows the commit of a set reads it, so a set
 * already committed is driven to its end whatever this says. Tests turn
 * it off to reach that refusal; nothing else may, and the package does
 * not export it.
 */
export const auxiliaryPartsReceived = { enabled: true };

/**
 * Whether this build sends an asset payment in parts (issue #2098, step
 * 9): several HTLCs that carry units under one payment hash, each sent by
 * its own sendPaymentToRoute over an asset channel of one peer, recorded
 * before it is sent with its value, its first hop and its carrier, and
 * kept in one record of the payment. On since each part also ends on its
 * own: off the chain and on it, after a restart, and in the spending
 * limits of the daemon, which judge the payment whole. A node sends them
 * only while this is on and the host's configuration sets `sendInParts`;
 * otherwise a part is refused as before. Nothing that follows a send reads
 * it, so the parts of a payment already out are driven to their end
 * whatever this says. Tests turn it off to reach that refusal; nothing
 * else may, and the package does not export it.
 */
export const auxiliaryPartsSent = { enabled: true };

/**
 * Whether this build carries routed asset payments over asset channels of
 * the private splice profile (issue #2187). On since Step 6d, once an HTLC
 * of such a channel is defended on the chain and a drained stop can take a
 * node back. A node uses it only with a host that declares
 * `assetSplicePaymentsVersion` 1. Tests turn it off to reach the earlier
 * behavior; nothing else may, and the package does not export it.
 */
export const assetSplicePayments = { enabled: true };
