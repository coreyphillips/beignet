/**
 * OpenAPI 3.0 specification for the Beignet Lightning daemon.
 *
 * Maintained by hand; tests/cli/openapi-completeness.test.ts fails when a
 * route in ROUTES has no entry here, or an entry has no route. Served at
 * GET /openapi.json.
 */

import { ROUTE_SCOPES } from './auth';
import { ROUTES } from './routes';

// require, not import: importing a file outside src/ widens tsc's rootDir and
// moves the build output. The path is the same depth from src/cli and dist/cli.
const { version: PACKAGE_VERSION } = require('../../package.json') as {
	version: string;
};

/** One way of a payment of the node to itself. */
const PAYMENT_LEG = {
	type: 'object',
	properties: {
		channelId: { type: 'string' },
		msat: {
			type: 'string',
			description: 'The bitcoin that its HTLC carries, as a decimal string'
		},
		units: {
			type: 'array',
			description: 'The units that its HTLC carries, where it has any',
			items: {
				type: 'object',
				properties: {
					assetId: { type: 'string' },
					units: { type: 'string', description: 'A decimal string' }
				}
			}
		},
		lost: {
			type: 'boolean',
			description:
				'On the way in: the peer took it back on the chain after it was taken'
		}
	}
};

export function getOpenApiSpec(): Record<string, unknown> {
	const idempotentPaths = ROUTES.filter((route) => route.idempotent)
		.map((route) => `\`${route.path}\``)
		.join(', ');
	const spec: Record<string, unknown> = {
		openapi: '3.0.3',
		info: {
			title: 'Beignet Lightning API',
			version: PACKAGE_VERSION,
			description:
				'HTTP API for a self-custodial Bitcoin + Lightning node. Designed for AI agents.\n\n' +
				'**Idempotency:** These endpoints support the `X-Idempotency-Key` header: ' +
				idempotentPaths +
				'. ' +
				'When provided, the response is cached in memory for 24 hours (or until the daemon restarts), and repeated requests with the same key and body return the cached response. ' +
				'If the same key is reused with a different request body, a `409 IDEMPOTENCY_CONFLICT` error is returned. ' +
				'Any other POST that carries the header answers `400 INVALID_PARAMS` without running.\n\n' +
				'**TLS:** The daemon supports HTTPS when started with `--tls-cert` and `--tls-key` flags (or `BEIGNET_TLS_CERT`/`BEIGNET_TLS_KEY` env vars).\n\n' +
				'**Scoped API keys:** Besides the legacy single `apiToken` (implicit admin scope), the `apiKeys` config defines named keys with `readonly`, `invoice`, and/or `admin` scopes. Each operation lists the scopes it accepts in `x-accepted-scopes`; unclassified routes are admin-only. Requests fail with 401 (bad/absent key) or 403 (valid key, insufficient scope). `beignet init` mints an `apiToken` for every install it creates.\n\n' +
				'**Browser guards (no credential configured):** a request body must be `Content-Type: application/json` (else `415 UNSUPPORTED_MEDIA_TYPE`), an `Origin` other than the configured `cors` origin or a `Sec-Fetch-Site: cross-site` request is refused (`403 CROSS_SITE_REQUEST_REFUSED`), and the `Host` header must be the loopback name the daemon is bound on (else `421 HOST_NOT_ALLOWED`). They apply to every route but `OPTIONS` and do not run once `apiToken` or `apiKeys` is set.\n\n' +
				'**Spending Limits:** Configure `dailySpendLimitSats` (or `BEIGNET_DAILY_SPEND_LIMIT_SATS` env var) to enforce a daily budget. Query `GET /spend-limit` for current usage.\n\n' +
				'**Drain Mode:** `POST /stop` accepts `{ "drain": true }` to stop accepting new payments and wait for in-flight ones to settle before shutdown.'
		},
		servers: [{ url: 'http://127.0.0.1:2112', description: 'Local daemon' }],
		paths: {
			'/info': {
				get: {
					summary: 'Get node info',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Node info',
							content: jsonContent({ $ref: '#/components/schemas/NodeInfo' })
						}
					}
				}
			},
			'/balance': {
				get: {
					summary: 'Get balance (on-chain + lightning)',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Balance',
							content: jsonContent({ $ref: '#/components/schemas/BalanceInfo' })
						}
					}
				}
			},
			'/health': {
				get: {
					summary: 'Health check (auth-exempt)',
					tags: ['Node'],
					security: [],
					responses: {
						'200': {
							description: 'Health status',
							content: jsonContent({ $ref: '#/components/schemas/HealthInfo' })
						}
					}
				}
			},
			'/ready': {
				get: {
					summary:
						'Simple readiness check — true when the node has at least one channel that is NORMAL and will accept a new HTLC. A channel restored from a Recovery Capsule whose state has not been proven current is NORMAL but holds, so it does not count (auth-exempt)',
					tags: ['Node'],
					security: [],
					responses: {
						'200': {
							description: 'Ready status',
							content: jsonContent({
								type: 'object',
								properties: { ready: { type: 'boolean' } }
							})
						}
					}
				}
			},
			'/peers': {
				get: {
					summary: 'List connected peers',
					tags: ['Peers'],
					responses: {
						'200': {
							description: 'Peer list',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/PeerInfo' }
							})
						}
					}
				}
			},
			'/channels': {
				get: {
					summary: 'List all channels',
					tags: ['Channels'],
					responses: {
						'200': {
							description: 'Channel list',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/ChannelInfo' }
							})
						}
					}
				}
			},
			'/channels/ready': {
				get: {
					summary:
						'List channels that are NORMAL and will accept a new HTLC (a capsule-restored channel holding for recency is excluded)',
					tags: ['Channels'],
					responses: {
						'200': {
							description: 'Ready channels',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/ChannelInfo' }
							})
						}
					}
				}
			},
			'/payments': {
				get: {
					summary: 'List payments with optional filtering',
					description:
						'Newest first, at most 1000 per call: page with offset. Read through to the node database: a completed or failed payment stays listed with its status after the engine prunes its in-memory record (24 hours after completion, oldest first past 10,000). A database read that fails answers 500, never a shorter list.',
					tags: ['Payments'],
					parameters: [
						{
							name: 'status',
							in: 'query',
							schema: {
								type: 'string',
								enum: ['PENDING', 'COMPLETED', 'FAILED']
							}
						},
						{
							name: 'direction',
							in: 'query',
							schema: {
								type: 'string',
								enum: ['OUTGOING', 'INCOMING', 'ITSELF']
							}
						},
						{ name: 'since', in: 'query', schema: { type: 'integer' } },
						{
							name: 'limit',
							in: 'query',
							schema: { type: 'integer', minimum: 0, maximum: 1000 },
							description: 'Page size; 0 or absent is 1000'
						},
						{ name: 'offset', in: 'query', schema: { type: 'integer' } },
						{
							name: 'metadataKey',
							in: 'query',
							schema: { type: 'string' },
							description:
								'Filter by metadata key existence (or key=value when paired with metadataValue)'
						},
						{
							name: 'metadataValue',
							in: 'query',
							schema: { type: 'string' },
							description:
								'Filter by metadata key=value match (requires metadataKey)'
						}
					],
					responses: {
						'200': {
							description: 'Payment list',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/PaymentInfo' }
							})
						}
					}
				}
			},
			'/forwards': {
				get: {
					summary: 'List settled forwards (fees earned), newest first',
					tags: ['Payments'],
					parameters: [
						{
							name: 'since',
							in: 'query',
							schema: { type: 'integer' },
							description: 'Only events settled at/after this ms timestamp'
						},
						{
							name: 'until',
							in: 'query',
							schema: { type: 'integer' },
							description: 'Only events settled at/before this ms timestamp'
						},
						{ name: 'limit', in: 'query', schema: { type: 'integer' } },
						{ name: 'offset', in: 'query', schema: { type: 'integer' } },
						{
							name: 'channelId',
							in: 'query',
							schema: { type: 'string' },
							description: 'Match the inbound OR outbound leg'
						}
					],
					responses: {
						'200': {
							description: 'Forwarding events (msat values as strings)',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/ForwardingEvent' }
							})
						}
					}
				}
			},
			'/forwards/summary': {
				get: {
					summary: 'Forwarding totals: count, volume out, fees earned',
					tags: ['Payments'],
					parameters: [
						{
							name: 'since',
							in: 'query',
							schema: { type: 'integer' },
							description: 'Only events settled at/after this ms timestamp'
						}
					],
					responses: {
						'200': {
							description: 'Forwarding summary (msat values as strings)',
							content: jsonContent({
								$ref: '#/components/schemas/ForwardingSummary'
							})
						}
					}
				}
			},
			'/watchtowers': {
				get: {
					summary:
						'List configured watchtowers with per-tower session + backlog health',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Watchtower health',
							content: jsonContent({
								type: 'object',
								properties: {
									towers: {
										type: 'array',
										items: { $ref: '#/components/schemas/WatchtowerInfo' }
									}
								}
							})
						}
					}
				}
			},
			'/extensions': {
				get: {
					summary:
						'Host extensions running in this daemon (docs/EXTENSIONS.md): the state of each and the routes it serves under /x/<id>. Those routes appear in this document only as served by a daemon that runs the extension',
					tags: ['Node'],
					responses: {
						'200': {
							description:
								'The extension contract this engine provides, and one entry per extension named at start',
							content: jsonContent({
								type: 'object',
								required: ['api', 'extensions'],
								properties: {
									api: {
										type: 'string',
										description:
											"The contract version, 'beignet-extension-api/1'"
									},
									extensions: {
										type: 'array',
										items: { $ref: '#/components/schemas/ExtensionInfo' }
									}
								}
							})
						}
					}
				}
			},
			'/watchtower/add': {
				post: {
					summary: 'Add a watchtower (pubkey@host:port, LND altruist tower)',
					tags: ['Node'],
					requestBody: bodyContent({ uri: 'string' }),
					responses: {
						'200': {
							description: 'Tower added',
							content: jsonContent({
								type: 'object',
								required: ['added'],
								properties: {
									added: { type: 'string', description: 'The uri as given' }
								}
							})
						}
					}
				}
			},
			'/watchtower/remove': {
				delete: {
					summary: 'Remove a watchtower and drop its sessions + backlog',
					tags: ['Node'],
					requestBody: bodyContent({ uri: 'string' }),
					responses: {
						'200': {
							description: 'Tower removed',
							content: jsonContent({
								type: 'object',
								required: ['removed'],
								properties: {
									removed: { type: 'string', description: 'The uri as given' }
								}
							})
						}
					}
				}
			},
			'/invoices': {
				get: {
					summary: 'List created invoices',
					description:
						'status is PAID on a completed receive for the hash, from the in-memory record or the database row once the engine has pruned it, so a paid invoice never reads EXPIRED or PENDING later. A database read that fails answers 500.',
					tags: ['Invoices'],
					responses: {
						'200': {
							description: 'Invoice list',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/InvoiceInfo' }
							})
						}
					}
				}
			},
			'/invoice/create': {
				post: {
					summary: 'Create a BOLT 11 invoice',
					tags: ['Invoices'],
					requestBody: bodyContent({
						amountSats: 'number?',
						description: 'string?',
						expirySecs: 'number?',
						descriptionHash: 'string?',
						minFinalCltvExpiry: 'number?'
					}),
					responses: {
						'200': {
							description: 'Created invoice',
							content: jsonContent({ $ref: '#/components/schemas/InvoiceInfo' })
						}
					}
				}
			},
			'/jit/invoice': {
				post: {
					summary:
						'Create a JIT receive invoice: registers a receive intent with the LSP and returns an invoice payable through a channel that does not exist yet. The LSP intercepts the HTLC, funds the channel and forwards. The quoted opening fee (flatFeeSat + feePpm) is collected per feeMode: skim (default) deducts it from the delivery, hop puts it in the invoice routing hint so the sender pays it on top and the full amount is delivered. Requires the LSP peer to be connected and running the JIT receive engine. With no usable channel to that LSP the invoice is a promise that it may open one, so it is refused with NEW_CHANNELS_REFUSED (503) while this node would refuse a brand-new channel: a bare-seed boot that has not learned a chain tip yet, or an unresolved Recovery Capsule restore. Both lift on their own, and an invoice that routes over an existing usable channel is never refused for it. With no lspPubkey the receive is steered through the ranked primaries (GET /primaries): each is tried in selectionOrder, dialed by its stored address when not connected, and passed over when unreachable, timed out, declining, above the fee ceilings or fenced, under one 18 s budget for the whole walk. The answer then carries the lspPubkey that took it and the skipped primaries with their reasons; 503 NO_PRIMARY_AVAILABLE names every reason when none took it, 400 INVALID_PARAMS when no primary is configured. Naming lspPubkey never falls back',
					tags: ['Invoices'],
					requestBody: bodyContent({
						lspPubkey: 'string?',
						amountSats: 'number?',
						description: 'string?',
						expirySecs: 'number?',
						targetRemainingInboundSat: 'number?',
						maxFlatFeeSat: 'number?',
						maxFeePpm: 'number?',
						feeMode: 'string?'
					}),
					responses: {
						'200': {
							description:
								'Created invoice plus the agreed opening fee and how it is collected',
							content: jsonContent({
								allOf: [
									{ $ref: '#/components/schemas/InvoiceInfo' },
									{
										type: 'object',
										properties: {
											lspPubkey: {
												type: 'string',
												description:
													'The LSP the intent was registered with: the one named, or the primary that took it'
											},
											flatFeeSat: { type: 'number' },
											feePpm: { type: 'number' },
											feeMode: { type: 'string', enum: ['skim', 'hop'] },
											skipped: {
												type: 'array',
												description:
													'Steered receives only: the primaries passed over before this one',
												items: { $ref: '#/components/schemas/ReceiveSteerSkip' }
											}
										}
									}
								]
							})
						}
					}
				}
			},
			'/direct-funding/configure': {
				post: {
					summary:
						'Set the direct-funding policy: the liquidity peer every direct-funded channel is negotiated with, where it is reachable, whether such an open may go zero-conf, whether a paired payer may splice the existing channel instead of opening a second one (allowSplice), whether an unpaired payer with a confirmed coin may do the same with a splice that locks at unpairedSpliceDepth confirmations (allowUnpairedSplice, unpairedSpliceDepth 1..2016), and the minimum offer served. A partial MERGE, never a replace: a field the body does not name keeps its value. The three switches must be booleans. minAmountSat clamps up to the 5000 sat protocol floor and the response reports the clamped value. targetInboundSat is recorded and reported but not yet consumed. Admin scope',
					tags: ['DirectFunding'],
					requestBody: bodyContent({
						lspPubkey: 'string?',
						lspHost: 'string?',
						lspPort: 'number?',
						targetInboundSat: 'number?',
						trusted: 'boolean?',
						allowSplice: 'boolean?',
						allowUnpairedSplice: 'boolean?',
						unpairedSpliceDepth: 'number?',
						minAmountSat: 'number?'
					}),
					responses: {
						'200': {
							description: 'The full effective policy after the merge',
							content: jsonContent({
								$ref: '#/components/schemas/DirectFundingConfig'
							})
						}
					}
				}
			},
			'/direct-funding/config': {
				get: {
					summary:
						'Read the effective direct-funding policy. lspPubkey is null when no liquidity peer has been set, in which case a request that bound no peer of its own is not served (one minted with lspPubkey, or steered to a primary, names its own peer, issue #1922). Readonly scope',
					tags: ['DirectFunding'],
					responses: {
						'200': {
							description: 'The effective policy',
							content: jsonContent({
								$ref: '#/components/schemas/DirectFundingConfig'
							})
						}
					}
				}
			},
			'/primaries': {
				get: {
					summary:
						"Read the ranked receive primaries: each one's rank, address, the fill threshold that applies to it, our local balance summed over our usable channels with it, and whether a receive with no peer named would go to it. The target is the first primary in rank order below the threshold; when every one is at or above it, the one with the lowest balance, ties to the higher rank. selectionOrder is the order a receive tries them: POST /jit/invoice, GET /jit/quote, GET /receive/quote and POST /receive/invoice walk it when the caller names no peer. Readonly scope",
					tags: ['Primaries'],
					responses: {
						'200': {
							description: 'The list, the threshold and the receive target',
							content: jsonContent({ $ref: '#/components/schemas/Primaries' })
						}
					}
				}
			},
			'/primaries/add': {
				post: {
					summary:
						'Add a receive primary at rank (1-based, default last). Reach it by host and port, or by uri (pubkey@address, for ws://, wss:// and iroh: peers), whose pubkey must match. A malformed pubkey, a pubkey already in the list, a bad port, a host without a port, a rank out of range, or a 33rd entry is refused with 400 INVALID_PARAMS. Persisted. Admin scope',
					tags: ['Primaries'],
					requestBody: bodyContent({
						pubkey: 'string',
						host: 'string?',
						port: 'integer?',
						uri: 'string?',
						rank: 'integer?'
					}),
					responses: {
						'200': {
							description: 'The whole list after the change',
							content: jsonContent({ $ref: '#/components/schemas/Primaries' })
						}
					}
				}
			},
			'/primaries/remove': {
				post: {
					summary:
						'Drop a receive primary. A pubkey not in the list is refused with 400 INVALID_PARAMS. Channels with it are left as they are. Persisted. Admin scope',
					tags: ['Primaries'],
					requestBody: bodyContent({ pubkey: 'string' }),
					responses: {
						'200': {
							description: 'The whole list after the change',
							content: jsonContent({ $ref: '#/components/schemas/Primaries' })
						}
					}
				}
			},
			'/primaries/reorder': {
				post: {
					summary:
						'Re-rank the receive primaries. order names every primary exactly once, highest rank first; anything else is refused with 400 INVALID_PARAMS, so a reorder can neither add nor drop one. Persisted. Admin scope',
					tags: ['Primaries'],
					requestBody: {
						content: {
							'application/json': {
								schema: {
									type: 'object',
									properties: {
										order: { type: 'array', items: { type: 'string' } }
									},
									required: ['order']
								}
							}
						}
					},
					responses: {
						'200': {
							description: 'The whole list after the change',
							content: jsonContent({ $ref: '#/components/schemas/Primaries' })
						}
					}
				}
			},
			'/primaries/threshold': {
				post: {
					summary:
						'Set the fill threshold: sats of local balance a primary is filled to before receives move to the next one. A non-negative integer, or null for no cap (the first-ranked primary always takes the receive); a negative or fractional value is refused with 400 INVALID_PARAMS. Persisted. Admin scope',
					tags: ['Primaries'],
					requestBody: {
						content: {
							'application/json': {
								schema: {
									type: 'object',
									properties: {
										fillThresholdSat: { type: 'integer', nullable: true }
									},
									required: ['fillThresholdSat']
								}
							}
						}
					},
					responses: {
						'200': {
							description: 'The whole list after the change',
							content: jsonContent({ $ref: '#/components/schemas/Primaries' })
						}
					}
				}
			},
			'/direct-funding/received': {
				get: {
					summary:
						"List the payments received against this node's direct-funding requests, newest first. receiptHash is the paymentHash /direct-funding/request returned. A direct-funding payment settles no invoice and pays no address, so this is how a client tells its request was paid. Kept for 30 days from the payment (or its lock or revert), at most 512, outliving the request itself. REVERTED means the splice the payment went into was undone because the payer spent the coin elsewhere. Readonly scope",
					tags: ['DirectFunding'],
					responses: {
						'200': {
							description: 'Payments received',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/DirectFundingReceived' }
							})
						}
					}
				}
			},
			'/direct-funding/request': {
				post: {
					summary:
						'Mint a direct-funding payment request. Returns the receipt hash (its preimage stays here and is revealed to the payer after broadcast, as a delivery receipt) and `request`, the base64url envelope a payer pays; put it in a BIP 21 URI under the bgnq parameter. host and port are the address a payer can reach this node on and are used exactly as given: the daemon has no way to know which of a browser hostname and a public host is right. With neither, no direct-peer descriptor is emitted and the payer reaches this node through the liquidity peer. lspPubkey binds the request to that peer (issue #1922), which must be a configured primary or the policy liquidity peer, else 400 INVALID_PARAMS, since this route runs at invoice scope and that peer holds every payment the channel receives: the relay descriptors name it, at the address the primaries list stores for it, else the policy address for it, else the one this node dialed it at, and the receiver negotiates the funding with it when the offer arrives, whatever the direct-funding policy says by then. Omitted, the ranked primaries choose when any are configured (GET /primaries): the first in selectionOrder with a known address is bound, the others are listed in skipped, and 503 NO_PRIMARY_AVAILABLE answers when none has one; nothing is dialed, since the payer reaches this node through that primary relay later. With no primaries the policy liquidity peer serves, as before. An Iroh primary is identified by key unless publicIrohUri matches its stored public link exactly. The answer names the peer in lspPubkey. expirySecs sets how long the request stays payable, in whole seconds up to 604800 (seven days), else 400 INVALID_PARAMS; omitted, a request lives for an hour. Invoice scope',
					tags: ['DirectFunding'],
					requestBody: bodyContent({
						host: 'string?',
						port: 'number?',
						amountSats: 'number?',
						publicIrohUri: 'string?',
						lspPubkey: 'string?',
						expirySecs: 'number?'
					}),
					responses: {
						'200': {
							description:
								'The minted request, the peer it is bound to, and the primaries passed over when it was steered',
							content: jsonContent({
								type: 'object',
								properties: {
									paymentHash: { type: 'string' },
									expiresAt: { type: 'number' },
									request: { type: 'string' },
									lspPubkey: { type: 'string', nullable: true },
									skipped: {
										type: 'array',
										items: { $ref: '#/components/schemas/ReceiveSteerSkip' }
									}
								}
							})
						}
					}
				}
			},
			'/direct-funding/prepare': {
				post: {
					summary:
						'Read a direct-funding request and start connecting to the node a send of it would talk to first (the receiver, or its introduction node or relay), without waiting for the dial. Spends nothing: no coin is selected or reserved and no payment record is written. A later /direct-funding/send joins a dial still in progress. Call it as soon as a request is recognised, so a slow dial (Tor) is not waiting in front of the exchange. connection is connected, connecting, awaiting_receiver (this node is the introduction node for the receiver, so there is nothing to dial) or none. Refuses an envelope that does not decode or verify with the same codes send uses. Admin scope',
					tags: ['DirectFunding'],
					requestBody: bodyContent({ request: 'string' }),
					responses: {
						'200': {
							description:
								'What the request says, and the connection a send would use',
							content: jsonContent({
								$ref: '#/components/schemas/DirectFundingPrepareResult'
							})
						}
					}
				}
			},
			'/direct-funding/send': {
				post: {
					summary:
						'Pay a direct-funding request by funding the receiver channel from one of our coins. THIS CALL REJECTS ONLY BEFORE OUR WITNESS LEAVES THE DEVICE: after that it resolves, with whatever is known and a `caveat` saying what was lost. That is a protocol MUST, and it is load bearing, because a client that falls back to a plain on-chain send on any error cannot tell a late rejection from an early one and would pay twice. Anyone adding an error path here must keep it on the pre-witness side. The call sets no deadline of its own and may block for the whole offer to receipt exchange. Idempotent on the request id: a second send against a request that already has an attempt returns that attempt rather than starting a new one, so a retry can never commit a second coin. feeHeadroomSats is a documented alias for maxTotalFeeSat, the ceiling on our own cost above the amount. Set recoverReceipt to ask the receiver to replay a receipt that never arrived: it acts only on a post-witness payment that has no receipt yet, re-sends the recorded offer without a second coin, signature or freeze, and like every post-witness call it never rejects. Admin scope',
					tags: ['DirectFunding'],
					requestBody: bodyContent({
						request: 'string',
						amountSats: 'number?',
						maxTotalFeeSat: 'number?',
						feeHeadroomSats: 'number?',
						recoverReceipt: 'boolean?'
					}),
					responses: {
						'200': {
							description: 'The payment as it stands',
							content: jsonContent({
								$ref: '#/components/schemas/DirectFundingSendResult'
							})
						},
						'403': {
							description:
								'SPENDING_LIMIT_EXCEEDED: the amount plus the fee ceiling is over dailySpendLimitSats. Nothing was spent'
						},
						'409': {
							description:
								'SERVICE_DRAINING: the node is draining and takes no new payment. Nothing was spent'
						}
					}
				}
			},
			'/invoice/create-hold': {
				post: {
					summary:
						'Create a hold invoice for a caller-supplied payment hash (preimage stays with the caller; the incoming HTLC parks until settle/cancel). minFinalCltvExpiry sets the final-CLTV delta in the BOLT 11 c tag, between 1 and 2016 blocks; a swap provider must set it so the held HTLC outlives the on-chain leg it is paired with, which means the refund timeout plus the 18-block hold cancellation margin and the refund resolution time, since on the node default a later on-chain refund lets the payer take both legs',
					tags: ['Invoices'],
					requestBody: bodyContent({
						paymentHash: 'string',
						amountMsat: 'string?',
						amountSats: 'number?',
						description: 'string?',
						expiry: 'number?',
						minFinalCltvExpiry: 'number?'
					}),
					responses: {
						'200': {
							description: 'Created hold invoice',
							content: jsonContent({ $ref: '#/components/schemas/InvoiceInfo' })
						}
					}
				}
			},
			'/invoice/settle-hold': {
				post: {
					summary:
						'Settle a hold invoice with its preimage: validates sha256(preimage) and fulfills every parked HTLC (all MPP parts)',
					tags: ['Invoices'],
					requestBody: bodyContent({ preimage: 'string' }),
					responses: {
						'200': {
							description: 'Settled',
							content: jsonContent({
								type: 'object',
								properties: { paymentHash: { type: 'string' } }
							})
						}
					}
				}
			},
			'/invoice/cancel-hold': {
				post: {
					summary:
						'Cancel a hold invoice: fails parked HTLCs back with incorrect_or_unknown_payment_details and rejects future ones',
					tags: ['Invoices'],
					requestBody: bodyContent({ paymentHash: 'string' }),
					responses: {
						'200': {
							description: 'Cancelled',
							content: jsonContent({
								type: 'object',
								properties: {
									paymentHash: { type: 'string' },
									htlcsFailed: { type: 'integer' }
								}
							})
						}
					}
				}
			},
			'/invoices/held': {
				get: {
					summary: 'List hold invoices with lifecycle state and parked totals',
					tags: ['Invoices'],
					responses: {
						'200': {
							description: 'Hold invoices',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/HoldInvoiceInfo' }
							})
						}
					}
				}
			},
			'/invoice': {
				get: {
					summary: 'Get a specific invoice by payment hash',
					description:
						'status is judged as GET /invoices judges it: PAID from the in-memory record or the database row, so it never reverts to EXPIRED or PENDING after the engine prunes the record.',
					tags: ['Invoices'],
					parameters: [
						{
							name: 'paymentHash',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description: 'Invoice info',
							content: jsonContent({ $ref: '#/components/schemas/InvoiceInfo' })
						}
					}
				}
			},
			'/invoice/decode': {
				post: {
					summary: 'Decode a BOLT 11 invoice',
					tags: ['Invoices'],
					requestBody: bodyContent({ bolt11: 'string' }),
					responses: {
						'200': {
							description: 'Decoded invoice',
							content: jsonContent({
								type: 'object',
								required: ['network', 'timestamp', 'paymentHash'],
								properties: {
									network: {
										type: 'string',
										enum: ['bc', 'tb', 'bcrt', 'tbs']
									},
									timestamp: { type: 'integer' },
									paymentHash: { type: 'string' },
									amountSats: { type: 'integer' },
									paymentSecret: { type: 'string' },
									description: { type: 'string' },
									payeeNodeKey: { type: 'string' },
									expiry: { type: 'integer' },
									minFinalCltvExpiry: { type: 'integer' },
									routingHints: {
										type: 'array',
										items: {
											type: 'array',
											items: {
												type: 'object',
												properties: {
													pubkey: { type: 'string' },
													shortChannelId: {
														type: 'string',
														description: 'Hex'
													},
													feeBaseMsat: { type: 'integer' },
													feeProportionalMillionths: { type: 'integer' },
													cltvExpiryDelta: { type: 'integer' }
												}
											}
										}
									},
									warnings: { type: 'array', items: { type: 'string' } }
								}
							})
						}
					}
				}
			},
			'/invoice/validate': {
				post: {
					summary:
						'Pre-flight payment validation — checks decode, expiry, limits, capacity, route',
					description:
						'Judges MAX_PAYMENT and DAILY_LIMIT as POST /invoice/pay will: on the amount plus the routing-fee cap, maxFeeSats when given and 1% of the amount with a 50 sat floor otherwise. Previews BOLT 11 payments only.',
					tags: ['Payments'],
					requestBody: bodyContent({
						bolt11: 'string',
						amountSats: 'number?',
						maxFeeSats: 'number?'
					}),
					responses: {
						'200': {
							description: 'Validation result',
							content: jsonContent({
								type: 'object',
								properties: {
									status: { type: 'string', enum: ['OK', 'WARN', 'FAIL'] },
									summary: { type: 'string' },
									checks: {
										type: 'array',
										items: {
											type: 'object',
											properties: {
												name: { type: 'string' },
												status: {
													type: 'string',
													enum: ['OK', 'WARN', 'FAIL']
												},
												message: { type: 'string' }
											}
										}
									},
									invoice: { $ref: '#/components/schemas/DecodedInvoice' }
								}
							})
						}
					}
				}
			},
			'/invoice/pay-all/quote': {
				post: {
					summary:
						'Quote a single-part pay-all to an amountless BOLT 11 invoice',
					description:
						'Read-only; holds no review or funds. All msat figures are decimal strings. The debit sums usable local balance ceilings; routeFound is false when it cannot fit one part or the exact fee gap cannot be placed. Blinded invoices and MPP are unsupported.',
					tags: ['Payments'],
					requestBody: bodyContent({ bolt11: 'string', maxFeeMsat: 'string' }),
					responses: {
						'200': {
							description: 'Frozen budget to review',
							content: jsonContent({ $ref: '#/components/schemas/PayAllQuote' })
						}
					}
				}
			},
			'/invoice/pay-all': {
				post: {
					summary: 'Pay an amountless invoice using a frozen debit and fee cap',
					description:
						'Single-part only. Reserves the approved debit once. Retries retain the exact budget; later receipts are not swept. An unresolved timeout remains pending, including after restart. Restarts reconcile the existing attempt without automatic retries. Retry the same invoice only after a definitive failure, with its original budget. Exact figures are in payment.payAll; amountSats retains its historical total-debit meaning.',
					tags: ['Payments'],
					requestBody: bodyContent({
						bolt11: 'string',
						debitMsat: 'string',
						maxFeeMsat: 'string',
						timeoutMs: 'number?'
					}),
					responses: {
						'200': {
							description: 'Settled payment',
							content: jsonContent({ $ref: '#/components/schemas/PaymentInfo' })
						},
						'409': {
							description:
								'PAY_ALL_REVIEW_EXPIRED, PAY_ALL_REMAINDER, PAY_ALL_BUDGET_MISMATCH or DUPLICATE_PAYMENT. Nothing new was sent. A remainder refusal names remainderMsat in its message.'
						}
					}
				}
			},
			'/invoice/pay': {
				post: {
					summary: 'Pay an invoice (blocks until settled or timeout)',
					description:
						'When neither maxFeeSats nor maxFeeMsat is given the routing fee is capped at 1% of the amount, never below 50 sats. maxPaymentSats and the daily spend limit count the amount plus that cap at admission (403 SPENDING_LIMIT_EXCEEDED; the message says whether to lower maxFeeSats or the amount) and the amount plus the fee actually paid once the payment settles.',
					tags: ['Payments'],
					requestBody: bodyContent({
						bolt11: 'string',
						timeoutMs: 'number?',
						maxFeeSats: 'number?',
						maxFeeMsat: 'string?',
						amountSats: 'number?',
						metadata: 'Record<string,string>?',
						cltvLimit: 'number?'
					}),
					responses: {
						'200': {
							description: 'Payment result',
							content: jsonContent({ $ref: '#/components/schemas/PaymentInfo' })
						},
						'409': {
							description:
								'FEE_EXCEEDS_MAX, every route costs more than maxFeeSats / maxFeeMsat; nothing was sent'
						}
					}
				}
			},
			'/invoice/pay-async': {
				post: {
					summary: 'Pay an invoice (returns immediately)',
					description:
						'When neither maxFeeSats nor maxFeeMsat is given the routing fee is capped at 1% of the amount, never below 50 sats. maxPaymentSats and the daily spend limit count the amount plus that cap at admission (403 SPENDING_LIMIT_EXCEEDED; the message says whether to lower maxFeeSats or the amount) and the amount plus the fee actually paid once the payment settles.',
					tags: ['Payments'],
					requestBody: bodyContent({
						bolt11: 'string',
						maxFeeSats: 'number?',
						amountSats: 'number?',
						metadata: 'Record<string,string>?',
						cltvLimit: 'number?'
					}),
					responses: {
						'200': {
							description:
								'Pending payment, or FAILED when the engine refused it without dispatching an HTLC (an expired invoice, a locally refused HTLC)',
							content: jsonContent({
								type: 'object',
								properties: {
									paymentHash: { type: 'string' },
									status: { type: 'string', enum: ['PENDING', 'FAILED'] }
								}
							})
						},
						'409': {
							description:
								'FEE_EXCEEDS_MAX, every route costs more than maxFeeSats / maxFeeMsat; nothing was sent'
						}
					}
				}
			},
			'/invoice/pay-safe': {
				post: {
					summary:
						'Pay an invoice (never throws — always returns PaymentInfo with COMPLETED or FAILED status)',
					description:
						"When neither maxFeeSats nor maxFeeMsat is given the routing fee is capped at 1% of the amount, never below 50 sats. maxPaymentSats and the daily spend limit count the amount plus that cap at admission (403 SPENDING_LIMIT_EXCEEDED; the message says whether to lower maxFeeSats or the amount) and the amount plus the fee actually paid once the payment settles. A limit refusal is reported in the result's failureDescription.",
					tags: ['Payments'],
					requestBody: bodyContent({
						bolt11: 'string',
						timeoutMs: 'number?',
						maxFeeSats: 'number?',
						maxFeeMsat: 'string?',
						amountSats: 'number?',
						metadata: 'Record<string,string>?',
						cltvLimit: 'number?'
					}),
					responses: {
						'200': {
							description: 'Payment result (always resolves)',
							content: jsonContent({ $ref: '#/components/schemas/PaymentInfo' })
						}
					}
				}
			},
			'/channel/open': {
				post: {
					summary: 'Open a channel',
					tags: ['Channels'],
					requestBody: bodyContent({
						pubkey: 'string',
						amountSats: 'number',
						pushSats: 'number?',
						satsPerVbyte: 'number?',
						max: 'boolean?',
						announce: 'boolean?'
					}),
					responses: {
						'200': {
							description: 'Channel info',
							content: jsonContent({ $ref: '#/components/schemas/ChannelInfo' })
						},
						'400': {
							description:
								'INVALID_PARAMS: the request cannot be served as written (fractional amount, push toward a dual-fund peer, out-of-range feerate)'
						},
						'409': {
							description:
								'FUNDING_PROVIDER_REQUIRED or INSUFFICIENT_BALANCE: the node cannot fund this open as things stand'
						},
						'503': {
							description:
								'FEE_ESTIMATE_NOT_READY: the estimator has not sampled yet, retry shortly'
						}
					}
				}
			},
			'/channel/open-and-wait': {
				post: {
					summary: 'Open a channel and wait for it to be ready',
					tags: ['Channels'],
					requestBody: bodyContent({
						pubkey: 'string',
						amountSats: 'number',
						pushSats: 'number?',
						timeoutMs: 'number?',
						announce: 'boolean?'
					}),
					responses: {
						'200': {
							description: 'Channel info (ready)',
							content: jsonContent({ $ref: '#/components/schemas/ChannelInfo' })
						}
					}
				}
			},
			'/channel/close-quote': {
				post: {
					summary:
						'Estimate our cooperative-close payout at the current chain feerate. Read-only; no review or balance is held. The peer chooses its script and negotiates the final fee, so the amount is an estimate.',
					tags: ['Channels'],
					requestBody: bodyContent({
						channelId: 'string',
						address: 'string?',
						acceptStaleStateRisk: 'boolean?'
					}),
					responses: {
						'200': {
							description: 'Expected payout',
							content: jsonContent({
								type: 'object',
								properties: {
									amountSats: { type: 'integer' },
									feeSats: {
										type: 'integer',
										description: 'Fee charged to our balance'
									},
									networkFeeSats: { type: 'integer' },
									feeratePerkw: { type: 'integer' },
									feePayer: { type: 'string', enum: ['local', 'remote'] },
									feeEstimated: { type: 'boolean', enum: [true] }
								}
							})
						},
						'409': {
							description:
								'CLOSE_UNAVAILABLE: channel not ready, pending HTLCs or updates, recency hold, or no spendable payout after fees'
						}
					}
				}
			},
			'/channel/close': {
				post: {
					summary:
						"Cooperatively close a channel. Optional address sends our payout directly to that address on the configured network and records a durable on-chain send with its actual output and our fee. External closes refuse pending HTLCs, updates and splices. Without address, the payout goes to a wallet-scanned address on the wallet's internal change chain, never to a receive address that POST /address/new or a receive request handed out, so a close can never read as a payer paying a request (issue #1064): the next unused change address when the wallet can produce one (consecutive closes may get the same address until it sees use), else the startup sweep address (also a change address), else the funding-key address, so the closed balance is tracked and spendable without a rescue sweep. A channel held for unproven recency after a capsule restore, a peer reestablish claim or a missing local per-commitment secret needs acceptStaleStateRisk: true, because a mutual close pays out the balances that row carries and a stale allocation is peer-favourable by construction: any payment received after the capsule was written is missing from it. Letting the peer close unilaterally is the safe outcome; the flag is the labelled way to accept the risk anyway",
					tags: ['Channels'],
					requestBody: bodyContent({
						channelId: 'string',
						address: 'string?',
						// Conditionally required, and only for a capsule-restored
						// channel, so the schema cannot say "required" without
						// misdescribing every other close.
						acceptStaleStateRisk: 'boolean?'
					}),
					responses: {
						'200': {
							description: 'Close result',
							content: jsonContent(flagResult('closed'))
						},
						'503': {
							description:
								'CLOSE_BUSY: an asset conversion of the channel is being signed (three minutes at most), or the peer still holds one that did not go through (until its own cancel of it is 6 blocks deep). Nothing was sent. Retry the same request.'
						}
					}
				}
			},
			'/channel/forceclose': {
				post: {
					summary:
						'Force close a channel (returns commitment txid). A channel held for unproven recency after a capsule restore, a peer reestablish claim or a missing local per-commitment secret needs acceptStaleStateRisk: true, because its recency cannot be proven: the node refuses to broadcast such a commitment on its own initiative, and if the peer holds a newer state the broadcast is revoked and the whole channel balance goes to the justice path. Waiting for the peer to close is the safe outcome; the flag is the labelled way to accept the risk anyway. Every channel needs the flag while /recovery/status reports the gate fenced or quarantined (issue #1013): a fenced device was taken over by another restored from the same seed, whose channel updates revoked the commitments this one stores, and a quarantined one cannot yet show that no takeover happened. Once any channel reports restoreRevokedRisk on /recovery/status (its peer has shown in channel_reestablish that it already holds the revocation for the stored commitment), the force close is refused with FORCE_CLOSE_REVOKED (409) whatever the flag says: there is no risk left to accept; wait for the peer to force close',
					tags: ['Channels'],
					requestBody: bodyContent({
						channelId: 'string',
						// Conditionally required, and only for a capsule-restored
						// channel, so the schema cannot say "required" without
						// misdescribing every other force close.
						acceptStaleStateRisk: 'boolean?'
					}),
					responses: {
						'200': {
							description: 'Force close result with commitment txid',
							content: jsonContent({
								type: 'object',
								required: ['forceClosed'],
								properties: {
									forceClosed: { type: 'boolean', enum: [true] },
									commitmentTxid: { type: 'string' }
								}
							})
						}
					}
				}
			},
			'/channel/rebroadcast-close': {
				post: {
					summary:
						'Rebroadcast the recorded close transaction of a force-closed channel (or an unconfirmed mutual close). Idempotent; always rebuilds from the latest state, so no older commitment can be selected.',
					tags: ['Channels'],
					requestBody: bodyContent({ channelId: 'string' }),
					responses: {
						'200': {
							description: 'Rebroadcast result',
							content: jsonContent({
								type: 'object',
								properties: {
									txid: {
										type: 'string',
										description: 'Txid of the rebroadcast close transaction'
									},
									broadcastOk: {
										type: 'boolean',
										description:
											'Whether the broadcast reached the network (a duplicate rejection counts as success)'
									}
								}
							})
						}
					}
				}
			},
			'/channel/export-earlier-signature': {
				post: {
					summary:
						"Export this node's cached signature over the peer's commitment (issue #2248), for a peer held on a zero-conf splice it adopted before it kept its own copy: the file its import-earlier-signature reads. Read only. Any commitment_signed this node sends on the channel replaces the cache and makes the export useless, so take it before this node signs again there, best with the daemon stopped (channel export-earlier-signature --offline). A taproot channel, or one where nothing was sent, is refused with EARLIER_SIGNATURE_EXPORT_REFUSED (409).",
					tags: ['Channels'],
					requestBody: bodyContent({ channelId: 'string' }),
					responses: {
						'200': {
							description: 'The export file',
							content: jsonContent({
								type: 'object',
								required: [
									'version',
									'channelId',
									'commitmentSignature',
									'htlcSignatures',
									'remoteCommitmentNumber',
									'lastSentWasRevoke',
									'fundingPubkey'
								],
								properties: {
									version: { type: 'integer', enum: [1] },
									channelId: { type: 'string' },
									commitmentSignature: {
										type: 'string',
										description: '64-byte compact signature, hex'
									},
									htlcSignatures: {
										type: 'array',
										items: { type: 'string' }
									},
									remoteCommitmentNumber: {
										type: 'string',
										description: 'Decimal'
									},
									lastSentWasRevoke: { type: 'boolean' },
									fundingPubkey: {
										type: 'string',
										description:
											"This node's funding key, 33 bytes hex: the importer only cross-checks it"
									}
								}
							})
						}
					}
				}
			},
			'/channel/import-earlier-signature': {
				post: {
					summary:
						"Import the peer's export onto a channel held on a zero-conf splice adopted before 0.47.1 kept the earlier funding's record (issue #2248), so its exit on the earlier funding opens. Nothing is taken from the file but the peer's two signatures: the earlier funding's key comes from the kept splice, its value is pinned by this node's own signature on the splice (from the chain, or earlierFundingSatoshis), and the split by this node's own cached signature over the peer's earlier commitment, or else by localOffsetMsat (the earlier funding's balance minus the adopted one's, negative for a splice-in of ours). The record is written only when the exit's gate passes on it. A channel already force closed on the dead splice is re-driven onto the earlier funding (redriven). After an import the automatic closes may close the channel on the earlier funding at the next block. Each refusal is EARLIER_SIGNATURE_IMPORT_REFUSED (409) with the check that failed, and nothing is written; a node whose chain watcher did not start in this run, or whose restored funding watches were not read within 60 s, is CHAIN_NOT_SYNCED (503).",
					tags: ['Channels'],
					requestBody: {
						content: {
							'application/json': {
								schema: {
									type: 'object',
									required: ['channelId', 'file'],
									properties: {
										channelId: { type: 'string' },
										file: {
											type: 'object',
											description:
												'The export, exactly its seven keys (POST /channel/export-earlier-signature on the peer)'
										},
										earlierFundingSatoshis: {
											type: 'integer',
											description:
												"The earlier funding's value, when the chain does not give it; pinned by this node's own signature on the splice"
										},
										localOffsetMsat: {
											type: 'string',
											description:
												"This side's offset in msat, a signed decimal string, from the operator's own records of the splice"
										}
									}
								}
							}
						}
					},
					responses: {
						'200': {
							description: 'Imported',
							content: jsonContent({
								type: 'object',
								required: [
									'imported',
									'exit',
									'localCommitmentNumber',
									'redriven'
								],
								properties: {
									imported: { type: 'boolean', enum: [true] },
									exit: { type: 'string', enum: ['earlier-funding-close'] },
									localCommitmentNumber: {
										type: 'string',
										description: 'Decimal'
									},
									redriven: { type: 'boolean' }
								}
							})
						}
					}
				}
			},
			'/channel/conversion-start': {
				post: {
					summary:
						"Start converting a generation 6 channel to its other type under the host's agreement (#2151 E1): the host proposes the terms, both engines check them and both hosts confirm them. It answers once the terms are sent, with the attempt id, the terms digest and the direction, and the conversion goes on with the peer. Either side may start.",
					description:
						'It answers once the terms are sent or the attempt ends: at most the 60 s deadline plus one 15 s host bound, and longer only while the channel\'s update queues are busy. The start is not cancelled when its caller goes away. A retry while it runs is refused with "A conversion of this channel is in progress" (409), and the first start goes on. A retry after the attempt ended starts a new attempt under the same reference. GET /channel\'s conversion is pending with its attempt, and an end before its record is withdrawn with the reason.',
					tags: ['Channels'],
					// bodyContent with the reference's bound.
					requestBody: {
						content: {
							'application/json': {
								schema: {
									type: 'object',
									properties: {
										channelId: { type: 'string' },
										reference: {
											type: 'string',
											pattern: '^([0-9a-fA-F]{2}){1,64}$',
											description:
												"The host's agreement reference, 1 to 64 bytes in hex"
										}
									},
									required: ['channelId', 'reference']
								}
							}
						}
					},
					responses: {
						'200': {
							description: 'The terms were sent',
							content: jsonContent({
								type: 'object',
								required: [
									'started',
									'channelId',
									'attempt',
									'termsDigest',
									'direction'
								],
								properties: {
									started: { type: 'boolean', enum: [true] },
									channelId: { type: 'string' },
									attempt: {
										type: 'string',
										description: 'The attempt id, lowercase hex'
									},
									termsDigest: {
										type: 'string',
										description: 'The digest of the terms sent, lowercase hex'
									},
									direction: { type: 'string', enum: ['to-plain', 'to-asset'] }
								}
							})
						},
						'400': {
							description:
								'INVALID_PARAMS: channelId missing or malformed, or reference not 1 to 64 bytes in hex'
						},
						'404': { description: 'CHANNEL_NOT_FOUND' },
						'409': {
							description:
								'CONVERSION_START_REFUSED: the engine would not start, or the attempt ended before its terms were sent; the message says why'
						}
					}
				}
			},
			'/channel/conversion-cancel': {
				post: {
					summary:
						"Cancel the channel's released asset conversion (#2151 Step 6c1): the host signs this side's own double-spend of its reserved input, and both sides go back to the channel's old type once it is 6 blocks deep. A repeat answers the recorded cancel with repeated: true and broadcasts it again; it never signs another. Without satsPerVbyte the node's conversion feerate estimate is the target; the cancel always pays at least the candidate's whole fee plus 1 sat per vbyte of its own size.",
					tags: ['Channels'],
					// bodyContent with satsPerVbyte's cap (the owner's 6c decision).
					requestBody: {
						content: {
							'application/json': {
								schema: {
									type: 'object',
									properties: {
										channelId: { type: 'string' },
										satsPerVbyte: { type: 'number', maximum: 1000 }
									},
									required: ['channelId']
								}
							}
						}
					},
					responses: {
						'200': {
							description: 'The recorded cancel',
							content: jsonContent({
								type: 'object',
								required: [
									'cancelled',
									'repeated',
									'channelId',
									'candidateTxid',
									'cancelTxid',
									'spends',
									'feeSats',
									'satsPerVbyte',
									'broadcastOk',
									'revertsAtDepth'
								],
								properties: {
									cancelled: { type: 'boolean', enum: [true] },
									repeated: {
										type: 'boolean',
										description:
											'A cancel was already recorded; this is that one, broadcast again'
									},
									channelId: { type: 'string' },
									candidateTxid: { type: 'string' },
									cancelTxid: { type: 'string' },
									spends: {
										type: 'array',
										items: { type: 'string' },
										description:
											"<txid>:<vout> of this side's reserved inputs the cancel spends"
									},
									feeSats: { type: 'integer' },
									satsPerVbyte: {
										type: 'number',
										description: 'The fee over the vsize, to one decimal'
									},
									broadcastOk: {
										type: 'boolean',
										description:
											'Whether the broadcast reached the network (a duplicate rejection counts as success); the cancel is rebroadcast each block either way'
									},
									broadcastError: {
										type: 'string',
										description:
											"The backend's reason when broadcastOk is false"
									},
									revertsAtDepth: {
										type: 'integer',
										description: 'The depth at which both sides revert'
									}
								}
							})
						},
						'400': {
							description:
								'INVALID_PARAMS: channelId missing or malformed, or satsPerVbyte not a positive number or above 1000'
						},
						'404': { description: 'CHANNEL_NOT_FOUND' },
						'409': {
							description:
								'CONVERSION_CANCEL_REFUSED: the engine would not cancel; the message says why'
						}
					}
				}
			},
			'/channel/conversion-bump': {
				post: {
					summary:
						"Raise the fee of the channel's released asset conversion with a child transaction (#2151 Step 6d): the host signs a spend of this side's own output of the candidate, so the candidate and the child together pay the target. Only the side that pays the conversion's funding fee may bump. A repeat answers the recorded child (repeated: true) and broadcasts it again. Without satsPerVbyte the node's conversion feerate estimate is the target.",
					tags: ['Channels'],
					// bodyContent with satsPerVbyte's cap, the cancel's.
					requestBody: {
						content: {
							'application/json': {
								schema: {
									type: 'object',
									properties: {
										channelId: { type: 'string' },
										satsPerVbyte: { type: 'number', maximum: 1000 }
									},
									required: ['channelId']
								}
							}
						}
					},
					responses: {
						'200': {
							description: 'The recorded child',
							content: jsonContent({
								type: 'object',
								required: [
									'bumped',
									'repeated',
									'channelId',
									'candidateTxid',
									'childTxid',
									'spends',
									'feeSats',
									'packageFeeSats',
									'packageSatsPerVbyte',
									'broadcastOk'
								],
								properties: {
									bumped: { type: 'boolean', enum: [true] },
									repeated: {
										type: 'boolean',
										description:
											'A child was already recorded; this is that one, broadcast again after the candidate'
									},
									channelId: { type: 'string' },
									candidateTxid: { type: 'string' },
									childTxid: { type: 'string' },
									spends: {
										type: 'array',
										items: { type: 'string' },
										description:
											'<txid>:<vout> of the candidate outputs the child spends'
									},
									feeSats: {
										type: 'integer',
										description: "The child's fee"
									},
									packageFeeSats: {
										type: 'integer',
										description: "The candidate's fee plus the child's"
									},
									packageSatsPerVbyte: {
										type: 'number',
										description:
											'packageFeeSats over both vsizes, to one decimal'
									},
									broadcastOk: {
										type: 'boolean',
										description:
											"Whether the child's broadcast reached the network (a duplicate rejection counts as success), and the candidate's before it"
									},
									broadcastError: {
										type: 'string',
										description:
											"The backend's reason when broadcastOk is false; the candidate's after 'candidate: '"
									}
								}
							})
						},
						'400': {
							description:
								'INVALID_PARAMS: channelId missing or malformed, or satsPerVbyte not a positive number or above 1000'
						},
						'404': { description: 'CHANNEL_NOT_FOUND' },
						'409': {
							description:
								'CONVERSION_BUMP_REFUSED: the engine would not bump; the message says why'
						}
					}
				}
			},
			'/channel/update-commitment-feerate': {
				post: {
					summary:
						'Update the channel commitment transaction feerate (BOLT 2 update_fee). Not the routing fee policy.',
					tags: ['Channels'],
					requestBody: bodyContent({
						channelId: 'string',
						feeratePerKw: 'number'
					}),
					responses: {
						'200': {
							description: 'Commitment feerate update sent',
							content: jsonContent({
								type: 'object',
								required: ['updated'],
								properties: {
									updated: { type: 'boolean', enum: [true] }
								}
							})
						},
						'409': {
							description:
								'UPDATE_FEE_FAILED: the channel would not take the feerate (its state, not the opener, an FFOR epoch, the bounds or the reserve)'
						}
					}
				}
			},
			'/channel/update-fee': {
				post: {
					summary:
						'Deprecated alias for /channel/update-commitment-feerate. Sets the commitment feerate, not the routing fee policy.',
					deprecated: true,
					tags: ['Channels'],
					requestBody: bodyContent({
						channelId: 'string',
						feeratePerKw: 'number'
					}),
					responses: {
						'200': {
							description: 'Commitment feerate update sent',
							content: jsonContent({
								type: 'object',
								required: ['updated'],
								properties: {
									updated: { type: 'boolean', enum: [true] }
								}
							})
						},
						'409': {
							description:
								'UPDATE_FEE_FAILED: the channel would not take the feerate (its state, not the opener, an FFOR epoch, the bounds or the reserve)'
						}
					}
				}
			},
			'/channel/update-policy': {
				post: {
					summary:
						'Set the ROUTING fee policy for one channel (channelId) or all channels (all: true); regenerates and re-broadcasts the channel_update. Msat fields accept number or decimal string.',
					tags: ['Channels'],
					requestBody: bodyContent({
						channelId: 'string?',
						all: 'boolean?',
						feeBaseMsat: 'number?',
						feeProportionalMillionths: 'number?',
						cltvExpiryDelta: 'number?',
						htlcMinimumMsat: 'string?',
						htlcMaximumMsat: 'string?'
					}),
					responses: {
						'200': {
							description: 'Updated count + effective policies',
							content: jsonContent({
								type: 'object',
								properties: {
									updated: { type: 'integer' },
									policies: {
										type: 'array',
										items: { $ref: '#/components/schemas/ChannelPolicy' }
									}
								}
							})
						}
					}
				}
			},
			'/channel/policy': {
				get: {
					summary:
						'Get the effective routing fee policy for a channel (override or node defaults)',
					tags: ['Channels'],
					parameters: [
						{
							name: 'channelId',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description: 'Effective channel policy',
							content: jsonContent({
								$ref: '#/components/schemas/ChannelPolicy'
							})
						},
						'400': { description: 'Missing channelId' },
						'404': { description: 'Channel not found' }
					}
				}
			},
			'/channels/ensure-minimum': {
				post: {
					summary:
						'Ensure a minimum number of channels are open (uses channel suggestions)',
					tags: ['Channels'],
					requestBody: bodyContent({
						count: 'number',
						satsPerChannel: 'number',
						timeoutMs: 'number?'
					}),
					responses: {
						'200': {
							description: 'Channel list (existing + newly opened)',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/ChannelInfo' }
							})
						}
					}
				}
			},
			'/channel/connect-and-open': {
				post: {
					summary: 'Connect to peer and open channel in one call',
					tags: ['Channels'],
					requestBody: bodyContent({
						pubkey: 'string',
						host: 'string',
						port: 'number',
						amountSats: 'number',
						pushSats: 'number?',
						satsPerVbyte: 'number?',
						max: 'boolean?',
						trusted: 'boolean?',
						announce: 'boolean?'
					}),
					responses: {
						'200': {
							description: 'Channel info',
							content: jsonContent({ $ref: '#/components/schemas/ChannelInfo' })
						}
					}
				}
			},
			'/channel': {
				get: {
					summary: 'Get a specific channel by ID',
					tags: ['Channels'],
					parameters: [
						{
							name: 'channelId',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description: 'Channel info',
							content: jsonContent({ $ref: '#/components/schemas/ChannelInfo' })
						}
					}
				}
			},
			'/channel/health': {
				get: {
					summary: 'Get channel health assessment with liquidity warnings',
					tags: ['Channels'],
					parameters: [
						{
							name: 'channelId',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description: 'Channel health',
							content: jsonContent({
								$ref: '#/components/schemas/ChannelHealth'
							})
						},
						'400': { description: 'Missing channelId' },
						'404': { description: 'Channel not found' }
					}
				}
			},
			'/peer/connect': {
				post: {
					summary:
						'Connect to a peer (omit host+port to resolve the address from the gossip graph / DNS bootstrap; pass transport "ws" and/or a ws:///wss:// url to dial over WebSocket; transport "iroh" requires endpointId and optionally relayUrl)',
					tags: ['Peers'],
					requestBody: bodyContent({
						pubkey: 'string',
						host: 'string?',
						port: 'number?',
						transport: 'string?',
						endpointId: 'string?',
						fallbackOnion: 'object?',
						relayUrl: 'string?',
						url: 'string?'
					}),
					responses: {
						'200': {
							description: 'Peer info',
							content: jsonContent({ $ref: '#/components/schemas/PeerInfo' })
						},
						'400': {
							description:
								'INVALID_PARAMS: malformed pubkey, host without port, or host/port contradicting the ws url'
						},
						'502': { description: 'CONNECT_FAILED: the dial failed' },
						'504': {
							description: 'CONNECT_TIMEOUT: the peer did not answer in time'
						}
					}
				}
			},
			'/peer/disconnect': {
				post: {
					summary: 'Disconnect from a peer',
					tags: ['Peers'],
					requestBody: bodyContent({ pubkey: 'string' }),
					responses: {
						'200': {
							description: 'Disconnected',
							content: jsonContent(flagResult('disconnected'))
						}
					}
				}
			},
			'/payment/cancel': {
				post: {
					summary: 'Cancel a pending payment',
					tags: ['Payments'],
					requestBody: bodyContent({ paymentHash: 'string' }),
					responses: {
						'200': {
							description: 'Cancelled',
							content: jsonContent(flagResult('ok'))
						}
					}
				}
			},
			'/payment': {
				get: {
					summary: 'Get a specific payment by hash',
					description:
						'The in-memory record, else its database row, so a payment is found however long ago it completed. NOT_FOUND only when neither exists; a database read that fails answers 500.',
					tags: ['Payments'],
					parameters: [
						{
							name: 'paymentHash',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description: 'Payment info',
							content: jsonContent({ $ref: '#/components/schemas/PaymentInfo' })
						}
					}
				}
			},
			'/l402/fetch': {
				post: {
					summary:
						'Fetch an L402-gated URL, paying the challenge under a price cap',
					description:
						'Parses the WWW-Authenticate L402 challenge, verifies the invoice payment hash against the macaroon commitment, pays under maxPriceSats (on top of the node spend limits), then retries with the paid credential. Pays at most once per call.',
					tags: ['Payments'],
					requestBody: {
						required: true,
						content: jsonContent({
							type: 'object',
							required: ['url', 'maxPriceSats'],
							properties: {
								url: { type: 'string' },
								method: { type: 'string' },
								headers: { type: 'object', additionalProperties: true },
								body: { type: 'string' },
								maxPriceSats: {
									type: 'number',
									description:
										'Required satoshi cap on what one challenge may cost'
								},
								maxFeeSats: {
									type: 'number',
									description:
										'Routing fee cap in satoshis. Defaults to 5% of the price with a 5 sat floor, never to uncapped'
								},
								timeoutMs: { type: 'number' },
								fetchTimeoutMs: {
									type: 'number',
									description: 'Per HTTP request timeout, default 30000'
								},
								maxResponseBytes: {
									type: 'number',
									description:
										'Ceiling on the proxied response body, default 5242880'
								},
								scopePerPath: { type: 'boolean' },
								allowUnverifiedMacaroon: {
									type: 'boolean',
									description:
										'Unsafe: pay a challenge whose macaroon could not be parsed, so its payment hash commitment is unchecked'
								},
								allowCrossOriginChallenge: {
									type: 'boolean',
									description:
										'Unsafe: pay a challenge served from a different origin than requested, after a redirect. Only GET and HEAD requests qualify'
								},
								allowPrivateNetwork: {
									type: 'boolean',
									description:
										'Permit a target on a private, loopback, or link-local host, which is refused by default (for redirect targets too, before they are requested) because this endpoint fetches on behalf of the caller from the node machine'
								}
							}
						})
					},
					responses: {
						'200': {
							description: 'Response from the gated resource',
							content: jsonContent({
								type: 'object',
								properties: {
									status: { type: 'number' },
									body: { type: 'string' },
									truncated: {
										type: 'boolean',
										description:
											'True when the body was cut at maxResponseBytes'
									},
									paid: { type: 'boolean' },
									amountPaidSats: { type: 'number' },
									paymentHash: { type: 'string' }
								}
							})
						}
					}
				}
			},
			'/l402/credentials': {
				get: {
					summary: 'List paid L402 credentials held by this process',
					description:
						'Preimages are masked: the list identifies what is held and what it cost, it does not export usable bearer tokens.',
					tags: ['Payments'],
					responses: {
						'200': {
							description: 'Held credentials, preimages masked',
							content: jsonContent({ type: 'array', items: { type: 'object' } })
						}
					}
				}
			},
			'/l402/credential': {
				delete: {
					summary:
						'Forget a paid L402 credential so the next request pays again',
					tags: ['Payments'],
					parameters: [
						{
							name: 'scope',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description: 'Credential forgotten',
							content: jsonContent({ type: 'object' })
						}
					}
				}
			},
			'/payment/proof': {
				get: {
					summary: 'Get cryptographic payment proof',
					tags: ['Payments'],
					parameters: [
						{
							name: 'paymentHash',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description: 'Payment proof',
							content: jsonContent({
								$ref: '#/components/schemas/PaymentProof'
							})
						}
					}
				}
			},
			'/payment/verify-proof': {
				get: {
					summary:
						'Cryptographically verify a payment proof (sha256(preimage) === paymentHash)',
					tags: ['Payments'],
					parameters: [
						{
							name: 'paymentHash',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description: 'Verification result',
							content: jsonContent({
								$ref: '#/components/schemas/PaymentProofVerification'
							})
						}
					}
				}
			},
			'/node/uri': {
				get: {
					summary: 'Get node connection URI (pubkey@host:port)',
					tags: ['Node'],
					parameters: [
						{
							name: 'host',
							in: 'query',
							schema: { type: 'string' },
							description: 'External host/IP override (defaults to 127.0.0.1)'
						}
					],
					responses: {
						'200': {
							description: 'Node URI',
							content: jsonContent({
								type: 'object',
								properties: { uri: { type: 'string' } }
							})
						},
						'404': { description: 'Node is not listening' }
					}
				}
			},
			'/invoice/pay-retry': {
				post: {
					summary:
						'Pay an invoice with automatic retry and exponential backoff',
					description:
						'When neither maxFeeSats nor maxFeeMsat is given the routing fee is capped at 1% of the amount, never below 50 sats. maxPaymentSats and the daily spend limit count the amount plus that cap at admission (403 SPENDING_LIMIT_EXCEEDED; the message says whether to lower maxFeeSats or the amount) and the amount plus the fee actually paid once the payment settles. A limit refusal is not retried.',
					tags: ['Payments'],
					requestBody: bodyContent({
						bolt11: 'string',
						maxRetries: 'number?',
						backoffMs: 'number?',
						maxFeeSats: 'number?',
						amountSats: 'number?',
						metadata: 'Record<string,string>?',
						cltvLimit: 'number?'
					}),
					responses: {
						'200': {
							description: 'Payment result with retry info',
							content: jsonContent({
								$ref: '#/components/schemas/RetryPaymentResult'
							})
						}
					}
				}
			},
			'/keysend': {
				post: {
					summary:
						'Send a keysend (spontaneous) payment — blocks until settled or timeout',
					description:
						'When maxFeeSats is not given the routing fee is capped at 1% of the amount, never below 50 sats. maxPaymentSats and the daily spend limit count the amount plus that cap at admission (403 SPENDING_LIMIT_EXCEEDED) and the amount plus the fee actually paid once the keysend settles.',
					tags: ['Payments'],
					requestBody: bodyContent({
						pubkey: 'string',
						amountSats: 'number',
						timeoutMs: 'number?',
						maxFeeSats: 'number?',
						metadata: 'Record<string,string>?'
					}),
					responses: {
						'200': {
							description: 'Payment result',
							content: jsonContent({ $ref: '#/components/schemas/PaymentInfo' })
						},
						'409': {
							description:
								'FEE_EXCEEDS_MAX, every route costs more than maxFeeSats / maxFeeMsat; nothing was sent. Or PAYMENT_FAILED with a permanent BOLT 4 failure code in error.failureCode; do not retry'
						},
						'502': {
							description:
								'PAYMENT_FAILED without a permanent failure code, or NO_ROUTE; error.failureCode is set when the payment failed with one'
						}
					}
				}
			},
			'/keysend/safe': {
				post: {
					summary:
						'Send a keysend payment — never throws, always returns PaymentInfo',
					description:
						"Same fee cap and limits as POST /keysend: 1% of the amount with a 50 sat floor when maxFeeSats is not given, counted with the amount by maxPaymentSats and the daily spend limit. A limit refusal is reported in the result's failureDescription.",
					tags: ['Payments'],
					requestBody: bodyContent({
						pubkey: 'string',
						amountSats: 'number',
						timeoutMs: 'number?',
						maxFeeSats: 'number?',
						metadata: 'Record<string,string>?'
					}),
					responses: {
						'200': {
							description: 'Payment result (always succeeds)',
							content: jsonContent({ $ref: '#/components/schemas/PaymentInfo' })
						}
					}
				}
			},
			'/offer/create': {
				post: {
					summary: 'Create a BOLT 12 offer',
					description:
						'amountSats, when given, must be a positive integer. Omit it for an offer that takes any amount; 0 is refused with INVALID_PARAMS, since BOLT 12 readers will not answer an offer whose amount is zero.',
					tags: ['Offers'],
					requestBody: bodyContent({
						description: 'string',
						amountSats: 'number?',
						issuer: 'string?',
						expirySecs: 'number?'
					}),
					responses: {
						'200': {
							description: 'Offer info',
							content: jsonContent({ $ref: '#/components/schemas/OfferInfo' })
						}
					}
				}
			},
			'/offer': {
				delete: {
					summary: 'Remove a stored offer',
					tags: ['Offers'],
					parameters: [
						{
							name: 'offerId',
							in: 'query',
							required: true,
							schema: { type: 'string' },
							description: 'Offer id (64 hex characters)'
						}
					],
					responses: {
						'200': {
							description: 'Removal result',
							content: jsonContent({
								type: 'object',
								required: ['removed'],
								properties: { removed: { type: 'boolean' } }
							})
						}
					}
				}
			},
			'/offer/decode': {
				post: {
					summary: 'Decode a BOLT 12 offer',
					tags: ['Offers'],
					requestBody: bodyContent({ offer: 'string' }),
					responses: {
						'200': {
							description: 'Offer info',
							content: jsonContent({ $ref: '#/components/schemas/OfferInfo' })
						}
					}
				}
			},
			'/offers': {
				get: {
					summary: 'List created offers',
					tags: ['Offers'],
					responses: {
						'200': {
							description: 'Offer list',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/OfferInfo' }
							})
						}
					}
				}
			},
			'/route/estimate': {
				post: {
					summary: 'Estimate route fee for a BOLT 11 invoice',
					tags: ['Routing'],
					requestBody: bodyContent({ bolt11: 'string', amountSats: 'number?' }),
					responses: {
						'200': {
							description: 'Route estimate',
							content: jsonContent({
								$ref: '#/components/schemas/RouteEstimate'
							})
						}
					}
				}
			},
			'/payment/estimate': {
				post: {
					summary:
						'Estimate payment success probability, fees, and route quality',
					tags: ['Payments'],
					requestBody: bodyContent({ bolt11: 'string', amountSats: 'number?' }),
					responses: {
						'200': {
							description: 'Payment estimate',
							content: jsonContent({
								$ref: '#/components/schemas/PaymentEstimate'
							})
						},
						'400': { description: 'Invalid params' },
						'502': { description: 'NO_ROUTE, no path to the destination' }
					}
				}
			},
			'/route/probe': {
				post: {
					summary: 'Probe route viability to a destination',
					tags: ['Routing'],
					requestBody: bodyContent({
						destination: 'string',
						amountSats: 'number'
					}),
					responses: {
						'200': {
							description:
								'Probe result: success false alone when no route was viable',
							content: jsonContent({
								type: 'object',
								required: ['success'],
								properties: {
									success: { type: 'boolean' },
									feeSats: { type: 'integer' },
									feeMsat: { type: 'string', description: 'Decimal msat' },
									hops: { type: 'integer' },
									path: {
										type: 'array',
										items: {
											type: 'object',
											properties: {
												pubkey: { type: 'string' },
												shortChannelId: {
													type: 'string',
													description: '<block>x<tx>x<out>'
												}
											}
										}
									}
								}
							})
						}
					}
				}
			},
			'/graph/info': {
				get: {
					summary: 'Network graph summary (node/channel counts, last sync)',
					tags: ['Graph'],
					responses: {
						'200': {
							description: 'Graph summary',
							content: jsonContent({ $ref: '#/components/schemas/GraphInfo' })
						}
					}
				}
			},
			'/graph/node': {
				get: {
					summary:
						'Node announcement info (alias, addresses, features) + its known channels',
					tags: ['Graph'],
					parameters: [
						{
							name: 'pubkey',
							in: 'query',
							required: true,
							schema: { type: 'string' },
							description: '33-byte node public key (hex)'
						}
					],
					responses: {
						'200': {
							description: 'Graph node info',
							content: jsonContent({
								$ref: '#/components/schemas/GraphNodeInfo'
							})
						},
						'404': { description: 'Node not found in graph' }
					}
				}
			},
			'/graph/channel': {
				get: {
					summary:
						'Channel info from gossip: endpoints, capacity and both directions of routing policy',
					tags: ['Graph'],
					parameters: [
						{
							name: 'scid',
							in: 'query',
							required: true,
							schema: { type: 'string' },
							description:
								'Short channel id as <block>x<txIndex>x<output> or 16-char hex'
						}
					],
					responses: {
						'200': {
							description: 'Graph channel info',
							content: jsonContent({
								$ref: '#/components/schemas/GraphChannelInfo'
							})
						},
						'404': { description: 'Channel not found in graph' }
					}
				}
			},
			'/graph/describe': {
				get: {
					summary:
						'Paged dump of known graph channels (limit defaults to 500 and is capped at 500)',
					tags: ['Graph'],
					parameters: [
						{ name: 'limit', in: 'query', schema: { type: 'integer' } },
						{ name: 'offset', in: 'query', schema: { type: 'integer' } }
					],
					responses: {
						'200': {
							description: 'Paged channel dump with totalChannels/limit/offset',
							content: jsonContent({
								type: 'object',
								properties: {
									totalChannels: { type: 'integer' },
									limit: { type: 'integer' },
									offset: { type: 'integer' },
									channels: {
										type: 'array',
										items: { $ref: '#/components/schemas/GraphChannelInfo' }
									}
								}
							})
						}
					}
				}
			},
			'/route/query': {
				post: {
					summary:
						'Compute a route to a destination WITHOUT sending; hops feed /payment/send-to-route',
					tags: ['Routing'],
					requestBody: bodyContent({
						destination: 'string',
						amountSats: 'number',
						maxFeeSats: 'number?'
					}),
					responses: {
						'200': {
							description: 'Route with per-hop fees and totals',
							content: jsonContent({
								$ref: '#/components/schemas/RouteQueryResult'
							})
						},
						'409': {
							description:
								'FEE_EXCEEDS_MAX, the route costs more than maxFeeSats'
						},
						'502': { description: 'NO_ROUTE, no path to the destination' }
					}
				}
			},
			'/payment/send-to-route': {
				post: {
					summary:
						'Send a payment along an explicit route (hops from POST /route/query)',
					description:
						"Admitted like every other pay route: 409 SERVICE_DRAINING while draining, and maxPaymentSats and the daily spend limit judged on what the first hop carries (the amount plus every fee in the route), which is what leaves this node; over a limit answers 403 SPENDING_LIMIT_EXCEEDED. The first hop must carry at least the final hop's amount and no hop may be negative (400 INVALID_PARAMS). The settlement is charged to the daily spend at the first hop's amount.",
					tags: ['Payments'],
					requestBody: {
						content: {
							'application/json': {
								schema: {
									type: 'object',
									properties: {
										paymentHash: { type: 'string' },
										route: {
											type: 'object',
											properties: {
												hops: {
													type: 'array',
													items: { $ref: '#/components/schemas/RouteHop' }
												}
											},
											required: ['hops']
										},
										paymentSecret: {
											type: 'string',
											description:
												'Invoice payment_secret (required by most modern invoices)'
										}
									},
									required: ['paymentHash', 'route']
								}
							}
						}
					},
					responses: {
						'200': {
							description: 'Payment info',
							content: jsonContent({
								$ref: '#/components/schemas/PaymentInfo'
							})
						}
					}
				}
			},
			'/message/sign': {
				post: {
					summary:
						"Sign a message with the node identity key (LND-compatible: double-SHA256 of 'Lightning Signed Message:' + message, compact recoverable ECDSA, zbase32)",
					tags: ['Node'],
					requestBody: bodyContent({ message: 'string' }),
					responses: {
						'200': {
							description: 'Signature (zbase32) and our node pubkey',
							content: jsonContent({
								type: 'object',
								properties: {
									signature: { type: 'string' },
									pubkey: { type: 'string' }
								}
							})
						}
					}
				}
			},
			'/message/verify': {
				post: {
					summary:
						'Verify an LND-style message signature: recovers the signer pubkey and reports whether it is a known graph node. Compare pubkey against the expected signer.',
					tags: ['Node'],
					requestBody: bodyContent({ message: 'string', signature: 'string' }),
					responses: {
						'200': {
							description: 'Verification result',
							content: jsonContent({
								type: 'object',
								properties: {
									valid: { type: 'boolean' },
									pubkey: { type: 'string', nullable: true },
									knownNode: { type: 'boolean' }
								}
							})
						}
					}
				}
			},
			'/gossip/sync': {
				post: {
					summary:
						'Request a gossip graph sync from one peer (pubkey) or all connected peers',
					tags: ['Graph'],
					requestBody: bodyContent({ pubkey: 'string?' }),
					responses: {
						'200': {
							description: 'Pubkeys a sync was initiated with',
							content: jsonContent({
								type: 'object',
								properties: {
									syncedFrom: {
										type: 'array',
										items: { type: 'string' }
									}
								}
							})
						}
					}
				}
			},
			'/gossip/sync-rapid': {
				post: {
					summary:
						'Download and apply a Rapid Gossip Sync snapshot (mainnet only)',
					tags: ['Graph'],
					responses: {
						'200': {
							description: 'Ingestion counts',
							content: jsonContent({
								type: 'object',
								properties: {
									channelsAdded: { type: 'integer' },
									updatesApplied: { type: 'integer' }
								}
							})
						}
					}
				}
			},
			'/channel/diagnostics': {
				get: {
					summary:
						'Routing-readiness diagnostics for a channel (SCID/announcement/peer-connection issues)',
					tags: ['Channels'],
					parameters: [
						{
							name: 'channelId',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description: 'Diagnostics with an issues list',
							content: jsonContent({
								type: 'object',
								required: ['channelId', 'state', 'issues'],
								properties: {
									channelId: { type: 'string' },
									peerPubkey: { type: 'string' },
									state: { type: 'string' },
									preReestablishState: { type: 'string', nullable: true },
									isPeerConnected: { type: 'boolean' },
									announceChannel: { type: 'boolean' },
									announcementSigsSent: { type: 'boolean' },
									announcementSigsReceived: { type: 'boolean' },
									willGenerateRoutingHint: { type: 'boolean' },
									scidAlias: { type: 'string', nullable: true },
									remoteScidAlias: { type: 'string', nullable: true },
									shortChannelId: { type: 'string', nullable: true },
									effectiveScid: { type: 'string', nullable: true },
									localBalanceSats: { type: 'integer' },
									remoteBalanceSats: { type: 'integer' },
									issues: {
										type: 'array',
										items: { type: 'string' },
										description:
											'Each starts with a code, e.g. PEER_DISCONNECTED:'
									}
								}
							})
						},
						'404': { description: 'Channel not found' }
					}
				}
			},
			'/address/validate': {
				post: {
					summary: 'Validate a Bitcoin address for the active network',
					tags: ['Node'],
					requestBody: bodyContent({ address: 'string' }),
					responses: {
						'200': {
							description: 'Validity',
							content: jsonContent({
								type: 'object',
								properties: {
									address: { type: 'string' },
									valid: { type: 'boolean' }
								}
							})
						}
					}
				}
			},
			'/recover-fallback-funds': {
				post: {
					summary:
						'Sweep UTXOs at the funding-key fallback address into the wallet',
					tags: ['Node'],
					requestBody: bodyContent({ feeRatePerVbyte: 'number?' }),
					responses: {
						'200': {
							description:
								'Broadcast txid and recovered amount, or { recovered: false } when nothing to recover',
							content: jsonContent({
								type: 'object',
								properties: {
									txid: { type: 'string' },
									amountSat: { type: 'integer' },
									inputCount: { type: 'integer' },
									recovered: { type: 'boolean' }
								}
							})
						}
					}
				}
			},
			'/backup/trigger': {
				post: {
					summary:
						'Trigger an on-demand backup to the configured backupPath (no-op when unset)',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Trigger acknowledged',
							content: jsonContent({
								type: 'object',
								properties: { triggered: { type: 'boolean' } }
							})
						}
					}
				}
			},
			'/backup': {
				post: {
					summary:
						'Export an authenticated database backup (optionally with its generation 6 opening signer when withSigner is true) or an encrypted recovery frame for one funded regtest channel of a generation 5 wallet, or any channel of a generation 6 wallet. Admin access required. A relative destPath resolves against the daemon working directory. A database backup returns its macPath (and signerPath/signerMacPath when withSigner copies a generation 6 signer) and accepts overwrite for existing backup files. With channelId, supply a new destination and omit overwrite and withSigner. The daemon protects its live database, live opening signer, sidecars, instance lock, config.json and daemon.pid.',
					tags: ['Node'],
					requestBody: bodyContent({
						destPath: 'string',
						channelId: 'string?',
						overwrite: 'boolean?',
						withSigner: 'boolean?'
					}),
					responses: {
						'200': {
							description: 'Backup result',
							content: jsonContent({
								type: 'object',
								required: ['backed_up', 'path'],
								oneOf: [{ required: ['macPath'] }, { required: ['channelId'] }],
								properties: {
									backed_up: { type: 'boolean', enum: [true] },
									path: { type: 'string' },
									macPath: { type: 'string' },
									signerPath: { type: 'string' },
									signerMacPath: { type: 'string' },
									channelId: { type: 'string', pattern: '^[0-9a-f]{64}$' }
								}
							})
						}
					}
				}
			},
			'/backup/scb': {
				get: {
					summary:
						'Export the encrypted static channel backup (seed-encrypted blob)',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Encoded SCB blob, channel count, and on-disk path',
							content: jsonContent({
								type: 'object',
								required: ['encoded', 'channelCount', 'path'],
								properties: {
									encoded: { type: 'string' },
									channelCount: { type: 'integer' },
									path: { type: 'string' }
								}
							})
						}
					}
				}
			},
			'/backup/peer-retrieved': {
				get: {
					summary:
						'Get the newest valid SCB a peer returned via BOLT 1 peer storage, directly or embedded in a Recovery Capsule (recovery flow: reinstall with the mnemonic, connect to peers, fetch this, then POST /restore/scb with its encoded blob; in peer-storage mode prefer POST /recovery/restore-capsule, which can resume the channels)',
					tags: ['Node'],
					responses: {
						'200': {
							description:
								'Encoded SCB blob, its creation timestamp, channel count, source (scb or capsule), and the peer that returned it',
							content: jsonContent({
								type: 'object',
								required: [
									'encoded',
									'createdAt',
									'fromPeer',
									'channelCount',
									'source'
								],
								properties: {
									encoded: { type: 'string' },
									createdAt: { type: 'integer', description: 'Unix ms' },
									fromPeer: { type: 'string' },
									channelCount: { type: 'integer' },
									source: { type: 'string', enum: ['scb', 'capsule'] }
								}
							})
						},
						'404': {
							description: 'No peer has returned a valid backup this session'
						}
					}
				}
			},
			'/restore/scb': {
				post: {
					summary:
						'Restore channels from a static channel backup (on-chain recovery only: the peer force-closes and our balance is swept from its commitment)',
					tags: ['Node'],
					requestBody: bodyContent({ encoded: 'string?', path: 'string?' }),
					responses: {
						'200': {
							description:
								'Channel ids now recovering, entries skipped with reasons, and total channel count in the backup',
							content: jsonContent({
								type: 'object',
								required: ['recovering', 'skipped', 'channelCount'],
								properties: {
									recovering: { type: 'array', items: { type: 'string' } },
									skipped: {
										type: 'array',
										items: {
											type: 'object',
											required: ['channelId', 'reason'],
											properties: {
												channelId: { type: 'string' },
												reason: { type: 'string' }
											}
										}
									},
									channelCount: { type: 'integer' }
								}
							})
						},
						'400': {
							description:
								'Invalid params (need exactly one of encoded/path), wrong seed, or wrong network'
						}
					}
				}
			},
			'/ffor/epochs': {
				get: {
					summary:
						'FFOR offline receive (spec Fast-Forward Offline Receive, Variant D): every epoch this node is part of, as receiver (R) or settlement peer (S), with per-slot state. A 404 means the daemon predates the feature',
					tags: ['FFOR'],
					responses: {
						'200': {
							description:
								'Array of epoch records: channelId, role, state (NEGOTIATING, VOUCHERS_COMMITTED, ACTIVATING, ACTIVE, DRAINING, CLOSED, ABORTED), epochId, terms, epochStartHeight, activationHash, slots [{ k, amountMsat, paymentHash, state: unissued | exposed | settled | unsettled | settling | unused, bolt11 (R, once the slot was exposed: the invoice /ffor/invoice minted, read back from the invoice store) }], witnesses, settledBitmap, abortReason, activationMismatch',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/FforEpoch' }
							})
						}
					}
				}
			},
			'/ffor/settlements': {
				get: {
					summary: 'The epochs this node settles for others (role S)',
					tags: ['FFOR'],
					responses: {
						'200': {
							description: 'Array of S-role epoch records',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/FforEpoch' }
							})
						}
					}
				}
			},
			'/ffor/epoch': {
				get: {
					summary: 'One epoch record by channelId',
					tags: ['FFOR'],
					parameters: [
						{
							name: 'channelId',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description: 'The epoch record',
							content: jsonContent({ $ref: '#/components/schemas/FforEpoch' })
						},
						'404': { description: 'No channel, or no epoch on it' }
					}
				}
			},
			'/receive/status': {
				get: {
					summary: 'Durable automatic receive requests and reserved channels',
					tags: ['FFOR'],
					responses: {
						'200': {
							description:
								"available, reservedChannelIds and requests; each request carries its kind ('bolt11' or 'direct-funding'), concurrent requests also carry concurrentVersion, reservedInboundSats and unresolvedSlots, and a direct-funding request reserves no channel",
							content: jsonContent({
								type: 'object',
								required: ['available', 'reservedChannelIds', 'requests'],
								properties: {
									available: { type: 'boolean' },
									reservedChannelIds: {
										type: 'array',
										items: { type: 'string' }
									},
									requests: {
										type: 'array',
										items: {
											type: 'object',
											required: ['id', 'peer', 'amountSats', 'kind'],
											properties: {
												id: { type: 'string' },
												peer: { type: 'string' },
												amountSats: { type: 'integer' },
												kind: {
													type: 'string',
													enum: ['bolt11', 'direct-funding']
												},
												channelId: { type: 'string' },
												epochId: { type: 'string' },
												previousEpochId: { type: 'string' },
												allocationId: { type: 'string' },
												concurrent: { type: 'boolean' },
												concurrentVersion: { type: 'integer', enum: [1, 2] },
												reservedInboundSats: { type: 'integer' },
												unresolvedSlots: { type: 'integer' },
												expiresAt: { type: 'integer', description: 'Unix ms' },
												invoice: {
													type: 'object',
													description:
														'The saved bolt11 reply of POST /receive/invoice (a request saved before kind existed has no kind)'
												},
												request: { type: 'string' },
												paymentHash: { type: 'string' },
												done: { type: 'boolean' }
											}
										}
									}
								}
							})
						}
					}
				}
			},
			'/receive/quote': {
				get: {
					summary:
						"Quote automatic offline receiving at a connected primary without reserving funds. Answers mode='bolt11' when a channel that ALREADY exists with this peer can carry the amount offline (NORMAL, usable, concurrent settlement negotiated or no spendable local balance, unreserved, no live epoch, inbound >= amountSats + 50000), otherwise mode='direct-funding', the fallback where a payer's on-chain payment becomes this node's channel funding. This route never opens a channel. The peer must be connected either way. With no peer the ranked primaries choose (GET /primaries): a requestId already under way keeps its own peer; otherwise the primaries are tried in selectionOrder and the first one that is connected, serves the amount on the route it would take, and could be created against (an address is known for its relay) is quoted, with the others listed in skipped. The answer's peer is what POST /receive/invoice binds to. 503 NO_PRIMARY_AVAILABLE names every reason when none qualifies, 400 INVALID_PARAMS when no primary is configured. A named peer is quoted as before, with no fallback",
					tags: ['FFOR'],
					parameters: [
						{
							name: 'requestId',
							in: 'query',
							required: false,
							schema: { type: 'string' },
							description:
								'Pass the existing requestId to refresh terms for an interrupted request and reuse its reserved channel.'
						},
						{
							name: 'peer',
							in: 'query',
							required: false,
							schema: { type: 'string' },
							description:
								'The primary to quote at. Omitted: the ranked primaries choose'
						},
						{
							name: 'amountSats',
							in: 'query',
							required: true,
							schema: { type: 'integer' }
						}
					],
					responses: {
						'200': {
							description:
								'available, mode, peer, amountSats, feeSats and expiresAt (60s). bolt11 mode adds the sender fee terms and its minimum is the 354 sat dust limit; direct-funding mode adds minAmountSat, the configured direct-funding minimum (5000 by default). A steered quote adds skipped, the primaries passed over',
							content: jsonContent({
								type: 'object',
								required: [
									'available',
									'mode',
									'peer',
									'amountSats',
									'feeSats',
									'expiresAt'
								],
								properties: {
									available: { type: 'boolean' },
									mode: { type: 'string', enum: ['bolt11', 'direct-funding'] },
									peer: { type: 'string' },
									amountSats: { type: 'integer' },
									feeSats: { type: 'integer' },
									expiresAt: { type: 'integer', description: 'Unix ms' },
									terms: {
										type: 'object',
										description: 'bolt11 mode',
										required: ['feeBaseMsat', 'feePpm'],
										properties: {
											feeBaseMsat: { type: 'integer' },
											feePpm: { type: 'integer' },
											concurrentVersion: { type: 'integer', enum: [1, 2] }
										}
									},
									concurrent: { type: 'boolean', description: 'bolt11 mode' },
									concurrentVersion: {
										type: 'integer',
										enum: [1, 2],
										description: 'bolt11 mode'
									},
									minAmountSat: {
										type: 'integer',
										description: 'direct-funding mode'
									},
									skipped: {
										type: 'array',
										description: 'steered quotes only',
										items: { $ref: '#/components/schemas/ReceiveSteerSkip' }
									}
								}
							})
						},
						'400': {
							description:
								'AMOUNT_TOO_SMALL naming the minimum of the applicable mode, or INVALID_PARAMS (also: no peer named and no primary configured)'
						},
						'409': {
							description:
								"RECEIVE_UNAVAILABLE: the peer is not connected, or in bolt11 mode did not answer within 15 s or refused (the message is the peer's own, e.g. 'Your node does not provide offline receiving.'); RECEIVE_BUSY: too many receive requests in flight"
						},
						'503': {
							description:
								"NO_PRIMARY_AVAILABLE: no peer was named and no ranked primary qualified; the message names each one's reason"
						}
					}
				}
			},
			'/receive/invoice': {
				post: {
					summary:
						'Prepare and durably save an offline payment request. Retry the same requestId after interrupted creation. With a suitable existing channel this reserves liquidity on it and returns a bolt11 invoice; with none it falls back to direct funding, minting a request bound to this peer (issue #1922): its relay descriptors name the peer and the receiver negotiates the funding with it, whatever the direct-funding policy says, so an existing policy is left untouched whichever peer it names, and with no policy yet the first such request still configures one for this peer. It never opens a channel. With no peer the one the reviewed quote named is used: the review bound it, and create never chooses another. Admin scope. Paid or expired reservations reconcile automatically after restart; a direct-funding request reserves nothing and simply expires.',
					tags: ['FFOR'],
					requestBody: bodyContent({
						peer: 'string?',
						requestId: 'string',
						amountSats: 'number',
						description: 'string',
						quote: 'object'
					}),
					responses: {
						'200': {
							description:
								"kind='bolt11' with the saved invoice, paymentHash, amountSats, expiresAt and offlineReceive=true; or kind='direct-funding' with request (the base64url envelope a payer pays), paymentHash (the receipt hash), expiresAt, amountSats, peer and offlineReceive=false. A direct-funding request is idempotent on requestId while unexpired and is replaced under the same id once it expires",
							content: jsonContent({
								oneOf: [
									{ $ref: '#/components/schemas/OfflineReceiveBolt11' },
									{
										type: 'object',
										required: ['kind', 'amountSats', 'peer', 'offlineReceive'],
										properties: {
											kind: { type: 'string', enum: ['direct-funding'] },
											request: { type: 'string' },
											paymentHash: { type: 'string' },
											expiresAt: { type: 'integer', description: 'Unix ms' },
											amountSats: { type: 'integer' },
											peer: { type: 'string' },
											offlineReceive: { type: 'boolean', enum: [false] }
										}
									}
								]
							})
						},
						'409': {
							description:
								"RECEIVE_UNAVAILABLE: the peer is not connected, in bolt11 mode did not answer within 15 s or refused (the message is the peer's own, e.g. 'Your node does not provide offline receiving.'), or no address is known for the peer's relay; RECEIVE_BUSY: another request is being prepared or too many receive requests are in flight"
						}
					}
				}
			},
			'/ffor/epoch/start': {
				post: {
					summary:
						'R: start a Variant D epoch on a channel whose peer is a settlement peer. The book is voucherAmountsMsat in slot order; settlementDeadline (D) and voucherExpiry (T_exp) are absolute heights; the fee terms are what S may charge per payment; hashChain asks for chained vouchers (uniform amounts); witnessPeers names the receipt witnesses delegated payments must arrive through. Setup runs to ACTIVE on its own; watch ffor:state or poll /ffor/epoch. Locks the whole budget of S liquidity for the epoch',
					tags: ['FFOR'],
					requestBody: bodyContent({
						channelId: 'string',
						voucherAmountsMsat: 'string[]',
						settlementDeadline: 'number',
						voucherExpiry: 'number',
						feeBaseMsat: 'number',
						feeProportionalMillionths: 'number',
						hashChain: 'boolean',
						concurrent: 'boolean',
						concurrentVersion: 'number',
						witnessPeers: 'string[]'
					}),
					responses: {
						'200': {
							description: 'The epoch record, NEGOTIATING',
							content: jsonContent({ $ref: '#/components/schemas/FforEpoch' })
						},
						'400': {
							description:
								'Invalid parameters, or FFOR_REFUSED with the reason (book bounds, peer without the feature, a live epoch)'
						},
						'404': { description: 'Channel not found' }
					}
				}
			},
			'/ffor/invoice': {
				post: {
					summary:
						"R: the fixed-amount BOLT 11 invoice for slot k, payable while R is offline: amount exactly d_k, payment hash H_k, a route hint naming S with the epoch's fee terms. Only while ACTIVE, before the settlement deadline, once per slot, in ascending order on a chained book, only after every provisioned witness has acknowledged, and never once an issuer has been provisioned on the epoch (the issuer sells the whole book)",
					tags: ['FFOR'],
					requestBody: bodyContent({
						channelId: 'string',
						k: 'number',
						description: 'string'
					}),
					responses: {
						'200': {
							description: 'bolt11, paymentHash, k, amountMsat',
							content: jsonContent({
								type: 'object',
								required: ['bolt11', 'paymentHash', 'k', 'amountMsat'],
								properties: {
									bolt11: { type: 'string' },
									paymentHash: { type: 'string' },
									k: { type: 'integer' },
									amountMsat: {
										type: 'string',
										nullable: true,
										description: 'Decimal msat'
									}
								}
							})
						},
						'400': { description: 'FFOR_REFUSED with the reason' }
					}
				}
			},
			'/ffor/epoch/close': {
				post: {
					summary:
						'R, back online: request retirement with ff_close. Verified paid slots redeem. Concurrent version 2 retains unknown slots in DRAINING until safely resolved. The epoch reads CLOSED once no voucher remains',
					tags: ['FFOR'],
					requestBody: bodyContent({ channelId: 'string' }),
					responses: {
						'200': {
							description: 'The epoch record',
							content: jsonContent({ $ref: '#/components/schemas/FforEpoch' })
						},
						'400': { description: 'FFOR_REFUSED' }
					}
				}
			},
			'/ffor/epoch/abort': {
				post: {
					summary:
						'Either side, before ACTIVE: abort the setup (reason defaults to operator)',
					tags: ['FFOR'],
					requestBody: bodyContent({
						channelId: 'string',
						reason: 'number',
						text: 'string'
					}),
					responses: {
						'200': {
							description: 'The epoch record',
							content: jsonContent({ $ref: '#/components/schemas/FforEpoch' })
						},
						'400': { description: 'FFOR_REFUSED' }
					}
				}
			},
			'/ffor/preimage': {
				post: {
					summary:
						"R: credit a voucher preimage learned outside the ack (a payer's receipt, a witness record). Recorded for the chain monitors, so the voucher is claimable on-chain from either commitment view",
					tags: ['FFOR'],
					requestBody: bodyContent({ channelId: 'string', preimage: 'string' }),
					responses: {
						'200': {
							description: 'The epoch record',
							content: jsonContent({ $ref: '#/components/schemas/FforEpoch' })
						},
						'400': { description: 'Not a preimage of this book' }
					}
				}
			},
			'/ffor/witness/provision': {
				post: {
					summary:
						'R, while ACTIVE and before exposing any invoice: provision a receipt witness (spec section 9.6). Fresh fetch and encryption keys and a mailbox id are persisted on the epoch before the manifest leaves; a refused witness is never counted. Until the witness acknowledges, /ffor/invoice refuses',
					tags: ['FFOR'],
					requestBody: bodyContent({
						channelId: 'string',
						witnessNodeId: 'string',
						retentionUntil: 'number',
						minReceipts: 'number'
					}),
					responses: {
						'200': {
							description: 'mailboxId, retentionUntil',
							content: jsonContent({
								type: 'object',
								required: ['mailboxId', 'retentionUntil'],
								properties: {
									mailboxId: { type: 'string' },
									retentionUntil: {
										type: 'integer',
										description: 'Block height'
									}
								}
							})
						},
						'400': {
							description: 'FFOR_REFUSED: the witness refused or did not answer'
						}
					}
				}
			},
			'/ffor/issuer/offer': {
				post: {
					summary:
						'R: a BOLT 12 offer for unknown payers whose invoices the issuer answers (spec section 9.7): no offer_issuer_id, one message path terminating at the issuer, optionally a unit amount and quantityMax for the slot grid. A stock payer sees an ordinary offer',
					tags: ['FFOR'],
					requestBody: bodyContent({
						issuerNodeId: 'string',
						description: 'string',
						amountMsat: 'string',
						quantityMax: 'number'
					}),
					responses: {
						'200': {
							description: 'offerId and the encoded offer',
							content: jsonContent({
								type: 'object',
								required: ['offerId', 'encoded'],
								properties: {
									offerId: { type: 'string' },
									encoded: { type: 'string', description: 'The BOLT 12 offer' }
								}
							})
						}
					}
				}
			},
			'/ffor/issuer/provision': {
				post: {
					summary:
						"R: hand the issuer its manifest for an ACTIVE epoch it already witnesses: the offer, the payment-path template (the witness hops named here, then S with the epoch's fee terms, then R), issueUntil, and R's attestation. Returns the blinded node ids the issuer confirmed it controls. Refused once R has minted a voucher invoice on the epoch. Once a manifest has been sent, accepted or not, /ffor/invoice refuses every slot",
					tags: ['FFOR'],
					requestBody: bodyContent({
						channelId: 'string',
						issuerNodeId: 'string',
						offer: 'string',
						witnessHops: 'object[]',
						issueUntil: 'number'
					}),
					responses: {
						'200': {
							description: 'mailboxId, blindedNodeIds',
							content: jsonContent({
								type: 'object',
								required: ['mailboxId', 'blindedNodeIds'],
								properties: {
									mailboxId: { type: 'string' },
									blindedNodeIds: { type: 'array', items: { type: 'string' } }
								}
							})
						},
						'400': { description: 'FFOR_REFUSED' }
					}
				}
			},
			'/ffor/sync': {
				post: {
					summary:
						'R: request the cumulative signed receipts for an ACTIVE concurrent book. Verified paid slots redeem while the remaining reservations stay live.',
					tags: ['FFOR'],
					requestBody: bodyContent({ channelId: 'string' }),
					responses: {
						'200': {
							description:
								'Current epoch view. The sync reply may arrive after this response.',
							content: jsonContent({ $ref: '#/components/schemas/FforEpoch' })
						},
						'400': { description: 'Invalid channel id or FFOR_REFUSED' },
						'404': { description: 'Channel not found' }
					}
				}
			},
			'/ffor/recover': {
				post: {
					summary:
						'R, back online: fetch every provisioned witness, credit each record that verifies, then sync a connected concurrent book without retirement (action synced), or close a baseline epoch cooperatively when S is there and ACTIVE, or force-close with every known preimage when forceCloseIfUnreachable is true and S is not. Returns what was learned and what was done. On a channel held for unproven recency after a capsule restore, a peer reestablish claim or a missing local per-commitment secret, forceCloseIfUnreachable also needs acceptStaleStateRisk: true, the acknowledgement POST /channel/forceclose asks for, since it publishes the same commitment (issue #908). So does any channel while the recovery gate is fenced or quarantined (issue #1013)',
					tags: ['FFOR'],
					requestBody: bodyContent({
						channelId: 'string',
						forceCloseIfUnreachable: 'boolean',
						// Conditionally required, only with forceCloseIfUnreachable
						// on either recency hold.
						acceptStaleStateRisk: 'boolean?'
					}),
					responses: {
						'200': {
							description:
								'action (synced | closed | force-closed | nothing), preimagesKnown, per-witness results, the epoch record',
							content: jsonContent({
								type: 'object',
								required: ['action', 'preimagesKnown', 'witnesses', 'epoch'],
								properties: {
									action: {
										type: 'string',
										enum: ['synced', 'closed', 'force-closed', 'nothing']
									},
									preimagesKnown: {
										type: 'array',
										items: { type: 'integer' },
										description: 'Slot indices k'
									},
									witnesses: {
										type: 'array',
										items: {
											type: 'object',
											required: [
												'witnessNodeId',
												'ok',
												'error',
												'credited',
												'records'
											],
											properties: {
												witnessNodeId: { type: 'string' },
												ok: { type: 'boolean' },
												error: { type: 'string', nullable: true },
												credited: { type: 'integer' },
												records: {
													type: 'array',
													items: {
														type: 'object',
														required: ['k', 'unbarriered', 'verified'],
														properties: {
															k: { type: 'integer' },
															unbarriered: { type: 'boolean' },
															verified: { type: 'boolean' },
															reason: { type: 'string' }
														}
													}
												}
											}
										}
									},
									epoch: { $ref: '#/components/schemas/FforEpoch' }
								}
							})
						},
						'400': {
							description:
								'INVALID_PARAMS: forceCloseIfUnreachable on a recency-held channel without acceptStaleStateRisk: true'
						},
						'500': {
							description:
								'FORCE_CLOSE_FAILED: forceCloseIfUnreachable reached the engine and it refused the force close, as on /channel/forceclose'
						}
					}
				}
			},
			'/ffor/enforce': {
				post: {
					summary:
						'R: force-close the channel carrying every known preimage; each settled voucher claims through its setup-time HTLC-success signature. The remedy when S will not answer ff_close or contradicted the epoch. A channel held for unproven recency after a capsule restore, a peer reestablish claim or a missing local per-commitment secret needs acceptStaleStateRisk: true, the acknowledgement POST /channel/forceclose asks for: its recency cannot be proven, and if the peer holds a newer state the broadcast is revoked and the whole channel balance goes to the justice path (issue #908). So does any channel while the recovery gate is fenced or quarantined (issue #1013)',
					tags: ['FFOR'],
					requestBody: bodyContent({
						channelId: 'string',
						// Conditionally required, and only for a capsule-restored
						// or reestablish-held channel, as /channel/forceclose declares it.
						acceptStaleStateRisk: 'boolean?'
					}),
					responses: {
						'200': {
							description: 'commitmentTxid, preimagesKnown',
							content: jsonContent({
								type: 'object',
								required: ['preimagesKnown'],
								properties: {
									commitmentTxid: { type: 'string' },
									preimagesKnown: {
										type: 'integer',
										description: 'How many preimages the close carries'
									}
								}
							})
						},
						'400': {
							description:
								'INVALID_PARAMS: a recency-held channel without acceptStaleStateRisk: true'
						},
						'500': {
							description:
								'FORCE_CLOSE_FAILED: the engine refused the force close, as on /channel/forceclose'
						}
					}
				}
			},
			'/ffor/witness/status': {
				get: {
					summary:
						'The receipt witness this node runs (BEIGNET_FFOR_WITNESS): every mailbox with its state, slots, records and retention',
					tags: ['FFOR'],
					responses: {
						'200': {
							description: 'enabled and mailboxes',
							content: jsonContent({
								type: 'object',
								required: ['enabled', 'mailboxes'],
								properties: {
									enabled: { type: 'boolean' },
									mailboxes: {
										type: 'array',
										items: {
											type: 'object',
											required: [
												'mailboxId',
												'state',
												'slots',
												'records',
												'retentionUntil',
												'provisionedAt'
											],
											properties: {
												mailboxId: { type: 'string' },
												state: {
													type: 'string',
													enum: ['PROVISIONED', 'CLOSED', 'EXPIRED']
												},
												slots: { type: 'integer' },
												records: { type: 'integer' },
												retentionUntil: {
													type: 'integer',
													description: 'Block height'
												},
												provisionedAt: {
													type: 'integer',
													description: 'Unix ms'
												}
											}
										}
									}
								}
							})
						}
					}
				}
			},
			'/ffor/witness/close': {
				post: {
					summary:
						'R, once ff_close_ack is in or the channel is closed on-chain: send ff_witness_close (spec section 9.6.6) with the settled bitmap to every acknowledged witness. The witness stops recording and its issuer stops issuing; records stay fetchable until retention_until, and the reservation is held until then too. Advisory: a witness that does not answer reads ok false',
					tags: ['FFOR'],
					requestBody: bodyContent({ channelId: 'string' }),
					responses: {
						'200': {
							description: 'Array of { witnessNodeId, ok, held }',
							content: jsonContent({
								type: 'array',
								items: {
									type: 'object',
									required: ['witnessNodeId', 'ok', 'held'],
									properties: {
										witnessNodeId: { type: 'string' },
										ok: { type: 'boolean' },
										held: { type: 'integer' }
									}
								}
							})
						},
						'400': {
							description:
								'INVALID_PARAMS: channelId missing or malformed. FFOR_REFUSED: no ff_close_ack yet on a channel still open'
						},
						'404': { description: 'No channel, or no epoch of ours on it' }
					}
				}
			},
			'/ffor/issuer/status': {
				get: {
					summary:
						'The BOLT 12 issuer this node runs (BEIGNET_FFOR_ISSUER): every manifest with its offer id, state, issued slots and issue_until',
					tags: ['FFOR'],
					responses: {
						'200': {
							description: 'enabled and manifests',
							content: jsonContent({
								type: 'object',
								required: ['enabled', 'manifests'],
								properties: {
									enabled: { type: 'boolean' },
									manifests: {
										type: 'array',
										items: {
											type: 'object',
											required: [
												'mailboxId',
												'offerId',
												'state',
												'slots',
												'issued',
												'issueUntil'
											],
											properties: {
												mailboxId: { type: 'string' },
												offerId: { type: 'string' },
												state: { type: 'string', enum: ['ISSUING', 'RETIRED'] },
												slots: { type: 'integer' },
												issued: {
													type: 'array',
													items: { type: 'integer' },
													description: 'Issued slot indices k'
												},
												issueUntil: {
													type: 'integer',
													description: 'Block height'
												}
											}
										}
									}
								}
							})
						}
					}
				}
			},
			'/ffor/issuer/issued': {
				get: {
					summary:
						"R: ask the issuer this node provisioned for the epoch which slots it issued, to whom and when (ff_issuer_status, spec section 9.7.7), so an issued-but-unpaid slot reads apart from a never-issued one. /ffor/issuer/status is this node's own issuer",
					tags: ['FFOR'],
					parameters: [
						{
							name: 'channelId',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						},
						{
							name: 'issuerNodeId',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description:
								'numSlots, issued (the issued bitmap, hex), slots [{ k, payerId, metadataHash, issuedUnixTime }]',
							content: jsonContent({
								type: 'object',
								required: ['numSlots', 'issued', 'slots'],
								properties: {
									numSlots: { type: 'integer' },
									issued: { type: 'string' },
									slots: {
										type: 'array',
										items: {
											type: 'object',
											required: [
												'k',
												'payerId',
												'metadataHash',
												'issuedUnixTime'
											],
											properties: {
												k: { type: 'integer' },
												payerId: { type: 'string' },
												metadataHash: { type: 'string' },
												issuedUnixTime: { type: 'integer' }
											}
										}
									}
								}
							})
						},
						'400': {
							description:
								'INVALID_PARAMS: channelId or issuerNodeId missing or malformed. FFOR_REFUSED: no provision for that issuer, it did not answer, or it refused'
						},
						'404': { description: 'CHANNEL_NOT_FOUND' }
					}
				}
			},
			'/recovery/status': {
				get: {
					summary:
						'Recovery Protocol status: the configured mode and guardian set, the daemon state (disabled/running/restore-required/restoring/restart-required/fenced), the node view (startup gate, durability, last durable sequence, per-channel recovery status), and the Recovery Capsules storage peers returned this session. A 404 means the daemon predates the feature; a 200 with state "disabled" means supported but off',
					tags: ['Node'],
					responses: {
						'200': {
							description:
								'Mode, profile, guardians, daemon state, node recovery status (null when off, restore-pending or restart-required), retrieved capsule candidates with the best head and the guardian locators that capsule names (credentials redacted; reported, never adopted over the configured set), and restore progress when one is pending or running. In peer-storage mode node.heldReestablish lists peers whose channel_reestablish for a channel this node has no record of is being held rather than answered: each entry carries the expiresAt by which a capsule must be applied, after which the peer is told the channel is unknown and force-closes. A channel restored from a capsule carries node.channels[].restoreRecencyUnproven for as long as it exists: a capsule is best-effort recency and a compatible channel_reestablish does not prove otherwise, so the daemon will never force-close that channel on its own initiative (a peer error and the timeout backstops are held, and the channel asks its peer to close instead). Such a channel also takes no new HTLCs, since its on-chain HTLC deadline backstops can never fire, though existing ones still settle; a cooperative close is refused in both directions too, since a mutual close pays out restored balances that cannot be proven current. The exits are the peer closing, or the operator acknowledging the risk with acceptStaleStateRisk: true on /channel/close (covers the whole negotiation) or /channel/forceclose. A channel whose peer claimed at channel_reestablish that its state is behind without showing the per-commitment secret that would prove it carries node.channels[].reestablishRecencyUnproven and reports status reestablish_recency_unproven: it is ERRORED under the same hold (no automatic close, no new HTLCs, the peer asked to close on every reconnect) with the same exits, the peer closing or /channel/forceclose with acceptStaleStateRisk: true. A channel whose own channel_reestablish could not be built, because the shachain store on this node holds no per-commitment secret at the index its revocation counter names, carries node.channels[].reestablishSecretMissing and reports status reestablish_secret_missing: a local storage fault, held exactly the same way with the same exits, and permanently, since the store cannot recover the secret. It is announced when it happens as node:error REESTABLISH_SECRET_MISSING. Any channel, including one never restored from a capsule, carries node.channels[].restoreRevokedRisk and reports local_data_loss once its peer has shown, in channel_reestablish, that it already holds the revocation for the stored commitment: the risk has become a certainty, so /channel/forceclose refuses it with FORCE_CLOSE_REVOKED regardless of acceptStaleStateRisk, and a cooperative close is refused too. These channels take no new HTLCs and are offered to no router; the flag clears by itself once the retransmission from that peer levels the row and this node revokes the flagged commitment. autoApply reports the automatic capsule application (peer-storage mode, BEIGNET_RECOVERY_AUTO_APPLY): enabled, phase (idle, settling, applying, applied, refused), settleUntil while settling, and lastReason after a refusal, which is the same refusal the manual route would have made. node.barrierLatency (quorum mode) is what the durability barrier has cost so far: waits that parked a message and were released by a guardian receipt, waits refused, and the last, mean, median, 95th percentile and maximum wait in milliseconds over the most recent 256 released waits, so the cost of the barrier is a measurement on this node rather than a guess',
							content: jsonContent({
								type: 'object',
								required: [
									'mode',
									'profile',
									'generation',
									'configuredSetStale',
									'rotation',
									'guardians',
									'state',
									'node',
									'capsules',
									'autoApply'
								],
								properties: {
									mode: {
										type: 'string',
										enum: ['off', 'peer-storage', 'async-remote', 'quorum']
									},
									profile: { type: 'string', nullable: true },
									generation: { type: 'string', description: 'Decimal' },
									configuredSetStale: { type: 'boolean' },
									rotation: {
										type: 'object',
										properties: {
											inProgress: { type: 'boolean' },
											pending: { type: 'boolean' },
											retirePending: { type: 'boolean' },
											lastEvent: { type: 'object', nullable: true },
											followed: { type: 'object', nullable: true }
										}
									},
									guardians: {
										type: 'array',
										items: { $ref: '#/components/schemas/GuardianLocator' }
									},
									state: {
										type: 'string',
										enum: [
											'disabled',
											'running',
											'restore-required',
											'restoring',
											'restart-required',
											'fenced'
										]
									},
									node: {
										type: 'object',
										nullable: true,
										description: 'Set while state is running or fenced',
										properties: {
											gate: { type: 'string' },
											durability: {
												type: 'string',
												enum: ['local', 'async-remote', 'quorum']
											},
											startupRepairPending: { type: 'boolean' },
											lastDurableSequence: {
												type: 'string',
												description: 'Decimal'
											},
											awaitingDurabilityCount: { type: 'integer' },
											fenced: { type: 'boolean' },
											backfillLost: { type: 'boolean' },
											barrierLatency: { type: 'object', nullable: true },
											channels: { type: 'array', items: { type: 'object' } },
											heldReestablish: {
												type: 'array',
												items: {
													type: 'object',
													properties: {
														peer: { type: 'string' },
														channelId: { type: 'string' },
														expiresAt: { type: 'integer' }
													}
												}
											}
										}
									},
									capsules: {
										type: 'object',
										properties: {
											candidates: { type: 'integer' },
											best: { type: 'object', nullable: true }
										}
									},
									restore: {
										type: 'object',
										properties: {
											inProgress: { type: 'boolean' },
											lastEvent: { type: 'object' }
										}
									},
									autoApply: {
										type: 'object',
										properties: {
											enabled: { type: 'boolean' },
											phase: {
												type: 'string',
												enum: [
													'idle',
													'settling',
													'applying',
													'applied',
													'refused'
												]
											},
											settleUntil: { type: 'integer', nullable: true },
											lastReason: { type: 'string', nullable: true },
											refusal: {
												type: 'object',
												description:
													'Present only when the automatic apply was refused for the asset channels the capsule holds, and until a restore is installed. The capsule still waits: POST /recovery/restore-capsule with omitAssetChannels restores without the channels listed',
												properties: {
													code: {
														type: 'string',
														enum: [
															'ASSET_RESTORE_REFUSED',
															'ASSET_PROVIDER_REQUIRED'
														]
													},
													assetChannels: {
														type: 'array',
														items: {
															type: 'object',
															properties: {
																channelId: { type: 'string' },
																peerPubkey: { type: 'string' },
																capacitySats: { type: 'integer' }
															}
														}
													}
												}
											},
											skippedAssetChannels: {
												type: 'array',
												description:
													'Present only after an automatic apply at Tier 1 that skipped asset entries of the backup: the entries skipped, which were not recovered',
												items: {
													type: 'object',
													properties: {
														channelId: { type: 'string' },
														peerPubkey: { type: 'string' },
														capacitySats: { type: 'integer' }
													}
												}
											}
										}
									}
								}
							})
						}
					}
				}
			},
			'/recovery/restore': {
				post: {
					summary:
						'Restore this node from its guardian replicas and start it on the restored state (channels RESUME instead of force-closing). Only valid while the daemon is restore-pending: a fresh database whose recovery namespace the guardian set holds. The epoch takeover permanently fences any still-running previous writer, so confirm must be true. Progress streams over SSE as recovery:restore-progress; crash-safe and re-runnable',
					tags: ['Node'],
					requestBody: bodyContent({ confirm: 'boolean' }),
					responses: {
						'200': {
							description:
								'Restore report: exact (wire-safety proven), frames applied, guardians repaired, and the acquired writer epoch',
							content: jsonContent({
								type: 'object',
								required: [
									'exact',
									'framesApplied',
									'guardiansRepaired',
									'epoch'
								],
								properties: {
									exact: { type: 'boolean' },
									framesApplied: { type: 'integer' },
									guardiansRepaired: { type: 'integer' },
									epoch: { type: 'string', description: 'Decimal' }
								}
							})
						},
						'400': {
							description:
								'Missing confirm, or the target storage is unsupported'
						},
						'404': {
							description: 'The guardian set does not know this namespace'
						},
						'409': {
							description:
								'Not restore-pending, a restore is already running, or conflicting guardian artifacts (outside the crash-fault model)'
						},
						'502': {
							description: 'No verifiable head among the guardian answers'
						},
						'503': {
							description:
								'No guardian quorum reachable, or the epoch CAS retries were exhausted; retry when the set is reachable'
						}
					}
				}
			},
			'/recovery/restore-capsule': {
				post: {
					summary:
						'Peer-storage mode: restore this node from the Recovery Capsules storage peers returned this session (connect to the peers the node had channels with first; GET /recovery/status lists the candidates). Tier 2 (inline journal validates) installs the exact state into a fresh database, tears the node down and holds the daemon in the restart-required state: restart it to resume the channels; the previous database is kept beside it. Tier 1 (SCB only) recovers the channels on the live node like POST /restore/scb. Local durability has no fencing, so confirm must be true. With BEIGNET_RECOVERY_AUTO_APPLY the daemon runs this restore itself on a boot whose database is empty, once the storage peers have answered, and rebuilds the node in-process instead of holding for a restart; this route stays the manual path and is still answered after an automatic refusal. A capsule that names guardians is refused unless unfenced is true: the labelled escape hatch for a guardian set that is gone, which cannot fence the previous writer (it keeps acting on the channels if it still runs) and never applies to a quorum-durability journal',
					tags: ['Node'],
					requestBody: bodyContent({
						confirm: 'boolean',
						unfenced: 'boolean?',
						omitAssetChannels: 'boolean?'
					}),
					responses: {
						'200': {
							description:
								'Restore report: tier, channel count, frames applied, the restored head and the newest head seen, rejected candidates, whether a restart is required, and, after an unfenced restore, the guardians the capsule named under unfenced (Tier 1 adds the recovering and skipped channel lists)',
							content: jsonContent({
								type: 'object',
								required: [
									'tier',
									'channelCount',
									'framesApplied',
									'rejectedCandidates',
									'head',
									'newestSeenHead',
									'restartRequired'
								],
								properties: {
									tier: { type: 'integer', enum: [1, 2] },
									channelCount: { type: 'integer' },
									framesApplied: { type: 'integer' },
									rejectedCandidates: { type: 'integer' },
									head: { $ref: '#/components/schemas/CapsuleHead' },
									newestSeenHead: { $ref: '#/components/schemas/CapsuleHead' },
									restartRequired: {
										type: 'boolean',
										description: 'true on Tier 2'
									},
									recovering: {
										type: 'array',
										items: { type: 'string' },
										description: 'Tier 1'
									},
									skipped: {
										type: 'array',
										description: 'Tier 1',
										items: {
											type: 'object',
											properties: {
												channelId: { type: 'string' },
												reason: { type: 'string' }
											}
										}
									},
									unfenced: {
										type: 'object',
										properties: {
											guardians: { type: 'array', items: { type: 'object' } }
										}
									},
									skippedAssetChannels: {
										type: 'array',
										description:
											'Tier 1 without omitAssetChannels: the asset entries of the backup that the recovery skipped, each also in skipped with its reason. Present only when there was one',
										items: {
											type: 'object',
											properties: {
												channelId: { type: 'string' },
												peerPubkey: { type: 'string' },
												capacitySats: { type: 'integer' }
											}
										}
									},
									omittedAssetChannels: {
										type: 'array',
										description:
											'With omitAssetChannels: the asset channels the capsule held, which were left out of the restore. Present only when there was one',
										items: {
											type: 'object',
											required: ['channelId', 'peerPubkey', 'capacitySats'],
											properties: {
												channelId: { type: 'string' },
												peerPubkey: { type: 'string' },
												capacitySats: { type: 'integer' }
											}
										}
									},
									unresolvedPayments: {
										type: 'array',
										description:
											'With omitAssetChannels: the payment hashes of the payments that were in flight on a channel left out. Each stays PENDING and carries `unresolved` on its row. Present only when there was one',
										items: { type: 'string' }
									}
								}
							})
						},
						'400': {
							description: 'Missing confirm, or unfenced is not a boolean'
						},
						'404': {
							description: 'No storage peer has returned a capsule this session'
						},
						'409': {
							description:
								'Not in peer-storage mode, a restore is already running, this database already holds state a restore would discard, no candidate validates, the best capsule names a guardian set and unfenced is not set (CAPSULE_RESTORE_GUARDIAN_BACKED: that state restores through the guardians with fencing; restart in the guardian mode with the locators under capsules.best.guardians, or the capsule-guardians handoff when they need credentials), or it carries a quorum-durability journal, which no unfenced restore can boot (CAPSULE_RESTORE_QUORUM_NAMESPACE)'
						},
						'500': {
							description:
								'The restored database could not be written or swapped in (an operational fault, not a candidate defect)'
						}
					}
				}
			},
			'/recovery/capsule-guardians': {
				post: {
					summary:
						'The guardian set the best retrieved Recovery Capsule names, INCLUDING transport credentials, as config entries for recoveryGuardians. The status route redacts credentials because it is readonly; this admin handoff is how a seed restore whose guardians require authentication gets them back. Nothing is adopted or persisted; confirm must be true',
					tags: ['Node'],
					requestBody: bodyContent({ confirm: 'boolean' }),
					responses: {
						'200': {
							description:
								'The peer the capsule came from, its head, the full descriptors, and config-file ready entries (guardianId, url, auth when present)',
							content: jsonContent({
								type: 'object',
								required: ['fromPeer', 'head', 'guardians', 'entries'],
								properties: {
									fromPeer: { type: 'string' },
									head: { $ref: '#/components/schemas/CapsuleHead' },
									guardians: {
										type: 'array',
										items: {
											type: 'object',
											required: ['guardianId', 'transports'],
											properties: {
												guardianId: { type: 'string' },
												transports: {
													type: 'array',
													items: {
														type: 'object',
														properties: {
															type: {
																type: 'string',
																enum: [
																	'onion-http',
																	'https',
																	'local-http',
																	'bolt8'
																]
															},
															url: { type: 'string' }
														}
													}
												},
												auth: { type: 'object' }
											}
										}
									},
									entries: {
										type: 'array',
										items: {
											type: 'object',
											required: ['guardianId', 'url'],
											properties: {
												guardianId: { type: 'string' },
												url: { type: 'string' },
												auth: {
													type: 'object',
													description:
														'{ type: bearer, token }, { type: macaroon, macaroon } or { type: tor-v3-client-auth, privateKey }'
												}
											}
										}
									}
								}
							})
						},
						'400': { description: 'Missing confirm' },
						'404': {
							description: 'No storage peer has returned a capsule this session'
						}
					}
				}
			},
			'/guardian/status': {
				get: {
					summary:
						"The reference guardian this node serves to OTHER beignet nodes over bolt8 sessions (docs/RECOVERY-GUARDIAN-WIRE.md 2.7): serving false when hosting is off, and also while hosting is on but the Lightning listener guardians dial is not bound, when listenError (a ListenerProblem) says why (issue #861); whenever hosting is on, the guardian id, whether a bearer token is required, open sessions, requests retained in flight, every served set (id, members, namespaces, bytes stored and on disk, registeredAt), the bytes stored across sets, and the limits (per-record ciphertext, bytes per set, namespaces per set, bytes per namespace, sets). Independent of this node's own recovery mode",
					tags: ['Node'],
					responses: {
						'200': {
							description:
								'{ serving } plus the host status whenever hosting is on, and listenError while the Lightning listener is not bound. Quotas refuse rather than delete, so a set at its byte limit still answers reads',
							content: jsonContent({
								type: 'object',
								required: ['serving'],
								properties: {
									serving: { type: 'boolean' },
									guardianId: { type: 'string' },
									authRequired: { type: 'boolean' },
									sessions: { type: 'integer' },
									inFlight: { type: 'integer' },
									totalBytes: { type: 'integer' },
									sets: {
										type: 'array',
										items: {
											type: 'object',
											properties: {
												setId: { type: 'string' },
												members: { type: 'array', items: { type: 'string' } },
												namespaces: { type: 'integer' },
												bytes: { type: 'integer' },
												diskBytes: { type: 'integer' },
												registeredAt: { type: 'integer' }
											}
										}
									},
									limits: {
										type: 'object',
										properties: {
											maxCiphertextBytes: { type: 'integer' },
											maxBytesPerSet: { type: 'integer' },
											maxNamespacesPerSet: { type: 'integer' },
											maxBytesPerNamespace: { type: 'integer' },
											maxSets: { type: 'integer' }
										}
									},
									listenError: { $ref: '#/components/schemas/ListenerProblem' }
								}
							})
						}
					}
				}
			},
			'/recovery/rotate-guardians': {
				post: {
					summary:
						"Rotate this wallet's guardian set (docs/RECOVERY-GUARDIAN-WIRE.md 5.9): one member or all three, on a confirmed writer, with the channels running throughout. Registers the namespace with the incoming set under the current lease at the next generation, backfills the retained journal until a quorum of the incoming set holds the tip, switches in one transaction, then retires the outgoing set (ROTATE_SET). The env keeps naming the outgoing set until it is updated; the journal's set is in force and GET /recovery/status reports configuredSetStale. confirm must be true: the outgoing set is retired for good, and a previous device still running on it freezes the moment it sees the new generation",
					tags: ['Node'],
					requestBody: bodyContent({
						guardians: 'string[]',
						confirm: 'boolean'
					}),
					responses: {
						'200': {
							description:
								'generation, the new guardians, and how many outgoing guardians accepted the retirement (0 means it is retried in the background)',
							content: jsonContent({
								type: 'object',
								required: ['generation', 'guardians', 'retired'],
								properties: {
									generation: { type: 'string', description: 'Decimal' },
									guardians: {
										type: 'array',
										items: { $ref: '#/components/schemas/GuardianLocator' }
									},
									retired: { type: 'integer' }
								}
							})
						},
						'400': {
							description: 'Missing confirm, not three entries, or the same set'
						},
						'409': {
							description:
								'ROTATION_IN_PROGRESS or ROTATION_UNAVAILABLE (not a guardian mode, gate not confirmed, fenced, no lease, or a wallet with no journal entries whose guardians hold records in the namespace: its journal was lost, so restore instead of rotating)'
						},
						'503': {
							description:
								'ROTATION_NO_QUORUM or ROTATION_NOT_CATCHING_UP: the incoming set did not register or did not reach the tip, or, on a wallet with no journal entries, too few members of either set confirmed the namespace is empty or its first entry landed during that check; retry'
						}
					}
				}
			},
			'/recovery/resolve-guardian': {
				post: {
					summary:
						"Resolve a beignet node's ordinary Lightning URI (<node id>@host:port) to a guardian entry by opening a bolt8 session and asking INFO: the guardian id, the canonical bolt8 URL, the ready-to-pin entry <guardianId>@bolt8://<node id>@host:port, the sets the host already serves and its ciphertext limit. Adopts and persists nothing: pinning a set is the operator's explicit action, and the set is immutable once a namespace is registered under it (wire 5.9)",
					tags: ['Node'],
					requestBody: bodyContent({ uri: 'string' }),
					responses: {
						'200': {
							description:
								'guardianId, url, entry, guardianSetIds, maxCiphertextBytes',
							content: jsonContent({
								type: 'object',
								required: [
									'guardianId',
									'url',
									'entry',
									'guardianSetIds',
									'maxCiphertextBytes'
								],
								properties: {
									guardianId: { type: 'string' },
									url: { type: 'string', description: 'bolt8:// URL' },
									entry: { type: 'string', description: '<guardianId>@<url>' },
									guardianSetIds: { type: 'array', items: { type: 'string' } },
									maxCiphertextBytes: { type: 'integer' }
								}
							})
						},
						'400': { description: 'Not a <node id>@host:port URI' },
						'502': {
							description:
								'No guardian answered at that address (GUARDIAN_UNREACHABLE): the node is down, does not serve, or requires a token'
						}
					}
				}
			},
			'/send': {
				post: {
					summary: 'Send on-chain Bitcoin',
					tags: ['Node'],
					requestBody: bodyContent({
						address: 'string',
						amountSats: 'number',
						satsPerVbyte: 'number?'
					}),
					responses: {
						'200': {
							description: 'Transaction info',
							content: jsonContent({ $ref: '#/components/schemas/TxInfo' })
						},
						'403': {
							description:
								'SPENDING_LIMIT_EXCEEDED: amount + fee over maxPaymentSats or dailySpendLimitSats'
						},
						'409': {
							description:
								'SPONSOR_COINS_RESERVED: what is free does not pay for it, and with the coins kept for claims on the chain it would'
						}
					}
				}
			},
			'/tx/quote': {
				post: {
					summary:
						'Quote what an on-chain send will cost, from the same coin selection a send runs, without building or staging one',
					description:
						'The figures hold for the UTXO set as it stands: a confirmation, a freeze or another spend changes them. A quote reserves nothing.',
					tags: ['Node'],
					requestBody: {
						content: jsonContent({
							type: 'object',
							properties: {
								address: {
									type: 'string',
									description:
										"Destination. Omitted prices an output of the wallet's own address type, or a channel funding output with channelFunding"
								},
								amountSats: {
									type: 'integer',
									minimum: 1,
									description: 'Required unless max is true'
								},
								satsPerVbyte: {
									type: 'number',
									minimum: 0,
									exclusiveMinimum: true,
									description: "Defaults to the wallet's normal fee estimate"
								},
								max: {
									type: 'boolean',
									description:
										'Price a sweep of the whole spendable balance and report maxSendSats'
								},
								channelFunding: {
									type: 'boolean',
									description:
										'With no address, price a P2WSH channel funding output'
								}
							}
						})
					},
					responses: {
						'200': {
							description: 'On-chain quote',
							content: jsonContent({
								type: 'object',
								required: [
									'satsPerVbyte',
									'feeSats',
									'vsize',
									'maxSatsPerVbyte'
								],
								properties: {
									satsPerVbyte: {
										type: 'number',
										description: 'The rate the quote was made at'
									},
									feeSats: { type: 'number' },
									vsize: { type: 'number' },
									maxSendSats: {
										type: 'number',
										description:
											'max only: the amount sendable once the fee is taken out'
									},
									keptSats: {
										type: 'integer',
										description:
											'max only: what stays in the wallet for claims on the chain. Present only where something does'
									},
									maxSatsPerVbyte: {
										type: 'number',
										description:
											'The highest rate this transaction can pay without the fee taking half the balance'
									}
								}
							})
						},
						'400': {
							description:
								'INVALID_PARAMS: amountSats missing or not a positive whole number without max, or satsPerVbyte not a positive number'
						},
						'409': {
							description:
								'SPONSOR_COINS_RESERVED: what is free does not pay for it, and with the coins kept for claims on the chain it would'
						},
						'500': {
							description:
								'SEND_FAILED: no spendable UTXOs, no change address, or the balance cannot fund the transaction'
						}
					}
				}
			},
			'/send-max': {
				post: {
					summary:
						'Sweep the entire spendable on-chain balance to one address (amount = balance minus fee)',
					tags: ['Node'],
					requestBody: bodyContent({
						address: 'string',
						satsPerVbyte: 'number?'
					}),
					responses: {
						'200': {
							description: 'Transaction info, and what stayed behind',
							content: jsonContent({
								type: 'object',
								properties: {
									txid: { type: 'string' },
									hex: { type: 'string' },
									keptSats: {
										type: 'integer',
										description:
											'What stayed in the wallet for claims on the chain. Present only where something did'
									}
								}
							})
						},
						'400': { description: 'Invalid address/fee rate or no UTXOs' },
						'403': {
							description:
								'SPENDING_LIMIT_EXCEEDED: the whole sweep over maxPaymentSats or dailySpendLimitSats'
						},
						'409': {
							description:
								'SPONSOR_COINS_RESERVED: the wallet has nothing but coins kept for claims on the chain'
						}
					}
				}
			},
			'/onchain/sweep/prepare': {
				post: {
					summary:
						'Prepare and persist one reviewed sweep without broadcasting',
					tags: ['Node'],
					requestBody: {
						content: jsonContent({
							type: 'object',
							required: [
								'requestId',
								'address',
								'satsPerVbyte',
								'inputOutpoints',
								'debitSats',
								'maxFeeSats'
							],
							properties: {
								requestId: {
									type: 'string',
									pattern: '^[a-zA-Z0-9_-]{8,128}$'
								},
								address: { type: 'string' },
								satsPerVbyte: {
									type: 'number',
									minimum: 0,
									exclusiveMinimum: true
								},
								debitSats: { type: 'integer', minimum: 1 },
								maxFeeSats: { type: 'integer', minimum: 0 },
								inputOutpoints: {
									type: 'array',
									minItems: 1,
									items: {
										type: 'object',
										required: ['txid', 'vout'],
										properties: {
											txid: { type: 'string' },
											vout: { type: 'integer', minimum: 0 }
										}
									}
								}
							}
						})
					},
					responses: {
						'200': {
							description:
								'Durable preparation, also returned for an identical requestId',
							content: jsonContent({
								$ref: '#/components/schemas/OnchainSweepInfo'
							})
						},
						'409': {
							description:
								'Conflicting request, unavailable inputs or expired review'
						},
						'503': {
							description: 'Sweep journal or reservation could not be persisted'
						}
					}
				}
			},
			'/onchain/sweep/submit': {
				post: {
					summary: 'Submit or rebroadcast exactly the saved sweep transaction',
					tags: ['Node'],
					requestBody: bodyContent({ requestId: 'string' }),
					responses: {
						'200': {
							description:
								'Durable sweep status. Submitted does not imply confirmation or broadcast acceptance.',
							content: jsonContent({
								$ref: '#/components/schemas/OnchainSweepInfo'
							})
						},
						'409': {
							description: 'Sweep is not prepared or its inputs are unavailable'
						},
						'403': { description: 'Spend limit refused the first submission' }
					}
				}
			},
			'/onchain/sweep/cancel': {
				post: {
					summary: 'Cancel a sweep only before any broadcast attempt',
					tags: ['Node'],
					requestBody: bodyContent({ requestId: 'string' }),
					responses: {
						'200': {
							description: 'Cancelled sweep and released owned reservations',
							content: jsonContent({
								$ref: '#/components/schemas/OnchainSweepInfo'
							})
						},
						'409': { description: 'A submitted sweep cannot be cancelled' }
					}
				}
			},
			'/onchain/sweep': {
				get: {
					summary: 'Read a durable sweep without signed hex',
					tags: ['Node'],
					parameters: [
						{
							name: 'requestId',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description: 'Sweep status',
							content: jsonContent({
								$ref: '#/components/schemas/OnchainSweepInfo'
							})
						},
						'404': { description: 'Unknown requestId' }
					}
				}
			},
			'/tx/bump-fee': {
				post: {
					summary:
						'Replace an unconfirmed RBF-signalling wallet transaction with a higher-fee version (BIP 125)',
					tags: ['Node'],
					requestBody: bodyContent({
						txid: 'string',
						satsPerVbyte: 'number'
					}),
					responses: {
						'200': {
							description: 'Boost result',
							content: jsonContent({ $ref: '#/components/schemas/BoostResult' })
						},
						'400': { description: 'Invalid params' },
						'409': {
							description:
								'NOT_BOOSTABLE (unknown/confirmed/non-RBF tx; try /tx/boost for CPFP)'
						}
					}
				}
			},
			'/tx/boost': {
				post: {
					summary:
						'Fee-bump an unconfirmed wallet transaction: RBF when possible, otherwise CPFP',
					tags: ['Node'],
					requestBody: bodyContent({
						txid: 'string',
						satsPerVbyte: 'number?'
					}),
					responses: {
						'200': {
							description: 'Boost result',
							content: jsonContent({ $ref: '#/components/schemas/BoostResult' })
						},
						'400': { description: 'Invalid params' },
						'409': { description: 'NOT_BOOSTABLE' }
					}
				}
			},
			'/transactions/boostable': {
				get: {
					summary:
						'List unconfirmed wallet transactions eligible for RBF and/or CPFP fee bumping',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Boostable transactions by method',
							content: jsonContent({
								$ref: '#/components/schemas/BoostableTransactions'
							})
						}
					}
				}
			},
			'/consolidate': {
				post: {
					summary:
						'Merge all spendable UTXOs into a single output at a fresh wallet address (send-max-to-self)',
					tags: ['Node'],
					requestBody: bodyContent({ satsPerVbyte: 'number?' }),
					responses: {
						'200': {
							description: 'Consolidation result',
							content: jsonContent({
								$ref: '#/components/schemas/ConsolidateResult'
							})
						},
						'400': { description: 'Invalid params' },
						'409': {
							description: 'NOTHING_TO_CONSOLIDATE (fewer than 2 UTXOs)'
						}
					}
				}
			},
			'/psbt/build': {
				post: {
					summary:
						'Build an UNSIGNED PSBT for an external signer (hardware wallet); includes bip32 derivation metadata, nothing is signed or broadcast',
					tags: ['Node'],
					requestBody: bodyContent({
						outputs: 'array',
						satsPerVbyte: 'number?'
					}),
					responses: {
						'200': {
							description:
								'Unsigned PSBT (base64) with fee, vsize estimate and input/output summary',
							content: jsonContent({
								type: 'object',
								required: [
									'psbtBase64',
									'feeSats',
									'vsizeEstimate',
									'satsPerVbyte',
									'inputs',
									'outputs'
								],
								properties: {
									psbtBase64: { type: 'string' },
									feeSats: { type: 'integer' },
									vsizeEstimate: { type: 'integer' },
									satsPerVbyte: { type: 'number' },
									inputs: {
										type: 'array',
										items: {
											type: 'object',
											properties: {
												txid: { type: 'string' },
												vout: { type: 'integer' },
												address: { type: 'string' },
												valueSats: { type: 'integer' },
												path: { type: 'string' }
											}
										}
									},
									outputs: {
										type: 'array',
										items: {
											type: 'object',
											properties: {
												address: {
													type: 'string',
													description: 'Absent for a non-address output'
												},
												valueSats: { type: 'integer' }
											}
										}
									}
								}
							})
						},
						'400': { description: 'Invalid outputs/fee rate or no UTXOs' }
					}
				}
			},
			'/psbt/import-signed': {
				post: {
					summary:
						'Validate and finalize an externally signed PSBT; returns { txid, txHex } WITHOUT broadcasting. The node remembers only its 50 most recent builds, in memory; for an older build or one from before a restart, pass unsignedPsbtBase64 (the PSBT /psbt/build returned)',
					tags: ['Node'],
					requestBody: bodyContent({
						psbtBase64: 'string',
						unsignedPsbtBase64: 'string?'
					}),
					responses: {
						'200': {
							description: 'Finalized transaction (not broadcast)',
							content: jsonContent({
								type: 'object',
								required: ['txid', 'txHex'],
								properties: {
									txid: { type: 'string' },
									txHex: { type: 'string' }
								}
							})
						},
						'400': {
							description:
								'PSBT_IMPORT_FAILED (missing/invalid signatures, an input already finalized, or inputs/outputs that differ from unsignedPsbtBase64 or, without it, from every PSBT this node remembers building)'
						}
					}
				}
			},
			'/psbt/combine': {
				post: {
					summary:
						'Combine partially signed copies of the same PSBT (multi-party signing)',
					tags: ['Node'],
					requestBody: bodyContent({ psbts: 'array' }),
					responses: {
						'200': {
							description: 'Combined PSBT (base64)',
							content: jsonContent({
								type: 'object',
								required: ['psbtBase64'],
								properties: { psbtBase64: { type: 'string' } }
							})
						},
						'400': { description: 'Fewer than two PSBTs or malformed input' }
					}
				}
			},
			'/readiness': {
				get: {
					summary: 'Get mainnet readiness report with weighted checks',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Readiness report',
							content: jsonContent({
								$ref: '#/components/schemas/ReadinessReport'
							})
						}
					}
				}
			},
			'/stats': {
				get: {
					summary: 'Get node statistics',
					tags: ['Node'],
					parameters: [
						{
							name: 'window',
							in: 'query',
							schema: { type: 'integer' },
							description:
								'Time window in milliseconds. Only payments created within this window are included.'
						}
					],
					responses: {
						'200': {
							description: 'Node stats',
							content: jsonContent({ $ref: '#/components/schemas/NodeStats' })
						}
					}
				}
			},
			'/liquidity': {
				get: {
					summary: 'Get liquidity snapshot with recommendations',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Liquidity snapshot',
							content: jsonContent({
								$ref: '#/components/schemas/LiquiditySnapshot'
							})
						}
					}
				}
			},
			'/advisor/recommendations': {
				get: {
					summary:
						'Liquidity analysis (advisor analyze) plus the concrete circular-rebalance plan',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Advisor recommendations',
							content: jsonContent({
								$ref: '#/components/schemas/AdvisorRecommendations'
							})
						}
					}
				}
			},
			'/advisor/execute-rebalances': {
				post: {
					summary:
						'Execute the advisor rebalance plan under a strict per-UTC-day routing-fee budget (persisted across restarts)',
					tags: ['Node'],
					requestBody: bodyContent({ budgetSatsPerDay: 'number?' }),
					responses: {
						'200': {
							description: 'Execution summary (msat values as strings)',
							content: jsonContent({
								$ref: '#/components/schemas/RebalanceExecutionSummary'
							})
						},
						'403': {
							description:
								'SPENDING_LIMIT_EXCEEDED: the advisor fee budget for the day does not fit the remaining dailySpendLimitSats'
						},
						'409': {
							description: 'SERVICE_DRAINING, or NODE_DESTROYED during shutdown'
						}
					}
				}
			},
			'/rebalance': {
				post: {
					summary:
						'Circular rebalance: self-payment out over fromChannelId and back in over toChannelId, each an ordinary or a final channel; aborts without paying if the route fee exceeds maxFeeSats. Its payment has direction ITSELF',
					tags: ['Channels'],
					requestBody: bodyContent({
						fromChannelId: 'string',
						toChannelId: 'string',
						amountSats: 'number',
						maxFeeSats: 'number'
					}),
					responses: {
						'200': {
							description: 'Rebalance result',
							content: jsonContent({
								$ref: '#/components/schemas/RebalanceResult'
							})
						},
						'400': {
							description: 'No route, fee exceeds maxFeeSats, or invalid params'
						},
						'403': {
							description:
								'SPENDING_LIMIT_EXCEEDED: maxFeeSats does not fit the remaining dailySpendLimitSats'
						},
						'409': {
							description: 'SERVICE_DRAINING, or NODE_DESTROYED during shutdown'
						}
					}
				}
			},
			'/fees': {
				get: {
					summary:
						'Get on-chain fee rate snapshot with trend analysis and channel-open recommendation',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Fee snapshot',
							content: jsonContent({ $ref: '#/components/schemas/FeeSnapshot' })
						},
						'404': { description: 'NO_DATA, no fee samples recorded yet' }
					}
				}
			},
			'/fees/estimates': {
				get: {
					summary: 'Get current on-chain fee rate estimates in sats/vbyte',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Fee estimates',
							content: jsonContent({ $ref: '#/components/schemas/OnchainFees' })
						}
					}
				}
			},
			'/transactions': {
				get: {
					summary: 'List on-chain wallet transactions, newest first',
					tags: ['Node'],
					parameters: [
						{
							name: 'limit',
							in: 'query',
							schema: { type: 'integer' },
							description: 'Maximum number of transactions to return'
						}
					],
					responses: {
						'200': {
							description: 'On-chain transactions',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/OnchainTxInfo' }
							})
						},
						'400': { description: 'Invalid limit parameter' }
					}
				}
			},
			'/utxos': {
				get: {
					summary: 'List on-chain wallet UTXOs',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'UTXOs',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/UtxoInfo' }
							})
						}
					}
				}
			},
			'/channel/suggestions': {
				get: {
					summary:
						'Get channel open suggestions based on gossip graph analysis',
					tags: ['Channels'],
					parameters: [
						{
							name: 'count',
							in: 'query',
							schema: { type: 'integer', default: 5 },
							description: 'Maximum number of suggestions'
						}
					],
					responses: {
						'200': {
							description: 'Channel suggestions sorted by score',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/ChannelSuggestion' }
							})
						}
					}
				}
			},
			'/logs': {
				get: {
					summary: 'Query persisted structured action log entries',
					tags: ['Node'],
					parameters: [
						{
							name: 'category',
							in: 'query',
							schema: {
								type: 'string',
								enum: ['payment', 'channel', 'htlc', 'fee', 'peer', 'chain']
							},
							description: 'Filter by log category'
						},
						{
							name: 'since',
							in: 'query',
							schema: { type: 'integer' },
							description: 'Filter entries from this timestamp (ms)'
						},
						{
							name: 'limit',
							in: 'query',
							schema: { type: 'integer', default: 1000 },
							description: 'Maximum number of entries to return'
						}
					],
					responses: {
						'200': {
							description: 'Action log entries',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/ActionLogEntry' }
							})
						}
					}
				}
			},
			'/metrics': {
				get: {
					summary: 'Prometheus-compatible metrics (auth-exempt)',
					tags: ['Node'],
					security: [],
					responses: {
						'200': {
							description: 'Prometheus text exposition format',
							content: { 'text/plain': { schema: { type: 'string' } } }
						}
					}
				}
			},
			'/jit/status': {
				get: {
					summary:
						'The JIT receive role as it stands: whether this node fronts channel funding for peers, the opening fee it charges, the exposure caps that bound what it fronts (per client, in flight at once, lifetime), and what is committed right now (sats reserved by live fundings, sats fronted so far, live intents, held HTLCs). The client ceilings on what an LSP may quote this node apply whether or not the role is on. Readonly scope',
					tags: ['Invoices'],
					responses: {
						'200': {
							description: 'The role, or lsp null when it is off',
							content: jsonContent({ $ref: '#/components/schemas/JitStatus' })
						}
					}
				}
			},
			'/jit/quote': {
				get: {
					summary:
						'Price a JIT receive at the named LSP without registering an intent: the opening fee it would deduct, the fee on this amount, what it would front, and whether it would serve the receive right now (a decline is an answer with a plain-language reason, not an error). Asked over the beignet custom message type, so the LSP peer must be connected and running the JIT receive engine; PEER_NOT_CONNECTED and JIT_TIMEOUT are the transport failures. With no lspPubkey the ranked primaries choose (GET /primaries), the way POST /jit/invoice does: the answer prices the first primary in selectionOrder that would serve the receive within the fee ceilings, names it in lspPubkey, and lists the others in skipped, so a create naming that lspPubkey lands where the quote did. 503 NO_PRIMARY_AVAILABLE when none would serve it, 400 INVALID_PARAMS when no primary is configured. Readonly scope',
					tags: ['Invoices'],
					parameters: [
						{
							name: 'lspPubkey',
							in: 'query',
							required: false,
							schema: { type: 'string' },
							description:
								'The LSP peer, 33-byte compressed pubkey as hex. Omitted: the ranked primaries choose'
						},
						{
							name: 'amountSats',
							in: 'query',
							schema: { type: 'integer' },
							description:
								'The receive to price; omitted or 0 prices the amount-less cap'
						},
						{
							name: 'targetRemainingInboundSat',
							in: 'query',
							schema: { type: 'integer' },
							description: 'Inbound to leave over after the receive (default 0)'
						}
					],
					responses: {
						'200': {
							description: 'The quote, accepted or declined',
							content: jsonContent({ $ref: '#/components/schemas/JitQuote' })
						}
					}
				}
			},
			'/swaps/status': {
				get: {
					summary:
						'Swap provider (issues #737 and #743): whether the role is on, its fee terms, exposure caps, timing policy, a count of reverse swaps per state and the principal currently at risk on chain; `submarine` reports the on-chain to Lightning direction the same way (enabled false when that direction is off). Readonly scope',
					tags: ['Swaps'],
					responses: {
						'200': {
							description: 'Provider status',
							content: jsonContent({ $ref: '#/components/schemas/SwapsStatus' })
						}
					}
				}
			},
			'/swaps': {
				get: {
					summary:
						'The swap ledger: every swap this node has been asked for in either direction (`direction` is reverse or submarine), with its state, contract terms, funding, payment, claim, refund and resolution facts (buffers as hex, amounts as decimal strings; no private key is ever stored). Readonly scope',
					tags: ['Swaps'],
					parameters: [
						{
							name: 'id',
							in: 'query',
							schema: { type: 'string' },
							description: 'Restrict to one swap id (16 bytes hex)'
						}
					],
					responses: {
						'200': {
							description: 'Swap records',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/SwapRecord' }
							})
						}
					}
				}
			},
			'/swaps/cancel': {
				post: {
					summary:
						'Cancel a swap before any funds moved: a reverse swap in CREATED or HELD (closes its hold invoice and fails the payer), a submarine swap before PAYING (the peer refunds its own coins at the refund height). Also ends a stranded reverse swap (EXPOSED with strandedHeight set: its funding was absent past the refund height). Past that a swap resolves on chain by claim or refund. Admin scope',
					tags: ['Swaps'],
					requestBody: {
						required: true,
						content: jsonContent({
							type: 'object',
							required: ['id'],
							properties: {
								id: { type: 'string', description: 'Swap id, hex' }
							}
						})
					},
					responses: {
						'200': {
							description: 'The swap was cancelled',
							content: jsonContent({
								type: 'object',
								properties: {
									id: { type: 'string' },
									cancelled: { type: 'boolean' }
								}
							})
						},
						'409': {
							description:
								'SWAP_NOT_CANCELLABLE: the swap is past CREATED/HELD (reverse, unless stranded) or PAYING (submarine) and resolves on chain'
						}
					}
				}
			},
			'/events': {
				get: {
					summary:
						'Server-Sent Events stream (payment:received, payment:sent, payment:itself (the node paid itself, in place of the two before it and of invoice:settled), payment:failed, invoice:settled, the hold-invoice lifecycle events hold:accepted, hold:settled, hold:cancelled (issue #746; each carries paymentHash, state, heldAmountMsat as a decimal string, htlcCount, and the GET /invoices/held expiry fields minFinalCltvExpiry, earliestExpiry, cancelMarginBlocks and cancelHeight (issue #770), hold:cancelled also the reason; hold:accepted fires per new parked part, including partial MPP payments: compare the total with the full expected msat before funding; terminal event totals describe the resolved set), transaction:received, transaction:sent, transaction:confirmed, channel:opening, channel:ready, channel:pending-close, channel:force-closing, channel:closed, channel:resolved, the splice lifecycle splice:complete, splice:aborted, splice:conflicted, splice:reverted (issue #760; channelId plus spliceTxid and conflictTxid where they exist, display order), splice:funding-conflicted (issue #2248: an adopted zero-conf splice can never confirm, a competing spend of an input six deep; channelId, spliceTxid, conflictTxid, inputIndex, height and previousFundingTxid when known, display order) and splice:funding-conflict-cleared (the chain shows the held splice after all; channelId, spliceTxid, conflictTxid), the channel send stages channel-send:stage (issue #1922; id, compositeId, stage, txid in display order and the abort reason), peer:connect, peer:disconnect (pubkey, plus closedBy peer or us, reason, direction inbound or outbound and uptimeMs when the transport knows the cause), peer:warning (a BOLT 1 warning from a peer: pubkey, channelId or null for a connection-level warning, text; not an error, the connection and channels are unaffected), htlc:forward-refused (a forward the outgoing channel refused to add, failed back with temporary_channel_failure: inChannelId, outChannelId, amountMsat as a decimal string, paymentHash, reason and channelErrorCode when the channel gave one, and auxiliary: true for a forward with an asset leg; relayed without htlcEvents, and not raised as node:error), node:error,node:ready, and the Recovery Protocol events recovery:durable, recovery:fenced, recovery:backfill-lost, recovery:reestablish-held, recovery:capsule-retrieved, recovery:guardian_unreachable, recovery:restore-progress, recovery:restored, the guardian hosting events guardian:set-registered, guardian:quota-refused, guardian:session-violation, the rotation events recovery:rotation-progress, recovery:rotated, recovery:rotation-followed, the JIT receive progress events jit:intent, jit:intent-superseded, jit:intercepted, jit:funding, jit:forwarded, jit:failed (LSP side, satoshi figures as decimal strings) and the direct-funding receiver events direct-funding:offer:accepted, direct-funding:offer:declined, direct-funding:offer:failed, direct-funding:offer:completed, the FFOR offline-receive events ffor:state, ffor:settled, ffor:slot-resolved (terminal concurrent slot outcome: channelId, epochId, k, paymentHash, amountMsat as a decimal string, outcome fulfilled or cancelled), ffor:delegated-failed, ffor:enforce (carries restoreRecencyUnproven: true for a capsule hold, reestablishRecencyUnproven: true for an unproven peer claim and reestablishSecretMissing: true for a missing local per-commitment secret, including several when several hold; either requires acceptStaleStateRisk: true on POST /ffor/enforce and on POST /ffor/recover with forceCloseIfUnreachable: true; issues #908 and #907), ffor:witness-provisioned, ffor:witness-recorded, ffor:witness-released, ffor:witness-refused, ffor:witness-closed, ffor:witness-expired, ffor:witness-audit (a fetched record that failed verification: channelId, witnessNodeId, k, reason), ffor:issuer-provisioned, ffor:issuer-issued, ffor:issuer-retired (issue #729; buffers as hex, amounts as decimal strings), the reverse swap provider events swap:created, swap:held, swap:funding, swap:funded, swap:claimed, swap:settled, swap:refund-broadcast, swap:refunded, swap:hold-cancelled, swap:exposed, swap:failed (issue #737), the submarine swap provider events swap:funding-seen, swap:funding-lost, swap:paying, swap:payment-unresolved, swap:preimage, swap:claim-broadcast, swap:claim-confirmed, swap:payment-failed, swap:cancelled (issue #743; every swap event carries direction); plus htlc:forwarded (for a forward with an asset leg, auxiliary: true and the ForwardingEvent fields beside it), htlc:fulfilled, htlc:failed when the daemon is started with htlcEvents). Every frame carries an `event:` name and a JSON `data:` object; node:ready has no fields and arrives as {}. node:error carries code, message, timestamp and, when the failure belongs to a channel, channelId: it is the only place a failed open reports its reason. The broadcast codes BROADCAST_FAILED (the chain watcher could not hand a transaction to the backend and will retry it on the next block), BROADCAST_PERMANENT_FAILURE (the watcher gave up after its retries) and SPLICE_BROADCAST_REFUSED (the backend refused a fully signed splice the node re-sends every block; raised once per transaction and reason) also carry txid, the transaction in display order, and retained: true when the node itself still holds that transaction and rebroadcasts it on every block until it confirms (a pending funding, an in-flight or adopted but unconfirmed splice), false when the watcher queue was its only driver, such as a close or a sweep (issue #1062).node:error code SPLICE_FUNDING_CONFLICT is raised once per splice and conflict when a zero-conf splice the channel adopted at zero confirmations can never confirm (issue #2248): the message names the splice, the input, the competing spend and its height, says the node no longer rebroadcasts it and the channel signs no new commitments until the chain shows the splice, and gives the exit: none from this node while no commitment on the earlier funding is safe for it to publish. BROADCAST_PERMANENT_FAILURE and SPLICE_BROADCAST_REFUSED stop recurring for such a splice, and its retained is false. While held the channel refuses new HTLCs, settles, fee updates, commitments, splices and every close with a reason naming the splice, the input, the conflict and its height, and warns the peer once per connection.node:error code REESTABLISH_SECRET_MISSING is raised when this node cannot build its own channel_reestablish for a channel, because its shachain store holds no per-commitment secret at the index its revocation counter names: nothing is sent to the peer (all zeroes there is a protocol violation), the channel is failed and held, and the message names the channel, the revocation index and the acknowledged force close that is the exit. node:error code HTLC_DEADLINE_HELD is raised by each on-chain HTLC deadline backstop (HTLC_CLAIM_FORCE_CLOSE, FORWARD_TIMEOUT_FORCE_CLOSE, HTLC_EXPIRY_FORCE_CLOSE) that declines to force-close a channel held under restoreRecencyUnproven or reestablishRecencyUnproven, naming the channel, the HTLC and its payment hash, its cltv_expiry, the current height, which hold it is and the acknowledged force close (/channel/forceclose with acceptStaleStateRisk: true) that is the exit; throttled per HTLC per backstop, since only an operator can resolve such an HTLC before its deadline. A channel held on an adopted zero-conf splice that can never confirm (issue #2248) raises it too, naming the funding-conflict hold and the exit of that hold instead: no commitment of that channel can be mined, so no acknowledged force close is offered. node:error code LISTEN_FAILED is raised when the OS refuses a configured TCP or WebSocket listener bind (the port is taken or not permitted): the message names the listener, the port and the OS error, says inbound peers cannot connect and, for a guardian host, that its guardian is unreachable. It is not fatal and nothing retries it; GET /info carries the same failure as listenError or websocketListenError. A bind failure at startup is raised before this stream is wired, so read it from GET /info or GET /logs?category=error (issue #861)',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'SSE stream',
							content: { 'text/event-stream': {} }
						}
					}
				}
			},
			'/stop': {
				post: {
					summary: 'Gracefully stop the daemon (supports drain mode)',
					tags: ['Node'],
					requestBody: bodyContent({
						'drain?': 'boolean',
						'drainTimeoutMs?': 'number'
					}),
					responses: {
						'200': {
							description: 'Stopped',
							content: jsonContent({
								type: 'object',
								properties: {
									stopped: { type: 'boolean' },
									drained: { type: 'boolean' },
									timedOut: {
										type: 'boolean',
										description:
											'With drain: the wait ended at drainTimeoutMs with work still pending'
									},
									held: {
										type: 'array',
										description:
											'With drain: the channels of the private splice profile that still held the drain when it ended',
										items: {
											type: 'object',
											properties: {
												channelId: { type: 'string' },
												holds: { type: 'array', items: { type: 'string' } }
											}
										}
									}
								}
							})
						}
					}
				}
			},
			'/spend-limit': {
				get: {
					summary:
						'Get combined daily spending limit info (Lightning + external on-chain sends share one budget)',
					description:
						'The daily limit covers Lightning payments AND external on-chain sends (amount + fee). Consolidation, channel funding and fee bumps are excluded. spentSats mirrors totalSats for back-compat.',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Spending limit info with LN/onchain breakdown',
							content: jsonContent({
								type: 'object',
								properties: {
									limitSats: { type: 'integer', nullable: true },
									spentSats: { type: 'integer' },
									remainingSats: { type: 'number' },
									resetsAt: { type: 'integer' },
									totalSats: { type: 'integer' },
									lightningSats: { type: 'integer' },
									onchainSats: { type: 'integer' }
								}
							})
						}
					}
				}
			},
			'/utxo/freeze': {
				post: {
					summary:
						'Freeze a UTXO so coin selection cannot spend it until unfrozen',
					tags: ['Node'],
					requestBody: bodyContent({ txid: 'string', index: 'integer' }),
					responses: {
						'200': {
							description: 'Frozen outpoint',
							content: jsonContent({
								type: 'object',
								properties: { frozen: { type: 'string' } }
							})
						}
					}
				}
			},
			'/utxo/unfreeze': {
				post: {
					summary: 'Unfreeze a previously frozen UTXO',
					tags: ['Node'],
					requestBody: bodyContent({ txid: 'string', index: 'integer' }),
					responses: {
						'200': {
							description: 'Unfrozen outpoint',
							content: jsonContent({
								type: 'object',
								properties: { unfrozen: { type: 'string' } }
							})
						}
					}
				}
			},
			'/address/label': {
				post: {
					summary: 'Set a user label for an address (empty label clears it)',
					tags: ['Node'],
					requestBody: bodyContent({ address: 'string', label: 'string' }),
					responses: {
						'200': {
							description: 'Stored label',
							content: jsonContent({
								type: 'object',
								properties: {
									address: { type: 'string' },
									label: { type: 'string' }
								}
							})
						}
					}
				}
			},
			'/address/labels': {
				get: {
					summary: 'List all user address labels keyed by address',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Labels map',
							content: jsonContent({
								type: 'object',
								additionalProperties: { type: 'string' }
							})
						}
					}
				}
			},
			'/wallet/descriptors': {
				get: {
					summary:
						'Export BIP 380 output descriptors for the on-chain wallet (public keys only)',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Descriptors',
							content: jsonContent({
								$ref: '#/components/schemas/DescriptorsInfo'
							})
						}
					}
				}
			},
			'/address/new': {
				post: {
					summary: 'Generate a new on-chain receiving address',
					description:
						'Pass bip21:true (with optional amountSats/label/message) to also receive the address encoded as a BIP21 payment URI.',
					tags: ['Node'],
					requestBody: bodyContent({
						bip21: 'boolean?',
						amountSats: 'integer?',
						label: 'string?',
						message: 'string?'
					}),
					responses: {
						'200': {
							description: 'New address',
							content: jsonContent({
								type: 'object',
								properties: {
									address: { type: 'string' },
									bip21: { type: 'string' }
								}
							})
						}
					}
				}
			},
			'/wallet/refresh': {
				post: {
					summary: 'Refresh on-chain wallet (rescan UTXOs)',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Refreshed',
							content: jsonContent({
								type: 'object',
								properties: { refreshed: { type: 'boolean' } }
							})
						}
					}
				}
			},
			'/mnemonic': {
				get: {
					summary: 'Get wallet mnemonic (requires API token)',
					description:
						'Seed generation is CLI-only: `beignet init` creates the mnemonic; the daemon never generates or replaces a seed. This endpoint only reveals the configured mnemonic, and only when apiToken is set (returns MNEMONIC_REQUIRES_AUTH otherwise).',
					tags: ['Node'],
					responses: {
						'200': {
							description: 'Mnemonic',
							content: jsonContent({
								type: 'object',
								properties: { mnemonic: { type: 'string' } }
							})
						}
					}
				}
			},
			'/peers/bootstrap': {
				post: {
					summary: 'Bootstrap peer connections via DNS seeds',
					tags: ['Peers'],
					responses: {
						'200': {
							description: 'Bootstrap result',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/BootstrapPeerInfo' }
							})
						}
					}
				}
			},
			'/peers/connect-seeds': {
				post: {
					summary: 'Connect to DNS seed peers',
					tags: ['Peers'],
					requestBody: bodyContent({ maxPeers: 'number?' }),
					responses: {
						'200': {
							description: 'Connected count',
							content: jsonContent({
								type: 'object',
								properties: { connected: { type: 'integer' } }
							})
						}
					}
				}
			},
			'/trusted-peer/add': {
				post: {
					summary: 'Add a trusted peer for zero-conf channels',
					tags: ['Peers'],
					requestBody: bodyContent({ pubkey: 'string' }),
					responses: {
						'200': {
							description: 'Trusted peer info',
							content: jsonContent({
								$ref: '#/components/schemas/TrustedPeerInfo'
							})
						}
					}
				}
			},
			'/trusted-peer/remove': {
				post: {
					summary: 'Remove a trusted peer',
					tags: ['Peers'],
					requestBody: bodyContent({ pubkey: 'string' }),
					responses: {
						'200': {
							description: 'Removed',
							content: jsonContent({
								$ref: '#/components/schemas/TrustedPeerInfo'
							})
						}
					}
				}
			},
			'/trusted-peers': {
				get: {
					summary: 'List trusted peers',
					tags: ['Peers'],
					responses: {
						'200': {
							description: 'Trusted peer list',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/TrustedPeerInfo' }
							})
						}
					}
				}
			},
			'/channel/open-zeroconf': {
				post: {
					summary: 'Open a zero-conf channel (requires trusted peer)',
					tags: ['Channels'],
					requestBody: bodyContent({
						pubkey: 'string',
						amountSats: 'number',
						pushSats: 'number?'
					}),
					responses: {
						'200': {
							description: 'Channel info',
							content: jsonContent({ $ref: '#/components/schemas/ChannelInfo' })
						},
						'400': {
							description:
								'INVALID_PARAMS: the request cannot be served as written (fractional amount, push toward a dual-fund peer, out-of-range feerate)'
						},
						'409': {
							description:
								'FUNDING_PROVIDER_REQUIRED or INSUFFICIENT_BALANCE: the node cannot fund this open as things stand'
						},
						'503': {
							description:
								'FEE_ESTIMATE_NOT_READY: the estimator has not sampled yet, retry shortly'
						}
					}
				}
			},
			'/channel/open-v2': {
				post: {
					summary: 'Open a dual-funded (v2) channel',
					tags: ['Channels'],
					// Hand-written body: the lease params are nested objects,
					// which the flat bodyContent() helper cannot express
					// (issue #532 workstream 1B).
					requestBody: {
						content: {
							'application/json': {
								schema: {
									type: 'object',
									properties: {
										pubkey: { type: 'string' },
										amountSats: { type: 'number' },
										finalTaproot: {
											type: 'boolean',
											description:
												'Request a private final type-80 opening between enrolled final wallets.'
										},
										announce: {
											type: 'boolean',
											description:
												'`false`: neither side announces the channel. A final one never is.'
										},
										fundingFeeratePerkw: { type: 'number' },
										commitmentFeeratePerkw: { type: 'number' },
										locktime: { type: 'number' },
										requestFunds: {
											type: 'object',
											description:
												'Liquidity ads buyer (option_will_fund): ask the peer to lease this much inbound into the channel being opened. Requires maxLeaseRates.',
											properties: {
												requestedSats: {
													type: 'integer',
													minimum: 1
												},
												blockheight: {
													type: 'integer',
													minimum: 1,
													maximum: 4294967295,
													description:
														'Current chain tip height; the seller refuses a stale value'
												}
											},
											required: ['requestedSats', 'blockheight']
										},
										maxLeaseRates: {
											type: 'object',
											description:
												"The buyer's own price ceiling for the lease, compared as a computed total fee. Choose it locally; echoing the seller's advertised rates back makes any price acceptable. Field bounds are the option_will_fund wire widths.",
											properties: {
												fundingWeightWitness: {
													type: 'integer',
													minimum: 0,
													maximum: 65535
												},
												leaseFeeBasis: {
													type: 'integer',
													minimum: 0,
													maximum: 65535
												},
												leaseFeeBaseSat: {
													type: 'integer',
													minimum: 0,
													maximum: 4294967295
												},
												channelFeeMaxBaseMsat: {
													type: 'integer',
													minimum: 0,
													maximum: 4294967295
												},
												channelFeeMaxProportionalThousandths: {
													type: 'integer',
													minimum: 0,
													maximum: 65535
												}
											},
											required: [
												'fundingWeightWitness',
												'leaseFeeBasis',
												'leaseFeeBaseSat',
												'channelFeeMaxBaseMsat',
												'channelFeeMaxProportionalThousandths'
											]
										}
									},
									required: ['pubkey', 'amountSats'],
									// OpenAPI 3.0 has no dependentRequired, so the
									// "requestFunds needs maxLeaseRates" rule is the
									// 3.0-compatible implication: either no
									// requestFunds, or maxLeaseRates present.
									anyOf: [
										{ not: { required: ['requestFunds'] } },
										{ required: ['maxLeaseRates'] }
									]
								}
							}
						}
					},
					responses: {
						'200': {
							description: 'Channel info',
							content: jsonContent({ $ref: '#/components/schemas/ChannelInfo' })
						},
						'400': {
							description:
								'INVALID_PARAMS: the request cannot be served as written (fractional amount, push toward a dual-fund peer, out-of-range feerate, requestFunds without maxLeaseRates, or a lease field outside its wire width)'
						},
						'409': {
							description:
								'FUNDING_PROVIDER_REQUIRED or INSUFFICIENT_BALANCE: the node cannot fund this open as things stand'
						},
						'503': {
							description:
								'FEE_ESTIMATE_NOT_READY: the estimator has no sample to go by, retry shortly or name fundingFeeratePerkw'
						}
					}
				}
			},
			'/channel/funding-quote': {
				post: {
					summary:
						'Peer-aware max channel-funding quote: decides v1 vs v2 the same way openChannel does (both inits advertising option_dual_fund) and prices the max open with the exact formula that flow commits, so the previewed amount matches the opened channel',
					tags: ['Channels'],
					requestBody: bodyContent({
						peerPubkey: 'string',
						satsPerVbyte: 'number'
					}),
					responses: {
						'200': {
							description: 'Channel funding quote',
							content: jsonContent({
								type: 'object',
								properties: {
									method: { type: 'string', enum: ['v1', 'v2'] },
									peerKnown: {
										type: 'boolean',
										description:
											'false when the peer sent no init (not connected); the quote then falls back to the v1 sweep'
									},
									satsPerVbyte: { type: 'number' },
									fundingSatoshis: { type: 'number' },
									feeSats: { type: 'number' },
									feeratePerKw: {
										type: 'number',
										description: 'v2 only'
									},
									spendableSats: {
										type: 'number',
										description: 'v2 only'
									},
									inputCount: { type: 'number' },
									vsize: { type: 'number', description: 'v1 only' },
									maxSatsPerVbyte: {
										type: 'number',
										description: 'v1 only'
									}
								}
							})
						}
					}
				}
			},
			'/channel/splice-quote': {
				post: {
					summary:
						'Quote a splice: the on-chain fee and the largest amount that can move at this feerate (splice-in prices against spendable wallet UTXOs, splice-out against local balance net of the peer-set channel reserve). Pass address to price the intended splice-out destination; omitted uses the wallet destination',
					tags: ['Channels'],
					requestBody: bodyContent({
						channelId: 'string',
						direction: 'string',
						feeratePerkw: 'number',
						address: 'string?'
					}),
					responses: {
						'200': {
							description: 'Splice quote',
							content: jsonContent({
								type: 'object',
								properties: {
									direction: { type: 'string', enum: ['in', 'out'] },
									feeSats: { type: 'number' },
									spendableSats: { type: 'number' },
									maxAmountSats: { type: 'number' },
									reserveSats: {
										type: 'number',
										description: 'splice-out only'
									},
									commitmentCostSats: {
										type: 'number',
										description:
											'splice-out only: commitment fee and anchors retained by the channel opener'
									},
									inputCount: {
										type: 'number',
										description: 'splice-in only'
									}
								}
							})
						},
						'409': {
							description:
								'FUNDING_PROVIDER_REQUIRED: no funding provider able to quote a splice-in'
						},
						'400': {
							description:
								'INVALID_PARAMS: malformed channelId, invalid or wrong-network address, or a feeratePerkw outside 1..100000'
						},
						'404': { description: 'CHANNEL_NOT_FOUND' }
					}
				}
			},
			'/channel/asset-splice': {
				post: {
					summary:
						'Start a private asset splice using the wallet contribution policies',
					tags: ['Channels'],
					requestBody: bodyContent({
						channelId: 'string',
						fundingFeeratePerkw: 'number',
						minimumDepth: 'number'
					}),
					responses: {
						'200': {
							description:
								'Quiescence started. Wait for splice:complete to confirm the new funding output.',
							content: jsonContent({
								type: 'object',
								required: ['started'],
								properties: { started: { type: 'boolean', enum: [true] } }
							})
						},
						'400': { description: 'Invalid channel ID, feerate or lock depth' },
						'409': {
							description:
								'The original wallet, peer or active channel cannot start an asset splice, or X-Idempotency-Key was reused with a different request body'
						}
					}
				}
			},
			'/channel/splice-in': {
				post: {
					summary: 'Splice funds into a channel',
					tags: ['Channels'],
					requestBody: bodyContent({
						channelId: 'string',
						amountSats: 'number',
						feeratePerkw: 'number'
					}),
					responses: {
						'200': {
							description:
								'Splice started. The negotiation runs on: watch splice:complete / node:error for the outcome.',
							content: jsonContent({
								$ref: '#/components/schemas/SpliceResult'
							})
						},
						'400': {
							description:
								'INVALID_PARAMS: malformed channelId, non-integer amount, a feeratePerkw outside 1..4294967295, or an amount below the dust floor'
						},
						'404': { description: 'CHANNEL_NOT_FOUND' },
						'409': {
							description:
								'SPLICING_NOT_NEGOTIATED (option_splice/option_quiesce missing on either side), FUNDING_PROVIDER_REQUIRED (no wallet UTXO sourcing), or SPLICE_REFUSED (the channel would not start the splice)'
						},
						'503': {
							description:
								'SPLICE_BUSY: the channel is momentarily unable to splice (a splice already in progress, a previous abort awaiting its echo, a peer-owned quiescence session, another splice request already awaiting quiescence or still selecting its inputs, HTLCs still settling, the peer reconnecting). Retry the same request.'
						}
					}
				}
			},
			'/channel/splice-out': {
				post: {
					summary: 'Splice funds out of a channel',
					tags: ['Channels'],
					requestBody: bodyContent({
						channelId: 'string',
						amountSats: 'number',
						feeratePerkw: 'number',
						// Optional external destination (issue #534): the splice tx
						// pays this address directly. Omitted, funds go to the wallet.
						address: 'string?'
					}),
					responses: {
						'200': {
							description:
								'Splice started. The negotiation runs on: watch splice:complete / node:error for the outcome.',
							content: jsonContent({
								$ref: '#/components/schemas/SpliceResult'
							})
						},
						'400': {
							description:
								'INVALID_PARAMS: malformed channelId, non-integer amount, a feeratePerkw outside 1..4294967295, an address this network cannot decode, an amount below the channel dust floor, or a fee at or above the amount'
						},
						'403': {
							description:
								'SPENDING_LIMIT_EXCEEDED: an address-targeted splice-out over maxPaymentSats or dailySpendLimitSats'
						},
						'404': { description: 'CHANNEL_NOT_FOUND' },
						'409': {
							description:
								'INSUFFICIENT_BALANCE (amount + fee above what the channel can spare), SPLICING_NOT_NEGOTIATED, or SPLICE_REFUSED (the channel would not start the splice)'
						},
						'503': {
							description:
								'SPLICE_BUSY: the channel is momentarily unable to splice (a splice already in progress, a previous abort awaiting its echo, a peer-owned quiescence session, another splice request already awaiting quiescence, HTLCs still settling, the peer reconnecting). Retry the same request.'
						}
					}
				}
			},
			'/channel-send/quote': {
				post: {
					summary:
						'Quote paying an address out of one channel, or out of several channels in one transaction (issue #1922)',
					tags: ['Channels'],
					requestBody: bodyContent({
						address: 'string',
						amountSats: 'number',
						feeratePerkw: 'number'
					}),
					responses: {
						'200': {
							description:
								'The plan: kind single (one channel covers amount plus fee; the one with the largest spendable balance) or composite (several channels, debited largest spendable balance first, with the fee split in proportion), each channel debit and fee share, the total the spend limits count, the channels left out with the reason, and a quoteId that executeChannelSend accepts for two minutes. Nothing moves.',
							content: jsonContent({
								$ref: '#/components/schemas/ChannelSendQuote'
							})
						},
						'400': {
							description:
								'INVALID_PARAMS: missing or undecodable address, non-integer amount, feeratePerkw outside 253..100000, amount below the dust floor, or a fee at or above the amount'
						},
						'403': {
							description:
								'SPENDING_LIMIT_EXCEEDED: amount plus fee over maxPaymentSats or dailySpendLimitSats'
						},
						'409': {
							description:
								'INSUFFICIENT_BALANCE (no channel set covers amount plus fees at this feerate), SPLICE_REFUSED (no channel qualifies; the message names each channel and why)'
						},
						'503': {
							description:
								'SPLICE_BUSY (a composite is already live; one at a time), NOT_PERSISTED (the storage backend lacks the compositeSplices group or the recovery journal is off)'
						}
					}
				}
			},
			'/channel-send/execute': {
				post: {
					summary: 'Execute a channel send quote',
					tags: ['Channels'],
					requestBody: bodyContent({ quoteId: 'string' }),
					responses: {
						'200': {
							description:
								"The send started: a single-channel splice-out (stage STARTED, then LOCKED or ABORTED on channel-send:stage as its channel's splice completes or aborts) or a composite (its record and stage, planned again on the current balances so the fee counted is the one priced now; watch channel-send:stage). The limits are checked again; a composite reserves amount plus fee until RELEASED charges it or ABORTED releases it. The same quoteId returns the first execution and runs nothing.",
							content: jsonContent({
								$ref: '#/components/schemas/ChannelSendStatus'
							})
						},
						'400': {
							description:
								'INVALID_PARAMS: malformed quoteId, or an expired quote'
						},
						'403': { description: 'SPENDING_LIMIT_EXCEEDED' },
						'404': {
							description: 'NOT_FOUND: unknown or already executed quoteId'
						},
						'409': {
							description:
								'INSUFFICIENT_BALANCE, SPLICE_REFUSED or SPLICING_NOT_NEGOTIATED from the channel the plan named'
						},
						'503': { description: 'SPLICE_BUSY or NOT_PERSISTED' }
					}
				}
			},
			'/channel-send/status': {
				get: {
					summary: 'The stage and record of a channel send',
					tags: ['Channels'],
					parameters: [
						{
							name: 'id',
							in: 'query',
							required: true,
							schema: { type: 'string' },
							description:
								'The quoteId the execute call returned, or a composite record id'
						}
					],
					responses: {
						'200': {
							description: 'The channel send',
							content: jsonContent({
								$ref: '#/components/schemas/ChannelSendStatus'
							})
						},
						'400': { description: 'INVALID_PARAMS: id is not 32-byte hex' },
						'404': { description: 'NOT_FOUND' }
					}
				}
			},
			'/channel-send/list': {
				get: {
					summary:
						'Every channel send this node executed, plus composites it holds without a quote (after a restart), oldest first',
					tags: ['Channels'],
					responses: {
						'200': {
							description: 'The channel sends',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/ChannelSendStatus' }
							})
						}
					}
				}
			},
			'/channel-send/abort': {
				post: {
					summary:
						'Abort a composite channel send before its signatures are released',
					tags: ['Channels'],
					requestBody: bodyContent({ id: 'string', reason: 'string?' }),
					responses: {
						'200': {
							description:
								'Every session is being unwound with tx_abort and nothing was spent; the channel send at its ABORTED stage',
							content: jsonContent({
								$ref: '#/components/schemas/ChannelSendStatus'
							})
						},
						'400': { description: 'INVALID_PARAMS: id is not 32-byte hex' },
						'404': { description: 'NOT_FOUND' },
						'409': {
							description:
								'SPLICE_REFUSED: past RELEASED (the transaction may confirm), or a single-channel send'
						}
					}
				}
			},
			'/node/wait-ready': {
				post: {
					summary:
						'Wait for node to be fully operational (peers reconnected, channels restored)',
					tags: ['Node'],
					requestBody: bodyContent({ timeoutMs: 'number?' }),
					responses: {
						'200': {
							description: 'Node ready',
							content: jsonContent({
								type: 'object',
								properties: { ready: { type: 'boolean' } }
							})
						}
					}
				}
			},
			'/channel/wait-ready': {
				post: {
					summary: 'Wait for a channel to become ready (NORMAL state)',
					tags: ['Channels'],
					requestBody: bodyContent({
						channelId: 'string',
						timeoutMs: 'number?'
					}),
					responses: {
						'200': {
							description: 'Channel ready',
							content: jsonContent({
								type: 'object',
								properties: {
									channelId: { type: 'string' },
									ready: { type: 'boolean' }
								}
							})
						}
					}
				}
			},
			'/payment/wait': {
				post: {
					summary: 'Wait for a payment to settle',
					tags: ['Payments'],
					requestBody: bodyContent({
						paymentHash: 'string',
						timeoutMs: 'number?'
					}),
					responses: {
						'200': {
							description: 'Payment result',
							content: jsonContent({ $ref: '#/components/schemas/PaymentInfo' })
						}
					}
				}
			},
			'/payment/metadata': {
				post: {
					summary: 'Set metadata on a payment',
					tags: ['Payments'],
					requestBody: bodyContent({
						paymentHash: 'string',
						metadata: 'Record<string,string>'
					}),
					responses: {
						'200': {
							description: 'Updated',
							content: jsonContent(flagResult('updated'))
						}
					}
				}
			},
			'/can-send': {
				get: {
					summary:
						'Check if node can send a given amount (accounts for channel reserves)',
					tags: ['Node'],
					parameters: [
						{ name: 'amountSats', in: 'query', schema: { type: 'integer' } }
					],
					responses: {
						'200': {
							description: 'Send capability',
							content: jsonContent({
								type: 'object',
								required: ['canSend', 'availableSats'],
								properties: {
									canSend: { type: 'boolean' },
									bestChannelId: {
										type: 'string',
										description: 'Absent with no usable channel'
									},
									availableSats: { type: 'integer' }
								}
							})
						}
					}
				}
			},
			'/can-receive': {
				get: {
					summary:
						'Check if node can receive a given amount (accounts for channel reserves)',
					tags: ['Node'],
					parameters: [
						{ name: 'amountSats', in: 'query', schema: { type: 'integer' } }
					],
					responses: {
						'200': {
							description: 'Receive capability',
							content: jsonContent({
								type: 'object',
								required: ['canReceive', 'availableSats'],
								properties: {
									canReceive: { type: 'boolean' },
									bestChannelId: {
										type: 'string',
										description: 'Absent with no usable channel'
									},
									availableSats: { type: 'integer' }
								}
							})
						}
					}
				}
			},
			'/offer/pay': {
				post: {
					summary: 'Pay a BOLT 12 offer',
					description:
						"When neither maxFeeSats nor maxFeeMsat is given the routing fee is capped at 1% of the invoice the payee returns, never below 50 sats. maxPaymentSats and the daily spend limit count that invoice's amount plus the cap at admission (403 SPENDING_LIMIT_EXCEEDED) and the amount plus the fee actually paid once the payment settles.",
					tags: ['Offers'],
					requestBody: bodyContent({
						offer: 'string',
						amountSats: 'number?',
						timeoutMs: 'number?',
						maxFeeSats: 'number?',
						maxFeeMsat: 'string?'
					}),
					responses: {
						'200': {
							description: 'Payment result',
							content: jsonContent({ $ref: '#/components/schemas/PaymentInfo' })
						},
						'409': {
							description:
								'FEE_EXCEEDS_MAX, every route costs more than maxFeeSats / maxFeeMsat; nothing was sent. DUPLICATE_PAYMENT, with error.paymentHash, for a keyed retry of a timed-out payment that can still settle. PEER_NOT_CONNECTED, no link to the node the invoice request is handed to; nothing was sent'
						},
						'504': {
							description:
								'PAYMENT_TIMEOUT, with error.paymentHash. A keyed retry does not request a new invoice while that payment can still settle, and answers 200 once it completed'
						}
					}
				}
			},
			'/webhooks/register': {
				post: {
					summary:
						'Register a webhook for event notifications (persistent across restarts)',
					description:
						'The url must be http or https. A loopback, private, or link-local host is refused (403 PRIVATE_NETWORK_REFUSED) unless allowPrivateNetwork is true. Payloads never carry a payment preimage; read it from GET /payment.',
					tags: ['Webhooks'],
					requestBody: bodyContent({
						url: 'string',
						events: 'string',
						secret: 'string?',
						allowPrivateNetwork: 'boolean?'
					}),
					responses: {
						'200': {
							description: 'Webhook registration',
							content: jsonContent({
								$ref: '#/components/schemas/WebhookRegistration'
							})
						}
					}
				}
			},
			'/webhooks/unregister': {
				delete: {
					summary: 'Unregister a webhook by ID',
					tags: ['Webhooks'],
					requestBody: bodyContent({ id: 'string' }),
					responses: {
						'200': {
							description: 'Webhook unregistered',
							content: jsonContent(flagResult('unregistered'))
						},
						'404': { description: 'Webhook not found' }
					}
				}
			},
			'/webhooks': {
				get: {
					summary:
						'List all registered webhooks (includes webhooks restored from storage)',
					tags: ['Webhooks'],
					responses: {
						'200': {
							description: 'Webhook list',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/WebhookRegistration' }
							})
						}
					}
				}
			},
			'/porch/links': {
				get: {
					summary:
						'List the Porch links this node serves and how it stands with each relay',
					description:
						'A Porch link is an ordinary peer URI, pubkey@wss://relay/v1/p/<route>, that reaches the node through a relay it dialed out to. It does not say where the node runs, and whoever dials it learns only the relay. Every node has one link from its seed; POST /porch/links/create makes more, so each can be handed to one person and revoked alone. With no Porch relay configured this answers enabled: false.',
					tags: ['Porch'],
					responses: {
						'200': {
							description: 'Links and relay status',
							content: jsonContent({
								$ref: '#/components/schemas/PorchLinksInfo'
							})
						}
					}
				}
			},
			'/porch/links/create': {
				post: {
					summary:
						'Make a Porch link of its own, to hand to one person or device',
					description:
						'The link has a random id and works as soon as the relays have the node registered with it, which is asked of them at once. The label is for the operator: at most 64 characters, no control characters. A node serves at most 256 links. 400 INVALID_PARAMS when Porch is not configured.',
					tags: ['Porch'],
					requestBody: bodyContent({ label: 'string?' }),
					responses: {
						'200': {
							description: 'The new link',
							content: jsonContent({
								$ref: '#/components/schemas/PorchLinkInfo'
							})
						}
					}
				}
			},
			'/porch/links/revoke': {
				post: {
					summary: 'Revoke a Porch link, for whoever holds it',
					description:
						"The link stops resolving at the relays, and every peer connected through it is disconnected, channel peers included: their channels stay open and they need another link to reconnect. Revoking is permanent and is written before it takes effect. The seed's link can be revoked too and stays revoked on this database; a restore from the seed alone, with no database, serves it again.",
					tags: ['Porch'],
					requestBody: bodyContent({ id: 'string' }),
					responses: {
						'200': {
							description: 'Link revoked',
							content: jsonContent({
								type: 'object',
								required: ['revoked', 'id'],
								properties: {
									revoked: { type: 'boolean', enum: [true] },
									id: { type: 'string' }
								}
							})
						},
						'404': { description: 'No such link' }
					}
				}
			},
			'/queue/add': {
				post: {
					summary:
						'Add a payment to the priority queue (persistent — survives restarts)',
					description:
						'Dispatched through POST /invoice/pay-safe: when maxFeeSats is not given the routing fee is capped at 1% of the amount, never below 50 sats, and maxPaymentSats and the daily spend limit count the amount plus that cap at dispatch.',
					tags: ['Queue'],
					requestBody: bodyContent({
						bolt11: 'string',
						priority: 'number?',
						amountSats: 'number?',
						maxFeeSats: 'number?',
						metadata: 'Record<string,string>?'
					}),
					responses: {
						'200': {
							description: 'Queued payment',
							content: jsonContent({
								$ref: '#/components/schemas/QueuedPayment'
							})
						}
					}
				}
			},
			'/queue': {
				get: {
					summary:
						'List the queued and dispatching payments, with the most recently finished ones (includes entries restored after restart)',
					description:
						'Finished entries beyond the 1000 most recently finished are left out; GET /queue/history pages through all of them, and GET /queue/entry finds any one by id.',
					tags: ['Queue'],
					responses: {
						'200': {
							description: 'Queue list',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/QueuedPayment' }
							})
						}
					}
				}
			},
			'/queue/history': {
				get: {
					summary:
						'Finished queue entries (completed, failed, cancelled), the most recently finished first',
					description:
						'One page of up to limit entries (default 100, at most 1000). Pass the id of the last entry of a page as before for the next one; a before that is no finished entry gives an empty page. Every finished entry stays stored until it is pruned.',
					tags: ['Queue'],
					parameters: [
						{ name: 'limit', in: 'query', schema: { type: 'integer' } },
						{ name: 'before', in: 'query', schema: { type: 'string' } }
					],
					responses: {
						'200': {
							description: 'Finished queue entries',
							content: jsonContent({
								type: 'array',
								items: { $ref: '#/components/schemas/QueuedPayment' }
							})
						}
					}
				}
			},
			'/queue/entry': {
				get: {
					summary: 'Get one queue entry by id, whatever its status',
					description:
						'From memory, else from the database, so an entry GET /queue no longer lists is still found. NOT_FOUND only when neither holds it.',
					tags: ['Queue'],
					parameters: [
						{
							name: 'id',
							in: 'query',
							required: true,
							schema: { type: 'string' }
						}
					],
					responses: {
						'200': {
							description: 'Queued payment',
							content: jsonContent({
								$ref: '#/components/schemas/QueuedPayment'
							})
						},
						'404': { description: 'Queued payment not found' }
					}
				}
			},
			'/queue/cancel': {
				post: {
					summary: 'Cancel a queued payment',
					tags: ['Queue'],
					requestBody: bodyContent({ id: 'string' }),
					responses: {
						'200': {
							description: 'Payment cancelled',
							content: jsonContent(flagResult('cancelled'))
						},
						'404': {
							description: 'Queued payment not found or already processing'
						}
					}
				}
			},
			'/auth/keys': {
				get: {
					summary: 'List named API keys (admin scope; never returns secrets)',
					tags: ['Auth'],
					responses: {
						'200': {
							description:
								'Key names with their scopes, revoked/expired flags, and expiresAt/rotatedAt when set',
							content: jsonContent({
								type: 'object',
								properties: {
									keys: {
										type: 'array',
										items: {
											type: 'object',
											properties: {
												name: { type: 'string' },
												scopes: {
													type: 'array',
													items: {
														type: 'string',
														enum: ['readonly', 'invoice', 'admin']
													}
												},
												revoked: { type: 'boolean' },
												expired: { type: 'boolean' },
												expiresAt: {
													type: 'string',
													description:
														'ISO 8601 expiry, present only when configured'
												},
												rotatedAt: {
													type: 'string',
													description:
														'ISO 8601 time of the last rotation, present only when the key was ever rotated'
												}
											}
										}
									}
								}
							})
						}
					}
				}
			},
			'/auth/keys/revoke': {
				post: {
					summary:
						'Revoke a named API key, effective immediately (admin scope)',
					description:
						'The revocation is persisted in the node database and survives daemon restarts; removing the key from the config file remains the ultimate cleanup. The legacy apiToken has no name and cannot be revoked here.',
					tags: ['Auth'],
					requestBody: bodyContent({ name: 'string' }),
					responses: {
						'200': {
							description: 'Key revoked',
							content: jsonContent({
								type: 'object',
								required: ['revoked'],
								properties: {
									revoked: {
										type: 'string',
										description: 'The revoked key name'
									}
								}
							})
						},
						'404': { description: 'No key with that name' }
					}
				}
			},
			'/auth/keys/rotate': {
				post: {
					summary:
						'Rotate a named API key: mint a new random secret (admin scope)',
					description:
						'Replaces the secret of the named key with a cryptographically random 32-byte hex secret. The old secret stops authenticating immediately; scopes are unchanged. The new secret is returned ONCE in this response and cannot be retrieved again (only its SHA-256 digest is persisted, so the rotation survives restarts). Rotating a revoked key reinstates it under the new secret. Editing the secret of a key in the config file discards the stored rotation on next start (config wins). The legacy apiToken has no name and cannot be rotated; change it in the config and restart.',
					tags: ['Auth'],
					requestBody: bodyContent({ name: 'string' }),
					responses: {
						'200': {
							description: 'New secret, shown only once; store it now',
							content: jsonContent({
								type: 'object',
								properties: {
									name: { type: 'string' },
									key: {
										type: 'string',
										description:
											'The new secret (64 hex chars). Shown only in this response.'
									},
									rotatedAt: { type: 'string' },
									warning: { type: 'string' }
								}
							})
						},
						'404': { description: 'No key with that name' }
					}
				}
			}
		},
		components: {
			securitySchemes: {
				bearerAuth: {
					type: 'http',
					scheme: 'bearer',
					description:
						'Legacy apiToken (implicit admin scope) or the secret of a named scoped API key from the apiKeys config. Routes advertise the scopes they accept via x-accepted-scopes; 401 = bad/absent key, 403 = valid key without a required scope.'
				}
			},
			schemas: {
				ApiEnvelope: {
					type: 'object',
					description:
						'Every JSON response uses this envelope except GET /openapi.json, which returns this document bare. GET /metrics (text/plain) and GET /events (text/event-stream) are not JSON',
					properties: {
						ok: {
							type: 'boolean',
							description: 'true on success, false on error'
						},
						result: { description: 'Response payload (present when ok=true)' },
						error: {
							type: 'object',
							properties: {
								code: {
									type: 'string',
									description: 'Machine-readable error code'
								},
								message: {
									type: 'string',
									description: 'Human-readable error message'
								},
								paymentHash: {
									type: 'string',
									description:
										'The payment the error is about, hex (PAYMENT_TIMEOUT, and DUPLICATE_PAYMENT on a keyed /offer/pay retry)'
								}
							},
							description: 'Error details (present when ok=false)'
						}
					},
					required: ['ok']
				},
				NodeInfo: {
					type: 'object',
					properties: {
						nodeId: { type: 'string' },
						alias: { type: 'string' },
						network: { type: 'string' },
						blockHeight: { type: 'integer' },
						onchainBalanceSats: { type: 'integer' },
						lightningBalanceSats: { type: 'integer' },
						pendingCloseBalanceSats: {
							type: 'integer',
							description:
								"The local balance of closing channels that the wallet does not count yet. Of a final channel whose close is seen it is what the outputs of that close still have to bring (closeStatus.outputs), unless the close is an asset channel's: that one is in assetChannelClosingSats of GET /balance"
						},
						erroredBalanceSats: { type: 'integer' },
						splicingBalanceSats: {
							type: 'integer',
							description:
								'Splice-in-transit funds: for channels paying through their splice, only what is still arriving; for parked mid-splice channels, the whole settle-to balance. Rejoins lightningBalanceSats at splice_locked'
						},
						channelCount: {
							type: 'integer',
							description:
								'Every known channel row, including CLOSED/FORCE_CLOSED ones kept for history. Use openChannelCount for operating channels'
						},
						openChannelCount: {
							type: 'integer',
							description:
								'Channels not in a terminal state (CLOSED, FORCE_CLOSED, ERRORED)'
						},
						peerCount: { type: 'integer' },
						listening: {
							type: 'boolean',
							description:
								'True while an inbound listener is up: TCP, WebSocket or Iroh bound, or the node waiting at its Porch relays'
						},
						listenPort: {
							type: 'integer',
							description:
								'The TCP listen port this node was asked for (BEIGNET_LISTEN_PORT), present whenever one was configured, bound or not; listening and listenError say which'
						},
						listenError: {
							$ref: '#/components/schemas/ListenerProblem'
						},
						websocketPort: {
							type: 'integer',
							description:
								'The WebSocket listener port, present only while it is bound'
						},
						porchAvailable: {
							type: 'boolean',
							description:
								'Engine can wait at Porch relays (porchRelays, BEIGNET_PORCH_RELAYS)'
						},
						porch: {
							type: 'object',
							description:
								'Present when Porch relays are configured: the node dials out to each relay and waits there, so it can be reached by a wss:// peer link that does not say where it runs',
							properties: {
								uris: {
									type: 'array',
									items: { type: 'string' },
									description:
										"The peer URIs of the seed's link (pubkey@wss://relay/v1/p/<route>), one per relay, while the node waits at its relays. Empty once that link is revoked; GET /porch/links has every link"
								},
								links: {
									type: 'integer',
									description:
										"Links served: the seed's, unless revoked, and those made since"
								},
								relays: {
									type: 'array',
									items: { $ref: '#/components/schemas/PorchRelayInfo' }
								}
							},
							required: ['uris', 'links', 'relays']
						},
						porchListenError: {
							$ref: '#/components/schemas/ListenerProblem'
						},
						irohAvailable: {
							type: 'boolean',
							description: 'Engine supports the optional Iroh transport'
						},
						irohUri: {
							type: 'string',
							description: 'Iroh connection string, present while listening'
						},
						irohListenError: { $ref: '#/components/schemas/ListenerProblem' },
						irohRelayOnly: {
							type: 'boolean',
							description:
								'True when Iroh is configured relay-only (irohRelayOnly): no direct path is offered or taken, so a peer does not learn this node IP address; the relay operator still sees it'
						},
						irohRelayOnlyMode: {
							type: 'string',
							enum: ['native', 'loopback-pin'],
							description:
								'How the bound relay-only endpoint keeps to the relay, present while one is bound. native: the endpoint has no IP transport. loopback-pin: its sockets are bound to loopback, and it shuts down (irohListenError with errno IROH_RELAY_ONLY_VIOLATED, node:error IROH_RELAY_ONLY_VIOLATED) if the router ever grants it a port mapping'
						},
						websocketListenError: {
							$ref: '#/components/schemas/ListenerProblem'
						}
					}
				},
				ListenerProblem: {
					type: 'object',
					description:
						'Why a configured inbound listener is not bound; absent while it is. failed: the OS refused the bind (the port is taken or not permitted; errno names it), nothing retries it, and node:error LISTEN_FAILED was raised; restart once the port is free. held: a guardian recovery mode (async-remote, quorum) holds the bind under its startup quarantine until writer ownership is confirmed and any startup repair is receipted, and it binds then. fenced: another device owns this recovery namespace, so the listener stays down (the fence also closes one that was bound)',
					properties: {
						port: { type: 'integer', description: 'The port asked for' },
						state: { type: 'string', enum: ['failed', 'held', 'fenced'] },
						message: {
							type: 'string',
							description: 'The OS error, or why the bind is held'
						},
						errno: {
							type: 'string',
							description:
								'The OS error code (EADDRINUSE, EACCES, ...) when the OS refused'
						}
					},
					required: ['port', 'state', 'message']
				},
				BalanceInfo: {
					type: 'object',
					properties: {
						onchain: { type: 'integer' },
						keptForClaimsSats: {
							type: 'integer',
							description:
								'How much of onchain stays in the wallet for the claims on the chain of payments in an asset: no payment of the wallet takes it. Present only while there is some'
						},
						lightning: { type: 'integer' },
						total: { type: 'integer' },
						unsettledSats: {
							type: 'integer',
							description:
								'Sats in payments under way, also in those of a final asset channel, and in those that were open in a final channel when it closed, until they are decided'
						},
						splicingSats: {
							type: 'integer',
							description:
								'Splice-in-transit funds (see splicingBalanceSats); rejoins lightning at splice_locked. Excluded from total, which counts only currently spendable funds'
						},
						assetChannelSats: {
							type: 'integer',
							description:
								"The sats on this wallet's side of its asset channels that are neither closing nor over, whatever their state: still opening (from the broadcast of its funding transaction for a channel this wallet funds, from the confirmation of it for one the peer funds), open, waiting for the peer, or failed and not yet closed. An opening whose funding transaction has not been broadcast is not counted: its coins are still in onchain. Present only while it has one. They carry asset outputs and cannot be sent or received as bitcoin over Lightning. Excluded from lightning and from total. Every asset channel that is not over is in this figure or in assetChannelClosingSats, never in both"
						},
						assetChannelClosingSats: {
							type: 'integer',
							description:
								"The sats on this wallet's side of its asset channels that are closing: shutting down, negotiating a close, or force closed with its balance output not yet spent in a block. Present only while it has one. The balance of a closing asset channel is in no other figure, pendingCloseBalanceSats included: its bitcoin stays under the asset outputs the close or the sweep pays. Excluded from lightning and from total. A final channel whose close is seen counts here when an asset channel's transaction closed it (closeStatus.auxiliary), with what its outputs still have to bring"
						},
						conflictedSats: {
							type: 'integer',
							description:
								"The sats on this wallet's side of channels held on an adopted zero-conf splice that can never confirm (issue #2248, the channel's fundingConflict), the engine's conflictedBalanceMsat. Present only while one is held. Excluded from lightning and from total: the balance sits on a funding the chain cannot take. Counted on the funding the splice spent, the lower side for a splice-in, whose other coins come back on chain as their pledges lapse"
						},
						conflictedIncludesSplice: {
							type: 'boolean',
							enum: [true],
							description:
								"Present when a held channel's splice was adopted before the offsets were kept: its figure is then the live balance, which still counts what the splice moved"
						},
						unknownBalanceChannels: {
							type: 'integer',
							description:
								"How many channels have a balance of this wallet that is not known, and that no figure counts: this node's data is older than the peer's (the row's localDataLoss), or a reorganisation took back the splice that an asset channel is on (the row is ERRORED with nothing on either side). A channel leaves the count once its close is seen and closeStatus.outputs has it. Present only while there is one"
						}
					}
				},
				OnchainTxInfo: {
					type: 'object',
					properties: {
						txid: { type: 'string' },
						type: { type: 'string', enum: ['sent', 'received'] },
						valueSats: { type: 'integer' },
						feeSats: { type: 'integer' },
						satsPerVbyte: { type: 'number' },
						address: { type: 'string' },
						height: { type: 'integer' },
						confirmed: { type: 'boolean' },
						timestamp: { type: 'integer' },
						confirmTimestamp: { type: 'integer' },
						dropped: {
							type: 'boolean',
							enum: [true],
							description:
								"Present, and true, on an unconfirmed transaction the wallet's server no longer has in the mempool or in a block: it was replaced, a conflicting spend of its inputs confirmed, or the mempool evicted it. It will not confirm and is not in the balance. Absent once the server has it again"
						},
						source: {
							type: 'string',
							enum: ['cooperative-close', 'onchain-sweep'],
							description:
								'Set on records that come from a cooperative close paid to an external address, or from a durable sweep, rather than from the wallet'
						},
						channelId: {
							type: 'string',
							description:
								'The closed channel (64 hex characters); present with source cooperative-close'
						}
					}
				},
				UtxoInfo: {
					type: 'object',
					properties: {
						txid: { type: 'string' },
						vout: { type: 'integer' },
						address: { type: 'string' },
						valueSats: { type: 'integer' },
						height: { type: 'integer' },
						frozen: {
							type: 'boolean',
							description:
								'Frozen UTXOs are excluded from coin selection until unfrozen'
						},
						keptFor: {
							type: 'string',
							enum: ['claims'],
							description:
								'Present on a coin that the engine froze for the claims on the chain of payments in an asset. It is free again by itself once its asset host needs it no more, and POST /utxo/unfreeze refuses it before'
						}
					}
				},
				DescriptorsInfo: {
					type: 'object',
					description:
						'BIP 380 output descriptors (with checksums). Public keys only; private keys are never exported.',
					properties: {
						fingerprint: { type: 'string' },
						network: { type: 'string' },
						account: { type: 'integer' },
						birthdayHeight: { type: 'integer' },
						watchOnly: { type: 'boolean' },
						descriptors: {
							type: 'array',
							items: {
								type: 'object',
								properties: {
									addressType: { type: 'string' },
									external: { type: 'string' },
									internal: { type: 'string' }
								}
							}
						}
					}
				},
				OnchainFees: {
					type: 'object',
					description:
						'Fee rate estimates in sats/vbyte by confirmation target',
					properties: {
						fast: { type: 'number' },
						normal: { type: 'number' },
						slow: { type: 'number' },
						minimum: { type: 'number' },
						timestamp: { type: 'integer' }
					}
				},
				ForwardingEvent: {
					type: 'object',
					description:
						'One settled forward. Msat values are decimal strings (JSON-safe bigint). A forward with an asset leg (issue #2098) carries auxiliary: true, its amounts are what each leg was worth and never a carrier (the reverse of a payment, whose amount is the carrier), and the fields beside them say what its asset legs carried and the next hop the onion named.',
					properties: {
						id: { type: 'integer' },
						settledAt: { type: 'integer' },
						inChannelId: { type: 'string' },
						outChannelId: { type: 'string' },
						inScid: { type: 'string' },
						outScid: { type: 'string' },
						amountInMsat: { type: 'string' },
						amountOutMsat: { type: 'string' },
						feeMsat: { type: 'string' },
						auxiliary: {
							type: 'boolean',
							enum: [true],
							description:
								'Present, and true, only on a forward with an asset leg. No bitcoin total of the summary counts it.'
						},
						inAuxiliaryAmount: {
							type: 'string',
							description:
								'The units the incoming HTLC carried, as a decimal string: an incoming asset leg only.'
						},
						inWireAmountMsat: {
							type: 'string',
							description:
								'The bitcoin the incoming HTLC carried on the wire, its carrier: an incoming asset leg only.'
						},
						outAuxiliaryAmount: {
							type: 'string',
							description:
								'The units the outgoing HTLC carried, as a decimal string: an outgoing asset leg only.'
						},
						outWireAmountMsat: {
							type: 'string',
							description:
								'The bitcoin the outgoing HTLC carried on the wire, its carrier: an outgoing asset leg only.'
						},
						nextHopScid: {
							type: 'string',
							description:
								'The next hop the onion named, hex: for a forward by a quote, the short channel id the host claimed. A forward with an asset leg only.'
						}
					}
				},
				ForwardingSummary: {
					type: 'object',
					description:
						'Totals over ordinary forwards; the forwards with an asset leg are counted apart, in auxiliary, present only when there is one.',
					properties: {
						count: { type: 'integer' },
						volumeOutMsat: { type: 'string' },
						feesEarnedMsat: { type: 'string' },
						auxiliary: {
							type: 'object',
							properties: {
								count: { type: 'integer' },
								volumeOutMsat: { type: 'string' },
								feesEarnedMsat: { type: 'string' }
							}
						}
					}
				},
				WatchtowerInfo: {
					type: 'object',
					properties: {
						uri: { type: 'string' },
						pubkey: { type: 'string' },
						connected: { type: 'boolean' },
						sessions: { type: 'integer' },
						pendingBacklog: { type: 'integer' },
						lastAck: { type: 'integer', nullable: true }
					}
				},
				ExtensionInfo: {
					type: 'object',
					required: [
						'id',
						'version',
						'state',
						'generation',
						'routes',
						'events'
					],
					properties: {
						id: {
							type: 'string',
							description:
								'Its route prefix (/x/<id>), event prefix and storage namespace'
						},
						version: { type: 'string' },
						state: {
							type: 'string',
							enum: ['pending', 'attached', 'ready', 'failed', 'stopped'],
							description:
								'pending before the node is built, attached once its routes are served, ready once its start() returned, failed when attach() or start() threw (the node runs without it), stopped across a rebuild or a shutdown'
						},
						generation: {
							type: 'integer',
							description:
								'The node build it is attached to: 1 at boot, one more for each in-process rebuild, 0 before the first'
						},
						error: {
							type: 'string',
							description: 'Why it failed, when state is failed'
						},
						fixedOutputFees: {
							type: 'object',
							description:
								'Present only when the node holds the asset channel provider of this extension and has no fee coin pool. With error: the wallet refused the fee policy the extension supplied, so the node opens and accepts no asset channel and whatever needs a fee coin fails with this error. With supplied false: the attachment gave no fixedOutputFees, so the node does not offer fixed HTLC outputs (feature bit 451) and opens or accepts an asset channel only with a peer the provider allows the older HTLC signatures for, or in the private regtest splice profile, which needs no pool',
							required: ['available'],
							properties: {
								available: { type: 'boolean', enum: [false] },
								supplied: {
									type: 'boolean',
									enum: [false],
									description:
										'Present, and false, when the attachment supplied auxiliaryChannels without fixedOutputFees'
								},
								error: {
									type: 'object',
									required: ['code', 'remedy', 'message'],
									properties: {
										code: {
											type: 'string',
											description: 'FEE_POLICY_REFUSED'
										},
										remedy: {
											type: 'string',
											description: 'operator'
										},
										message: { type: 'string' }
									}
								}
							}
						},
						routes: {
							type: 'array',
							items: {
								type: 'object',
								required: ['method', 'path', 'scopes', 'idempotent'],
								properties: {
									method: { type: 'string', enum: ['GET', 'POST', 'DELETE'] },
									path: {
										type: 'string',
										description: 'As served: /x/<id>/...'
									},
									scopes: {
										type: 'array',
										items: { type: 'string' },
										description: 'The API key scopes the route accepts'
									},
									idempotent: {
										type: 'boolean',
										description: 'Whether it honours X-Idempotency-Key'
									}
								}
							}
						},
						events: {
							type: 'array',
							items: { type: 'string' },
							description: 'Event names as relayed on GET /events: <id>:<name>'
						},
						status: {
							description:
								'The summary the extension reports about itself, when it is running and has one'
						}
					}
				},
				HealthInfo: {
					type: 'object',
					properties: {
						status: { type: 'string', enum: ['ready', 'syncing', 'degraded'] },
						uptime: { type: 'integer' },
						blockHeight: { type: 'integer' },
						electrumConnected: { type: 'boolean' },
						peerCount: { type: 'integer' },
						channelCount: { type: 'integer' },
						readyChannelCount: { type: 'integer' },
						graphNodes: { type: 'integer' },
						graphChannels: { type: 'integer' }
					}
				},
				PeerInfo: {
					type: 'object',
					properties: {
						transport: { type: 'string', enum: ['tcp', 'ws', 'iroh'] },
						iroh: {
							type: 'object',
							properties: {
								endpointId: { type: 'string' },
								path: { type: 'string', enum: ['direct', 'relay', 'unknown'] },
								rttMs: { type: 'number' }
							}
						},
						porch: {
							type: 'object',
							description:
								'Set for a peer that came in through a Porch link. Its host reads porch:<relay>: the node never learns where such a peer is',
							properties: {
								relay: { type: 'string', description: "The relay's name" },
								link: {
									type: 'string',
									description: 'The id of the link it used (GET /porch/links)'
								}
							},
							required: ['relay', 'link']
						},
						pubkey: { type: 'string' },
						host: { type: 'string' },
						port: { type: 'integer' },
						state: {
							type: 'string',
							enum: ['connected', 'connecting', 'disconnected']
						}
					}
				},
				ChannelInfo: {
					type: 'object',
					properties: {
						channelId: { type: 'string' },
						kind: {
							type: 'string',
							enum: ['ordinary', 'final', 'asset'],
							description:
								'ordinary: a channel for bitcoin. final: one of a wallet that can hold assets, with no asset in it: it waits for its asset, or has given it back. asset: one that carries an asset'
						},
						assetIds: {
							type: 'array',
							items: { type: 'string' },
							description:
								"On an asset channel that a switch made one: its assets' IDs, as hex. Absent where the switch was made with an earlier release"
						},
						peerPubkey: { type: 'string' },
						state: {
							type: 'string',
							enum: [
								'NONE',
								'AWAITING_FUNDING_CONFIRMED',
								'AWAITING_CHANNEL_READY',
								'CHANNEL_READY',
								'NORMAL',
								'SHUTTING_DOWN',
								'NEGOTIATING_CLOSING',
								'FORCE_CLOSED',
								'AWAITING_REESTABLISH',
								'CLOSED',
								'ERRORED',
								'ANNOUNCEMENT_READY'
							]
						},
						preReestablishState: {
							type: 'string',
							description:
								'The state the channel was in when a disconnect, or a restart, put it in AWAITING_REESTABLISH; present exactly while it is there, so a client can tell a channel still opening from one already open while the peer is away (issue #1899)'
						},
						localBalanceSats: { type: 'integer' },
						maxSendableSats: {
							type: 'integer',
							description:
								'Balance-based debit ceiling for one new outbound HTLC, floored to sats, before routing fees and route HTLC limits; zero when unavailable'
						},
						remoteBalanceSats: { type: 'integer' },
						capacitySats: { type: 'integer' },
						isAnchor: { type: 'boolean' },
						isPrivate: { type: 'boolean' },
						isOpener: { type: 'boolean' },
						localReserveWaived: {
							type: 'boolean',
							description:
								'The peer waived our reserve when this channel opened.'
						},
						remoteReserveWaived: {
							type: 'boolean',
							description:
								'We waived the peer reserve when this channel opened.'
						},
						localReserveSats: { type: 'integer' },
						remoteReserveSats: { type: 'integer' },
						fundingTxid: { type: 'string' },
						shortChannelId: { type: 'string' },
						feeratePerKw: { type: 'integer' },
						htlcCount: { type: 'integer' },
						ffor: {
							type: 'object',
							description:
								'The retained offline receive book and its unresolved reservation. Ordinary payment availability is reported separately by htlcUsable.',
							properties: {
								state: { type: 'string' },
								concurrent: { type: 'boolean' },
								concurrentVersion: { type: 'integer', enum: [1, 2] },
								reservedInboundSats: { type: 'integer' },
								unresolvedSlots: { type: 'integer' }
							}
						},
						pendingSpliceLocalBalanceSats: {
							type: 'integer',
							description:
								'Local balance the channel settles to when its in-flight splice locks; present only mid-splice (localBalanceSats stays pre-splice until splice_locked)'
						},
						pendingSpliceTxid: {
							type: 'string',
							description:
								'The in-flight splice transaction id, display byte order like fundingTxid; present exactly when pendingSpliceLocalBalanceSats is, so a wallet can recognise the transaction moving its coins as this channel and not as a send (issue #1060)'
						},
						previousFundingTxids: {
							type: 'array',
							items: { type: 'string' },
							description:
								'Funding transaction ids this channel ran on before fundingTxid, oldest first, display byte order, one per adopted splice or asset conversion; absent on a channel that has had neither (issue #1060)'
						},
						lockedFundingTxids: {
							type: 'array',
							items: { type: 'string' },
							description:
								"Funding transaction ids this channel has locked, oldest first, display byte order: the open's funding once both channel_ready messages crossed, and the funding of each splice or asset conversion once both splice_locked messages did. Kept through close, so it still answers after the channel closed or while its peer is away; a force close that adopts a confirmed splice locks nothing. Complete for locks recorded by this version: a channel written by an earlier one is seeded on load with what its stored state proves, so a txid not listed, or an absent field, means not known rather than never locked. On a zero-conf channel a lock comes before the funding confirms, so a listed txid is not proof of confirmation (issue #1899)"
						},
						htlcUsable: {
							type: 'boolean',
							description:
								'Whether the channel will accept a NEW HTLC: usable right now (NORMAL, or paying through its splice) and its state provably current. A channel answering false can still settle the HTLCs it already has'
						},
						restoreRecencyUnproven: {
							type: 'boolean',
							description:
								'The channel was restored from a Recovery Capsule and no channel_reestablish has proven its state current, so it takes no new HTLCs and is offered to no router. Existing HTLCs still settle; a cooperative close is refused in both directions without the acceptStaleStateRisk acknowledgement on /channel/close. Present only while the hold stands. On a final or an asset channel: its wallet was moved or put back from a copy, and until its peer has said that the state here is the newest nothing closes the channel by itself, and /channel/forceclose needs acceptStaleStateRisk'
						},
						reestablishRecencyUnproven: {
							type: 'boolean',
							description:
								'The peer claimed at channel_reestablish that this channel state is behind and showed no proof (a next_revocation_number above what this node ever released with a wrong or all-zero your_last_per_commitment_secret), so the channel is ERRORED under the same hold as restoreRecencyUnproven: no automatic close, no new HTLCs, no router edge, and the peer is asked to close on every reconnect. The exits are the peer closing or /channel/forceclose with acceptStaleStateRisk: true. Present only while the hold stands'
						},
						reestablishSecretMissing: {
							type: 'boolean',
							description:
								'This node could not produce the your_last_per_commitment_secret its OWN channel_reestablish owes the peer: the shachain store held no secret at the index its revocation counter names, and BOLT 2 permits all zeroes only at next_revocation_number 0, so nothing was sent. Local storage is damaged or incomplete. The channel is ERRORED under the same hold as restoreRecencyUnproven: no automatic close, no new HTLCs, no router edge, and the peer is asked to close on every reconnect. The exits are the peer closing or /channel/forceclose with acceptStaleStateRisk: true. Permanent, since the store cannot recover the secret'
						},
						auxiliary: {
							type: 'boolean',
							description:
								'Present, and true, only on an asset channel. Its sats are not spendable or receivable as bitcoin over Lightning and no total counts them. Absent on every other channel.'
						},
						conversion: {
							type: 'object',
							description:
								"A final channel's asset conversion status (#2151 E1b), of its newest attempt; absent while it has no conversion attempt. It is this node's live attempt (pending), else its last start that ended before its record (withdrawn), else read from the stored records, so it is right after a restart. Ids and txids are lowercase hex, the txids in display order; the current type is channelType.",
							required: ['state'],
							properties: {
								state: {
									type: 'string',
									enum: [
										'pending',
										'withdrawn',
										'released',
										'funded',
										'cancelled',
										'adopted',
										'reverted',
										'parent-closed',
										'stuck',
										'unreadable'
									],
									description:
										'funded: this side holds the signed candidate; unreadable: the records do not read'
								},
								attempt: { type: 'string' },
								direction: { type: 'string', enum: ['to-plain', 'to-asset'] },
								giver: { type: 'string', enum: ['opener', 'acceptor'] },
								isInitiator: { type: 'boolean' },
								agreementDigest: {
									type: 'string',
									description: 'The digest this side sent in its layout_ack'
								},
								candidateTxid: { type: 'string' },
								reason: {
									type: 'string',
									description:
										"withdrawn only; a peer's decline is untrusted text"
								},
								orphan: {
									type: 'boolean',
									description: 'pending only: an open record no attempt holds'
								},
								unanswered: { type: 'boolean' },
								conflicted: {
									type: 'boolean',
									description:
										'released, funded or cancelled only: a cancel is refused'
								},
								bumpTxid: { type: 'string' },
								cancelTxid: { type: 'string' },
								held: {
									type: 'boolean',
									description:
										"the conversion holds the channel, so it is listed ERRORED: after a reconcile, also once stuck, or a reverted candidate's residual"
								},
								revertedConfirmed: { type: 'boolean' }
							}
						},
						exit: {
							type: 'object',
							description:
								"Under mainnet's rules, what the way out of a final channel waits for: from the request for this side's exit, or from the peer's commitment in the mempool, until a block has the close. The word peer comes before that, and under any rules. docs/CLOSING-ON-CHAIN.md says what each word means for a person",
							required: ['waitsFor', 'since'],
							properties: {
								waitsFor: {
									type: 'string',
									enum: ['block', 'coin', 'package', 'fee', 'server', 'peer'],
									description:
										'block: the server has the close, and a block will take it. coin: to pay more it needs a confirmed coin that the wallet does not have. package: the server refuses the exit alone and takes no two transactions at once. fee: it is at the most that it may cost, and that is too little now. server: the server refuses it for another reason, or has not shown it yet. peer: nothing is sent yet. The time limit of a payment wants the channel closed, now or within 6 blocks, and that waits until the peer has spoken in this run'
								},
								since: {
									type: 'integer',
									description: 'ms since the epoch, of this run'
								},
								untilHeight: {
									type: 'integer',
									description:
										"With peer: the block at which the node closes the channel without the peer's word"
								}
							}
						},
						fundingUnreadSince: {
							type: 'integer',
							description:
								"Since when (ms since the epoch, of this run) no read of the channel's funding has an answer: on a final channel under mainnet's rules, and on an ordinary one from the third read on. Absent while one has, and once a block has the close"
						},
						localDataLoss: {
							type: 'boolean',
							enum: [true],
							description:
								"This node's data of a final channel is older than its peer's, as after a disk or a virtual machine was put back to an earlier day (issue #2434). The peer has shown it, or the chain has a commitment that both sides signed and that the data here does not have. The node signs nothing more on the channel, and only the peer can close it: a force close, a payment, a splice and a close with the peer are refused. The two balances are not known and read 0, and unknownBalanceChannels of the balance counts the channel. It stays after the close, whose closeStatus.outputs say what comes home. docs/CLOSING-ON-CHAIN.md says what to tell a person"
						},
						spliceWait: {
							type: 'object',
							description:
								"What a splice of a final channel waits for once a side has signed it for release or, on an asset channel, once both wallets have signed the asset's part. Until both sides have signed it for release, the channel takes no payment and no cooperative close. Absent otherwise",
							required: ['waitsFor', 'since'],
							properties: {
								waitsFor: {
									type: 'string',
									enum: ['server', 'wallet', 'peer'],
									description:
										"server: this node's chain server has no answer about an input of the splice, and is asked again at each block and each connection. wallet: it has, and this node's wallet cannot sign yet. peer: this side has signed, and the peer has not"
								},
								since: {
									type: 'integer',
									description: 'ms since the epoch, of this run'
								}
							}
						},
						restoreRevokedRisk: {
							type: 'boolean',
							description:
								'The peer has shown, in channel_reestablish, that it already holds the revocation for this channel stored commitment (a next_revocation_number of exactly localCommitmentNumber + 1 beside the valid per-commitment secret at that index), so broadcasting it would hand the whole balance to the justice path. Every force close is refused with FORCE_CLOSE_REVOKED, the acknowledgement included, and so is a cooperative close; the channel takes no new HTLCs and is offered to no router. It is not permanent: the row resumes, and the flag clears once the peer retransmits its commitment_signed and this node revokes the flagged commitment. Present on restored and ordinary channels alike'
						},
						fundingUnaccounted: {
							type: 'boolean',
							description:
								'Neither mempool nor chain can account for the funding transaction and this node has no broadcast left to answer with, so the channel is quarantined: no new HTLCs, no router edge, no routing hint. Existing HTLCs still settle and a close still negotiates. Reversible and not a forget decision: it clears by itself when the funding is seen again. Present only while the quarantine stands'
						},
						peerSupportsSplicing: {
							type: 'boolean',
							description:
								'Whether the connected peer negotiated option_splice + option_quiesce. Absent when the peer is disconnected or mid-handshake: absence means unknown, never unsupported'
						},
						payThroughSplice: {
							type: 'boolean',
							description:
								'Present exactly when mid-splice by effective state: true = paying through the splice, false = parked'
						},
						revertedSplices: {
							type: 'array',
							description:
								'Splices this channel reverted because an input was spent elsewhere and the spend confirmed (issue #760), newest last, at most the last 8. Txids in display order',
							items: {
								type: 'object',
								properties: {
									spliceTxid: { type: 'string' },
									conflictTxid: { type: 'string' },
									revertedAt: {
										type: 'integer',
										description: 'ms since the epoch'
									}
								}
							}
						},
						fundingConflict: {
							type: 'object',
							description:
								"Present while the channel is held because a zero-conf splice it adopted at zero confirmations can never confirm: a competing spend of one of its inputs, this node's own wallet coins included, is six deep (issue #2248). htlcUsable is then false and maxSendableSats 0; state is unchanged; the splice is no longer rebroadcast and the balance moves to conflictedSats on GET /balance. Lifted only when the chain shows the splice, in the mempool or in a block. Txids in display order",
							required: [
								'spliceTxid',
								'conflictTxid',
								'inputIndex',
								'height',
								'exit'
							],
							properties: {
								spliceTxid: {
									type: 'string',
									description: 'The held splice, the earliest dead one'
								},
								conflictTxid: {
									type: 'string',
									description:
										'The confirmed transaction that spent one of its inputs'
								},
								inputIndex: { type: 'integer' },
								height: {
									type: 'integer',
									description: 'The height of the block holding the conflict'
								},
								previousFundingTxid: {
									type: 'string',
									description:
										'The funding the held splice spent; absent only for a row that names none'
								},
								previousFundingOutputIndex: { type: 'integer' },
								closeOnSplice: {
									type: 'boolean',
									enum: [true],
									description:
										'The channel is already force closed by a commitment on a dead splice output, which can never confirm'
								},
								exit: {
									type: 'string',
									enum: ['none', 'earlier-funding-close'],
									description:
										'The exit this node can take on its own: earlier-funding-close while our commitment on the funding the held splice spent is provably safe to publish, which every force close of the channel then publishes; none otherwise'
								},
								exitBlockedBy: {
									type: 'string',
									description:
										'Why no commitment on the earlier funding is safe to publish, with exit none'
								}
							}
						},
						feeBaseMsat: { type: 'integer' },
						feeProportionalMillionths: { type: 'integer' },
						cltvExpiryDelta: { type: 'integer' },
						htlcMinimumMsat: {
							type: 'string',
							description: 'Msat as decimal string'
						},
						htlcMaximumMsat: {
							type: 'string',
							description: 'Msat as decimal string'
						},
						closeStatus: { $ref: '#/components/schemas/CloseStatus' }
					}
				},
				CloseStatus: {
					type: 'object',
					description:
						'Close progress; present for closing/closed channels (SHUTTING_DOWN, NEGOTIATING_CLOSING, CLOSED, FORCE_CLOSED, and ERRORED with an on-chain funding output)',
					properties: {
						closer: {
							type: 'string',
							enum: ['local', 'remote', 'cooperative', 'unknown'],
							description: 'Who published (or is negotiating) the close'
						},
						reason: {
							type: 'string',
							description:
								'Why we closed: user for an API-initiated close, otherwise the automatic close code (e.g. REESTABLISH_TIMEOUT_FORCE_CLOSED). Absent for a close the peer initiated'
						},
						closingTxid: {
							type: 'string',
							description:
								'Txid of the commitment or mutual close transaction, when known'
						},
						broadcast: {
							type: 'boolean',
							description:
								'Whether the daemon believes the close tx reached the network: the last broadcast attempt succeeded or the spend was observed on chain'
						},
						confirmationHeight: {
							type: 'integer',
							description:
								'Block height the close confirmed at; 0 while unconfirmed'
						},
						resolution: {
							type: 'string',
							enum: ['pending', 'sweeping', 'resolved'],
							description:
								'On-chain resolution progress: pending until the close tx confirms, sweeping while outputs are swept and/or the close waits out its anti-reorg depth, resolved once irrevocable'
						},
						fundsAvailableHeight: {
							type: 'integer',
							description:
								'Height at which the to_local CSV matures and our main balance becomes spendable; only present for our own force close once computable'
						},
						over: {
							type: 'boolean',
							description:
								'Of a final channel, where it is always present: nothing more is to come of the close. True once every output is settled and 6 blocks deep, false as long as the node does not know that. A reorganisation takes it back, and so does the preimage of a payment that this wallet did not have at its expiry'
						},
						auxiliary: {
							type: 'boolean',
							enum: [true],
							description:
								"Of a final channel: the transaction that closed it is an asset channel's. The row's own auxiliary is the channel's current type, and a close in the middle of a switch can be of the other one"
						},
						outputs: {
							type: 'array',
							description:
								"Of a final channel: the outputs of the close that are this wallet's, or may become it, each at the place where it is now. One that the peer took in a block is not in the list any more. Absent before the close is seen, and where this wallet cannot tell what is on it. docs/CLOSING-ON-CHAIN.md says what each word means for a person",
							items: { $ref: '#/components/schemas/FinalCloseOutput' }
						},
						unknownPayments: {
							type: 'integer',
							description:
								"Of a final channel whose data here is older than its peer's (localDataLoss): how many payments were open on the close, at least, that the data here cannot tell. Nothing looks after them. Absent where there is none"
						}
					}
				},
				FinalCloseOutput: {
					type: 'object',
					required: ['txid', 'valueSats', 'kind'],
					properties: {
						txid: {
							type: 'string',
							description:
								'The closing transaction, or the one that claimed a payment for this wallet and holds it now'
						},
						vout: {
							type: 'integer',
							description:
								'Absent for the units of an agreed close, whose outputs the wallet host knows'
						},
						valueSats: { type: 'integer' },
						kind: {
							type: 'string',
							enum: ['balance', 'sent', 'received', 'penalty'],
							description:
								'sent and received: a payment that was open. penalty: what the peer gave up by closing with an old state'
						},
						asset: {
							type: 'boolean',
							enum: [true],
							description: 'It carries units of an asset'
						},
						address: {
							type: 'string',
							description: 'The address that an agreed close pays'
						},
						unsettled: {
							type: 'boolean',
							enum: [true],
							description:
								'A payment that is not decided: the peer can still take it. It counts in unsettledSats'
						},
						waitsFor: {
							type: 'string',
							enum: [
								'block',
								'time',
								'preimage',
								'fee',
								'coin',
								'host',
								'server',
								'depth'
							],
							description:
								'Absent once nothing more is to come of it. block: the transaction that has it, or the one that spends it, is in no block. time: its claim can be in a block from fromHeight on. preimage: a payment to this wallet that nobody has settled. fee: its claim costs too much now, or there is no estimate. coin: its claim needs a confirmed coin of the wallet. host: the wallet host has yet to pay its units out, or to take them in. server: the server has not taken the claim, or has not shown it. depth: it is home, in a block that is not 6 deep'
						},
						fromHeight: {
							type: 'integer',
							description:
								'While it waits for time, the first block that can have its claim'
						},
						untilHeight: {
							type: 'integer',
							description:
								'The expiry of a payment to this wallet, from which on the payer can take it back'
						},
						spendingTxid: {
							type: 'string',
							description: 'The transaction that spends it'
						},
						spendingHeight: {
							type: 'integer',
							description: 'The height of its block, 0 in the mempool'
						},
						left: {
							type: 'boolean',
							enum: [true],
							description:
								'It is too small to pay for its own claim: it stays behind, and counts in no figure'
						}
					}
				},
				ChannelPolicy: {
					type: 'object',
					properties: {
						channelId: { type: 'string' },
						feeBaseMsat: { type: 'integer' },
						feeProportionalMillionths: { type: 'integer' },
						cltvExpiryDelta: { type: 'integer' },
						htlcMinimumMsat: {
							type: 'string',
							description: 'Msat as decimal string'
						},
						htlcMaximumMsat: {
							type: 'string',
							description: 'Msat as decimal string'
						},
						source: { type: 'string', enum: ['override', 'default'] }
					}
				},
				PayAllQuote: {
					type: 'object',
					properties: {
						debitMsat: { type: 'string' },
						minRecipientMsat: { type: 'string' },
						maxFeeMsat: { type: 'string' },
						routeFound: { type: 'boolean' },
						remainderMsat: { type: 'string' },
						searchExhausted: { type: 'boolean' }
					}
				},
				PayAllPayment: {
					type: 'object',
					description:
						'Exact msat strings. Planned figures while PENDING, settled figures when COMPLETED. FAILED records describe the failed attempt. Remainder excludes reserves and funds received after review.',
					properties: {
						debitMsat: { type: 'string' },
						maxFeeMsat: { type: 'string' },
						deliveredMsat: { type: 'string' },
						feeMsat: { type: 'string' },
						remainderMsat: { type: 'string' }
					}
				},
				PaymentInfo: {
					type: 'object',
					properties: {
						payAll: { $ref: '#/components/schemas/PayAllPayment' },
						paymentHash: { type: 'string' },
						preimage: { type: 'string' },
						amountSats: {
							type: 'integer',
							description:
								'OUTGOING: what left the node, fees included, rounded up. INCOMING: what the node was credited, rounded down'
						},
						feeSats: {
							type: 'integer',
							description:
								"OUTGOING and ITSELF: routing fee paid. INCOMING: a JIT LSP's skim, the invoice amount less what was credited. Rounded up"
						},
						status: {
							type: 'string',
							enum: ['PENDING', 'COMPLETED', 'FAILED']
						},
						direction: {
							type: 'string',
							enum: ['OUTGOING', 'INCOMING', 'ITSELF'],
							description:
								'ITSELF: the node paid itself, out over one channel and in over another (a rebalance, or a trade of units with a peer). Neither sent nor received, and in no total: it cost feeSats, and amountSats is the bitcoin that went out'
						},
						itself: {
							type: 'object',
							description:
								'Present on a payment of the node to itself, and only there. COMPLETED: both ways happened. FAILED: neither did, or with in.lost the way in was taken back on the chain',
							properties: {
								out: PAYMENT_LEG,
								in: PAYMENT_LEG,
								feeMsat: {
									type: 'string',
									description:
										'What the nodes between keep, as a decimal string'
								},
								failed: {
									type: 'string',
									enum: ['out', 'in'],
									description:
										'On a FAILED one that nothing came in for. out: it never left, or the chain gave it back. in: it left, and the nodes between or this one did not take it further'
								}
							}
						},
						failureCode: { type: 'integer' },
						failureDescription: { type: 'string' },
						createdAt: { type: 'integer' },
						completedAt: { type: 'integer' },
						metadata: { type: 'object' },
						route: {
							type: 'object',
							description: 'Route taken for outbound payments',
							properties: {
								hops: {
									type: 'array',
									items: {
										type: 'object',
										properties: {
											pubkey: { type: 'string' },
											shortChannelId: { type: 'string' },
											feeMsat: {
												type: 'integer',
												description:
													'Fee this hop kept, in msat: what it received less what it forwarded. 0 at the final hop.'
											}
										}
									}
								},
								totalFeeMsat: { type: 'integer' },
								hopCount: { type: 'integer' }
							}
						}
					}
				},
				InvoiceInfo: {
					type: 'object',
					properties: {
						bolt11: { type: 'string' },
						paymentHash: { type: 'string' },
						paymentSecret: {
							type: 'string',
							description:
								'Payment secret (hex) for correlating incoming payments'
						},
						amountSats: { type: 'integer' },
						description: { type: 'string' },
						expiry: { type: 'integer' },
						createdAt: { type: 'integer' },
						status: { type: 'string', enum: ['PENDING', 'PAID', 'EXPIRED'] }
					}
				},
				HoldInvoiceInfo: {
					type: 'object',
					properties: {
						paymentHash: { type: 'string' },
						bolt11: { type: 'string' },
						state: {
							type: 'string',
							enum: ['OPEN', 'ACCEPTED', 'SETTLED', 'CANCELLED']
						},
						heldAmountMsat: {
							type: 'string',
							description: 'Total msat currently parked'
						},
						htlcCount: { type: 'integer' },
						amountSats: { type: 'integer' },
						description: { type: 'string' },
						expiry: { type: 'integer' },
						createdAt: { type: 'integer' },
						minFinalCltvExpiry: {
							type: 'integer',
							description:
								'The final-CLTV delta the invoice advertised in its c tag and the final hop enforces on every arriving HTLC (issue #770)'
						},
						earliestExpiry: {
							type: 'integer',
							nullable: true,
							description:
								'Earliest absolute cltv_expiry over the committed parked parts; null before any part is committed. Verify this against the on-chain refund timeout before funding a swap'
						},
						cancelMarginBlocks: {
							type: 'integer',
							description:
								'Blocks before earliestExpiry at which the CLTV sweeper cancels the hold'
						},
						cancelHeight: {
							type: 'integer',
							nullable: true,
							description:
								'earliestExpiry minus cancelMarginBlocks: the first height the sweeper fails the parked parts back; null before any part is committed'
						},
						auxiliary: {
							type: 'boolean',
							description:
								'Present, and true, only while a parked part of the set is an asset HTLC and after such a set settled. heldAmountMsat is then what the node holds for those HTLCs, which is what the asset provider said they are worth. Absent on every other row.'
						}
					}
				},
				SwapsStatus: {
					type: 'object',
					properties: {
						enabled: { type: 'boolean' },
						fee: {
							type: 'object',
							properties: {
								flatFeeSat: { type: 'integer' },
								feePpm: { type: 'integer' }
							}
						},
						limits: {
							type: 'object',
							properties: {
								minSwapSat: { type: 'integer' },
								maxSwapSat: { type: 'integer' },
								maxTotalExposureSat: { type: 'integer' },
								maxConcurrentSwaps: { type: 'integer' }
							}
						},
						timeouts: {
							type: 'object',
							properties: {
								refundDeltaBlocks: { type: 'integer' },
								fundingConfirmations: { type: 'integer' },
								resolutionConfirmations: { type: 'integer' }
							}
						},
						counts: {
							type: 'object',
							additionalProperties: { type: 'integer' },
							description: 'Swaps per ledger state'
						},
						exposedSat: {
							type: 'integer',
							description: 'Principal at risk on chain right now'
						},
						exposedCount: { type: 'integer' },
						submarine: {
							type: 'object',
							description:
								'The on-chain to Lightning direction (issue #743): the same shape, with claimSafetyBlocks and paymentMaxFeePpm among the timeouts; enabled false when that direction is off',
							properties: {
								enabled: { type: 'boolean' },
								fee: {
									type: 'object',
									properties: {
										flatFeeSat: { type: 'integer' },
										feePpm: { type: 'integer' }
									}
								},
								limits: {
									type: 'object',
									properties: {
										minSwapSat: { type: 'integer' },
										maxSwapSat: { type: 'integer' },
										maxTotalExposureSat: { type: 'integer' },
										maxConcurrentSwaps: { type: 'integer' }
									}
								},
								timeouts: {
									type: 'object',
									properties: {
										refundDeltaBlocks: { type: 'integer' },
										fundingConfirmations: { type: 'integer' },
										resolutionConfirmations: { type: 'integer' },
										claimSafetyBlocks: { type: 'integer' },
										paymentMaxFeePpm: { type: 'integer' }
									}
								},
								counts: {
									type: 'object',
									additionalProperties: { type: 'integer' }
								},
								exposedSat: {
									type: 'integer',
									description:
										'Lightning principal paid out and not yet claimed on chain'
								},
								exposedCount: { type: 'integer' }
							}
						}
					}
				},
				SwapRecord: {
					type: 'object',
					description:
						'One swap ledger row. Amounts are decimal strings, hashes and keys hex. Reverse states: CREATED, HELD, FUNDING, FUNDING_BROADCAST, FUNDED, CLAIMED, SETTLED, REFUND_PENDING, REFUNDED, EXPOSED, CANCELLED, FAILED. Submarine states: CREATED, FUNDING_SEEN, FUNDED, FUNDING_LOST, PAYING, PAYMENT_UNRESOLVED, PREIMAGE_KNOWN, CLAIM_BROADCAST, CLAIM_CONFIRMED, PAYMENT_FAILED, EXPOSED, CANCELLED, FAILED',
					properties: {
						id: { type: 'string' },
						state: { type: 'string' },
						direction: { type: 'string' },
						peerNodeIdHex: { type: 'string' },
						paymentHashHex: { type: 'string' },
						refundHeight: { type: 'integer' },
						address: { type: 'string' },
						onchainSat: { type: 'string' },
						invoiceMsat: { type: 'string' },
						totalFeeSat: { type: 'string' },
						fundingTxid: { type: 'string' },
						fundingVout: { type: 'integer' },
						fundingHeight: { type: 'integer' },
						refundTxid: { type: 'string' },
						claimTxid: { type: 'string' },
						paymentMaxCltvExpiryHeight: { type: 'integer' },
						preimageHex: { type: 'string' },
						holdCancelReason: { type: 'string' },
						failureReason: { type: 'string' }
					}
				},
				JitStatus: {
					type: 'object',
					properties: {
						enabled: { type: 'boolean' },
						client: {
							type: 'object',
							properties: {
								maxFlatFeeSat: { type: 'integer' },
								maxFeePpm: { type: 'integer' }
							}
						},
						lsp: {
							type: 'object',
							nullable: true,
							properties: {
								flatFeeSat: { type: 'integer' },
								feePpm: { type: 'integer' },
								maxClientFundingSats: { type: 'integer' },
								maxConcurrentFundings: { type: 'integer' },
								maxTotalFundingSats: { type: 'integer', nullable: true },
								maxLiveIntentsPerPeer: { type: 'integer' },
								maxLiveIntents: { type: 'integer' },
								reservedSats: { type: 'integer' },
								frontedSats: { type: 'integer' },
								liveIntents: { type: 'integer' },
								heldParts: { type: 'integer' },
								fundingsInFlight: { type: 'integer' }
							}
						}
					}
				},
				JitQuote: {
					type: 'object',
					properties: {
						lspPubkey: { type: 'string' },
						amountSats: { type: 'integer', nullable: true },
						accepted: { type: 'boolean' },
						reason: { type: 'string', nullable: true },
						flatFeeSat: { type: 'integer' },
						feePpm: { type: 'integer' },
						feeSats: { type: 'integer' },
						maxClientFundingSats: { type: 'integer' },
						fundingSats: { type: 'integer' },
						withinCeilings: { type: 'boolean' },
						client: {
							type: 'object',
							properties: {
								maxFlatFeeSat: { type: 'integer' },
								maxFeePpm: { type: 'integer' }
							}
						},
						skipped: {
							type: 'array',
							description:
								'Steered quotes only: the primaries passed over before this one',
							items: { $ref: '#/components/schemas/ReceiveSteerSkip' }
						}
					}
				},
				ReceiveSteerSkip: {
					type: 'object',
					description:
						"Why a steered receive passed one ranked primary over. stage budget means it was not tried: the walk's budget ran out before it",
					properties: {
						pubkey: { type: 'string' },
						rank: { type: 'integer', description: '1-based configured rank' },
						stage: { type: 'string', enum: ['connect', 'attempt', 'budget'] },
						code: { type: 'string' },
						message: { type: 'string' }
					}
				},
				DirectFundingConfig: {
					type: 'object',
					properties: {
						lspPubkey: {
							type: 'string',
							nullable: true,
							description:
								'The liquidity peer a direct-funded channel is negotiated with when the request bound no peer of its own (issue #1922). Null means those requests are not served'
						},
						lspHost: { type: 'string', nullable: true },
						lspPort: { type: 'integer', nullable: true },
						targetInboundSat: {
							type: 'integer',
							description:
								'Inbound the operator would like bought alongside. Recorded and reported; nothing consumes it yet'
						},
						trusted: {
							type: 'boolean',
							description: 'Whether a direct-funded open may go zero-conf'
						},
						allowSplice: {
							type: 'boolean',
							description:
								'Whether a paired (trusted) payer is served by splicing the existing channel with the liquidity peer instead of opening a second one. On its own it leaves anonymous payers on the new confirmed channel path; allowUnpairedSplice extends it'
						},
						allowUnpairedSplice: {
							type: 'boolean',
							description:
								'Whether an anonymous (unpaired) payer whose coin is confirmed is served by splicing the existing channel too. That splice locks at unpairedSpliceDepth confirmations rather than at broadcast, whatever the channel type; an anonymous payer with an unconfirmed coin still gets a new confirmed channel'
						},
						unpairedSpliceDepth: {
							type: 'integer',
							description:
								"Confirmations an anonymous payer's splice waits for before it locks, 1..2016. Default 3, the ordinary channel's confirmation depth"
						},
						minAmountSat: {
							type: 'integer',
							description:
								'Smallest offer served, never below the 5000 sat protocol floor'
						}
					}
				},
				Primaries: {
					type: 'object',
					properties: {
						fillThresholdSat: {
							type: 'integer',
							nullable: true,
							description:
								'Sats a primary is filled to before receives move on. Null means no cap'
						},
						primaries: {
							type: 'array',
							description: 'Rank order, highest first',
							items: { $ref: '#/components/schemas/Primary' }
						},
						receiveTarget: {
							type: 'string',
							nullable: true,
							description:
								'The pubkey a receive with no peer named would go to. Null with no primaries'
						}
					}
				},
				Primary: {
					type: 'object',
					properties: {
						pubkey: { type: 'string' },
						rank: { type: 'integer', description: '1 is the highest rank' },
						host: { type: 'string', nullable: true },
						port: { type: 'integer', nullable: true },
						uri: { type: 'string', nullable: true },
						thresholdSat: {
							type: 'integer',
							nullable: true,
							description: 'The fill threshold that applies to this primary'
						},
						balanceSat: {
							type: 'integer',
							description:
								'Our local balance summed over our usable channels with it'
						},
						channelCount: {
							type: 'integer',
							description: 'Usable channels with it; 0 means none yet'
						},
						belowThreshold: { type: 'boolean' },
						isReceiveTarget: { type: 'boolean' },
						selectionOrder: {
							type: 'integer',
							description:
								'1-based position in the order a receive tries the primaries'
						}
					}
				},
				DirectFundingReceived: {
					type: 'object',
					properties: {
						receiptHash: {
							type: 'string',
							description:
								'The paymentHash the request was minted with, and the first field of its envelope'
						},
						requestId: { type: 'string' },
						offerId: { type: 'string' },
						fundingTxid: {
							type: 'string',
							description:
								'The splice or open transaction the payment went into'
						},
						channelId: { type: 'string' },
						splice: {
							type: 'boolean',
							description:
								'A splice into an existing channel rather than a new open'
						},
						amountSat: {
							type: 'string',
							description: 'Decimal satoshis the payment funded'
						},
						status: { type: 'string', enum: ['PAID', 'REVERTED'] },
						paidAt: {
							type: 'integer',
							description: 'When the receipt was revealed, ms since epoch'
						},
						lockedAt: {
							type: 'integer',
							description:
								"When this node saw the funding lock, ms since epoch: the channel recorded fundingTxid as locked (channel_ready for an open, splice_locked for a splice, both sent and received). Absent until then; kept within the record's retention after the channel closes, and on a record later marked REVERTED. For a lock from before this version, the first start that recorded it. On a zero-conf channel a lock comes before the funding confirms, so this is not proof of confirmation (issue #1899)"
						},
						updatedAt: { type: 'integer' }
					}
				},
				DirectFundingPrepareResult: {
					type: 'object',
					properties: {
						requestId: { type: 'string' },
						receiverNodeId: { type: 'string' },
						amountSat: {
							type: 'integer',
							nullable: true,
							description:
								'Null when the request leaves the amount to the payer'
						},
						expiresAt: {
							type: 'integer',
							description: 'Milliseconds since epoch'
						},
						connection: {
							type: 'string',
							enum: ['connected', 'connecting', 'awaiting_receiver', 'none']
						},
						peerNodeId: {
							type: 'string',
							description:
								'The node the connection is to. Absent when connection is none'
						}
					}
				},
				DirectFundingSendResult: {
					type: 'object',
					properties: {
						offerId: { type: 'string' },
						spentTxid: { type: 'string' },
						spentVout: { type: 'integer' },
						amountSat: { type: 'integer' },
						fundingTxid: { type: 'string' },
						attested: {
							type: 'boolean',
							description:
								'True once the receiver node-key attestation over the funding output verified against the node the payment request named'
						},
						receiptPreimageHex: {
							type: 'string',
							nullable: true,
							description:
								'The delivery receipt. Null when it did not arrive in time, which is not a failure: delivery is chain-atomic by then'
						},
						rawTxHex: { type: 'string' },
						broadcastTxHex: { type: 'string' },
						status: {
							type: 'string',
							enum: [
								'CREATED',
								'OFFERED',
								'SIGNED_PENDING',
								'MEMPOOL_SEEN',
								'CONFIRMED',
								'ABORTED',
								'FAILED'
							]
						},
						caveat: {
							type: 'string',
							description:
								'What went wrong AFTER the witness left. The call resolves in that case, so this is the only place a caller learns of it'
						}
					}
				},
				OfferInfo: {
					type: 'object',
					properties: {
						offerId: { type: 'string' },
						description: { type: 'string' },
						encoded: { type: 'string' },
						amountSats: { type: 'integer' },
						issuer: { type: 'string' },
						issuerId: { type: 'string' },
						quantityMax: { type: 'integer' },
						absoluteExpiry: { type: 'integer' }
					}
				},
				NodeStats: {
					type: 'object',
					properties: {
						totalPaymentsSent: { type: 'integer' },
						totalPaymentsReceived: { type: 'integer' },
						totalPaymentsFailed: { type: 'integer' },
						totalSatsSent: { type: 'integer' },
						totalSatsReceived: { type: 'integer' },
						totalFeesPaid: { type: 'integer' },
						successRate: { type: 'number' },
						uptimeMs: { type: 'integer' },
						windowMs: {
							type: 'integer',
							description:
								'Time window in milliseconds (present only when window query param is specified)'
						},
						avgPaymentTimeSec: {
							type: 'number',
							description:
								'Average payment completion time in seconds (present only when completed payments with timing data exist)'
						},
						avgFeePct: {
							type: 'number',
							description:
								'Average fee as percentage of payment amount (present only when completed payments with fee data exist)'
						}
					}
				},
				PaymentProof: {
					type: 'object',
					properties: {
						payAll: { $ref: '#/components/schemas/PayAllPayment' },
						paymentHash: { type: 'string' },
						preimage: { type: 'string' },
						amountSats: { type: 'number' },
						completedAt: { type: 'number' },
						invoice: { type: 'string' },
						hopCount: { type: 'number' },
						feeSats: { type: 'number' }
					},
					required: ['paymentHash', 'preimage', 'amountSats', 'completedAt']
				},
				PaymentProofVerification: {
					type: 'object',
					properties: {
						valid: {
							type: 'boolean',
							description: 'Whether the preimage matches the payment hash'
						},
						proof: { $ref: '#/components/schemas/PaymentProof' },
						error: {
							type: 'string',
							description: 'Error message if verification failed'
						}
					},
					required: ['valid']
				},
				RouteEstimate: {
					type: 'object',
					properties: {
						feeSats: {
							type: 'integer',
							description:
								'Route fee rounded up to whole sats, so it is safe to pass as maxFeeSats'
						},
						feeMsat: {
							type: 'string',
							description: 'Exact route fee in msat, as a decimal string'
						},
						hops: { type: 'integer' },
						cltvDelta: { type: 'integer' }
					}
				},
				GraphInfo: {
					type: 'object',
					properties: {
						nodeCount: { type: 'integer' },
						channelCount: { type: 'integer' },
						lastSyncAt: {
							type: 'integer',
							description:
								'Epoch ms of the last gossip/RGS sync this session, if any'
						}
					}
				},
				GraphChannelPolicy: {
					type: 'object',
					description: "One direction's routing policy from a channel_update",
					properties: {
						feeBaseMsat: { type: 'integer' },
						feeProportionalMillionths: { type: 'integer' },
						cltvExpiryDelta: { type: 'integer' },
						htlcMinimumMsat: {
							type: 'string',
							description: 'Msat as decimal string'
						},
						htlcMaximumMsat: {
							type: 'string',
							description: 'Msat as decimal string'
						},
						disabled: { type: 'boolean' },
						lastUpdate: {
							type: 'integer',
							description: 'channel_update timestamp (seconds)'
						}
					}
				},
				GraphChannelInfo: {
					type: 'object',
					properties: {
						shortChannelId: {
							type: 'string',
							description: '<block>x<txIndex>x<outputIndex>'
						},
						node1Pubkey: { type: 'string' },
						node2Pubkey: { type: 'string' },
						capacitySats: {
							type: 'integer',
							description:
								'Best-known lower bound from htlc_maximum_msat (capacity is not gossiped)'
						},
						node1Policy: {
							$ref: '#/components/schemas/GraphChannelPolicy'
						},
						node2Policy: {
							$ref: '#/components/schemas/GraphChannelPolicy'
						}
					}
				},
				GraphNodeInfo: {
					type: 'object',
					properties: {
						pubkey: { type: 'string' },
						alias: { type: 'string' },
						color: { type: 'string' },
						addresses: {
							type: 'array',
							items: {
								type: 'object',
								properties: {
									type: { type: 'integer' },
									host: { type: 'string' },
									port: { type: 'integer' }
								}
							}
						},
						featuresHex: { type: 'string' },
						lastUpdate: {
							type: 'integer',
							description: 'node_announcement timestamp (seconds)'
						},
						channelCount: { type: 'integer' },
						channels: { type: 'array', items: { type: 'string' } }
					}
				},
				RouteHop: {
					type: 'object',
					properties: {
						pubkey: { type: 'string' },
						shortChannelId: {
							type: 'string',
							description:
								'<block>x<txIndex>x<outputIndex> (16-char hex also accepted on input)'
						},
						amountToForwardMsat: {
							type: 'string',
							description: 'Msat as decimal string'
						},
						outgoingCltvValue: {
							type: 'integer',
							description:
								'RELATIVE CLTV delta from pathfinding (absolute height added at send)'
						},
						feeMsat: {
							type: 'string',
							description: 'Fee this hop charges, msat as decimal string'
						},
						cltvExpiryDelta: { type: 'integer' }
					},
					required: [
						'pubkey',
						'shortChannelId',
						'amountToForwardMsat',
						'outgoingCltvValue'
					]
				},
				RouteQueryResult: {
					type: 'object',
					properties: {
						destination: { type: 'string' },
						amountSats: { type: 'integer' },
						hops: {
							type: 'array',
							items: { $ref: '#/components/schemas/RouteHop' }
						},
						totalAmountMsat: { type: 'string' },
						totalFeeMsat: { type: 'string' },
						totalCltvDelta: { type: 'integer' },
						finalCltvExpiry: { type: 'integer' }
					}
				},
				OnchainSweepInfo: {
					type: 'object',
					required: [
						'requestId',
						'address',
						'status',
						'debitSats',
						'createdAt'
					],
					properties: {
						requestId: { type: 'string' },
						address: { type: 'string' },
						status: {
							type: 'string',
							enum: [
								'preparing',
								'prepared',
								'submitted',
								'confirmed',
								'cancelling',
								'cancelled'
							]
						},
						debitSats: { type: 'integer' },
						amountSats: { type: 'integer' },
						feeSats: { type: 'integer' },
						satsPerVbyte: { type: 'number' },
						txid: { type: 'string' },
						createdAt: { type: 'integer' },
						broadcastAccepted: { type: 'boolean' },
						error: { type: 'string' }
					}
				},
				GuardianLocator: {
					type: 'object',
					required: ['guardianId', 'url'],
					properties: {
						guardianId: { type: 'string' },
						url: { type: 'string' }
					}
				},
				CapsuleHead: {
					type: 'object',
					required: ['writerEpoch', 'latestSequence'],
					properties: {
						writerEpoch: { type: 'string', description: 'Decimal' },
						latestSequence: { type: 'string', description: 'Decimal' }
					}
				},
				OfflineReceiveBolt11: {
					type: 'object',
					required: [
						'kind',
						'bolt11',
						'paymentHash',
						'amountSats',
						'expiresAt',
						'offlineReceive'
					],
					properties: {
						kind: { type: 'string', enum: ['bolt11'] },
						bolt11: { type: 'string' },
						paymentHash: { type: 'string' },
						amountSats: { type: 'integer' },
						expiresAt: { type: 'integer', description: 'Unix ms' },
						offlineReceive: { type: 'boolean', enum: [true] },
						k: { type: 'integer', description: 'Set when this call minted it' },
						amountMsat: {
							type: 'string',
							nullable: true,
							description: 'Decimal msat, set when this call minted it'
						},
						concurrent: { type: 'boolean' },
						concurrentVersion: { type: 'integer', enum: [1, 2] }
					}
				},
				FforEpoch: {
					type: 'object',
					required: [
						'channelId',
						'role',
						'state',
						'epochId',
						'peerNodeId',
						'variant',
						'concurrent',
						'snapshotSeq',
						'capabilityHold',
						'budgetMsat',
						'numSlots',
						'hashChain',
						'witnessPeers',
						'settlementDeadline',
						'voucherExpiry',
						'feeBaseMsat',
						'feeProportionalMillionths',
						'epochStartHeight',
						'activationHash',
						'slots',
						'witnesses',
						'settledBitmap',
						'abortReason',
						'activationMismatch',
						'closeSent'
					],
					properties: {
						channelId: { type: 'string' },
						role: { type: 'string', enum: ['R', 'S'] },
						state: {
							type: 'string',
							enum: [
								'NEGOTIATING',
								'VOUCHERS_COMMITTED',
								'ACTIVATING',
								'ACTIVE',
								'DRAINING',
								'CLOSED',
								'ABORTED'
							]
						},
						epochId: { type: 'string' },
						peerNodeId: { type: 'string' },
						variant: { type: 'integer', description: '4 is Variant D' },
						concurrent: { type: 'boolean' },
						concurrentVersion: { type: 'integer', enum: [1, 2] },
						snapshotSeq: {
							type: 'string',
							nullable: true,
							description:
								'Decimal; "0" with no snapshot, null when the stored snapshot does not decode'
						},
						capabilityHold: { type: 'boolean' },
						budgetMsat: { type: 'string', description: 'Decimal msat' },
						numSlots: { type: 'integer' },
						hashChain: { type: 'boolean' },
						witnessPeers: { type: 'array', items: { type: 'string' } },
						settlementDeadline: {
							type: 'integer',
							description: 'Block height'
						},
						voucherExpiry: { type: 'integer', description: 'Block height' },
						feeBaseMsat: { type: 'integer' },
						feeProportionalMillionths: { type: 'integer' },
						epochStartHeight: { type: 'integer', nullable: true },
						activationHash: { type: 'string', nullable: true },
						slots: {
							type: 'array',
							items: {
								type: 'object',
								required: ['k', 'amountMsat', 'paymentHash', 'state'],
								properties: {
									k: { type: 'integer' },
									amountMsat: { type: 'string', description: 'Decimal msat' },
									paymentHash: { type: 'string', nullable: true },
									state: {
										type: 'string',
										enum: [
											'unissued',
											'exposed',
											'settled',
											'unsettled',
											'settling',
											'unused',
											'redeemed',
											'cancelled'
										]
									},
									bolt11: { type: 'string' }
								}
							}
						},
						witnesses: {
							type: 'array',
							items: {
								type: 'object',
								required: [
									'witnessNodeId',
									'mailboxId',
									'retentionUntil',
									'acknowledged'
								],
								properties: {
									witnessNodeId: { type: 'string' },
									mailboxId: { type: 'string' },
									retentionUntil: { type: 'integer' },
									acknowledged: { type: 'boolean' }
								}
							}
						},
						settledBitmap: { type: 'string', nullable: true },
						abortReason: {
							type: 'integer',
							nullable: true,
							description:
								'OPERATOR 0, TIMEOUT 1, TERMS_REFUSED 2, BOOK_MISMATCH 3, COMMIT_MISMATCH 4, VOUCHER_ROUND_FAILED 5, DISCONNECT 6, PROTOCOL_ERROR 7'
						},
						activationMismatch: { type: 'boolean' },
						closeSent: { type: 'boolean' }
					}
				},
				TxInfo: {
					type: 'object',
					properties: {
						txid: { type: 'string' },
						hex: { type: 'string' }
					}
				},
				BoostResult: {
					type: 'object',
					properties: {
						txid: {
							type: 'string',
							description: 'Replacement (RBF) or child (CPFP) txid'
						},
						hex: { type: 'string' },
						boostType: { type: 'string', enum: ['rbf', 'cpfp'] },
						feeSats: { type: 'integer' },
						originalTxid: { type: 'string' }
					}
				},
				BoostableTransactions: {
					type: 'object',
					properties: {
						rbf: {
							type: 'array',
							items: { $ref: '#/components/schemas/OnchainTxInfo' }
						},
						cpfp: {
							type: 'array',
							items: { $ref: '#/components/schemas/OnchainTxInfo' }
						}
					}
				},
				ConsolidateResult: {
					type: 'object',
					properties: {
						txid: { type: 'string' },
						hex: { type: 'string' },
						utxosConsolidated: { type: 'integer' },
						address: {
							type: 'string',
							description: 'Fresh wallet address holding the merged output'
						},
						feeSats: { type: 'integer' }
					}
				},
				SpliceResult: {
					type: 'object',
					description:
						'A started splice. Refusals are answered as failure envelopes with their own status, so `ok` is always true here.',
					properties: {
						ok: { type: 'boolean', enum: [true] }
					}
				},
				ChannelSendQuoteChannel: {
					type: 'object',
					required: [
						'channelId',
						'debitSats',
						'feeSats',
						'oldCapacitySats',
						'newCapacitySats'
					],
					properties: {
						channelId: { type: 'string' },
						debitSats: { type: 'integer' },
						feeSats: { type: 'integer' },
						oldCapacitySats: { type: 'integer' },
						newCapacitySats: { type: 'integer' }
					}
				},
				ChannelSendQuote: {
					type: 'object',
					description:
						'The plan a channel send would run (issue #1922), valid until expiresAt.',
					required: [
						'quoteId',
						'kind',
						'address',
						'amountSats',
						'feeSats',
						'totalSats',
						'feeratePerkw',
						'channels',
						'skipped',
						'expiresAt'
					],
					properties: {
						quoteId: { type: 'string' },
						kind: { type: 'string', enum: ['single', 'composite'] },
						address: { type: 'string' },
						amountSats: { type: 'integer' },
						feeSats: { type: 'integer' },
						totalSats: {
							type: 'integer',
							description: 'amountSats + feeSats, what the spend limits count'
						},
						feeratePerkw: { type: 'integer' },
						channels: {
							type: 'array',
							items: { $ref: '#/components/schemas/ChannelSendQuoteChannel' }
						},
						skipped: {
							type: 'array',
							items: {
								type: 'object',
								properties: {
									channelId: { type: 'string' },
									reason: { type: 'string' }
								}
							}
						},
						expiresAt: { type: 'integer' }
					}
				},
				ChannelSendStatus: {
					type: 'object',
					description:
						'A channel send that was executed, or a composite found without a quote after a restart (issue #1922).',
					required: [
						'id',
						'kind',
						'stage',
						'amountSats',
						'feeSats',
						'startedAt'
					],
					properties: {
						id: { type: 'string' },
						kind: { type: 'string', enum: ['single', 'composite'] },
						stage: {
							type: 'string',
							enum: [
								'STARTED',
								'PLANNED',
								'NEGOTIATING',
								'COMMITTED',
								'PEERS_SIGNED',
								'RELEASED',
								'BROADCAST',
								'LOCKED',
								'ABORTED',
								'CONFLICTED'
							]
						},
						address: { type: 'string' },
						amountSats: { type: 'integer' },
						feeSats: { type: 'integer' },
						channelId: { type: 'string' },
						compositeId: { type: 'string' },
						txid: { type: 'string' },
						reason: { type: 'string' },
						startedAt: { type: 'integer' },
						record: {
							type: 'object',
							description: 'The composite record, as stored'
						}
					}
				},
				BootstrapPeerInfo: {
					type: 'object',
					properties: {
						pubkey: { type: 'string' },
						host: { type: 'string' },
						port: { type: 'integer' }
					}
				},
				TrustedPeerInfo: {
					type: 'object',
					properties: {
						pubkey: { type: 'string' },
						trusted: { type: 'boolean' }
					}
				},
				LiquiditySnapshot: {
					type: 'object',
					properties: {
						totalLocalBalanceSats: {
							type: 'integer',
							description: 'Total outbound capacity in satoshis'
						},
						totalRemoteBalanceSats: {
							type: 'integer',
							description: 'Total inbound capacity in satoshis'
						},
						totalCapacitySats: {
							type: 'integer',
							description: 'Total channel capacity in satoshis'
						},
						channelCount: {
							type: 'integer',
							description: 'Total number of channels'
						},
						activeChannelCount: {
							type: 'integer',
							description: 'Number of NORMAL channels'
						},
						outboundLiquidityPct: {
							type: 'integer',
							description: 'Outbound liquidity percentage (0-100)'
						},
						inboundLiquidityPct: {
							type: 'integer',
							description: 'Inbound liquidity percentage (0-100)'
						},
						reserveSats: {
							type: 'integer',
							description:
								'Total local balance held back as channel reserve, unspendable (sats)'
						},
						sendableSats: {
							type: 'integer',
							description:
								'Legacy local balance above the reserve (sats), excluding commitment costs and other send buffers; zero while below the reserve'
						},
						maxSendableSats: {
							type: 'integer',
							description:
								'Sum of available channel outbound debit ceilings, floored to sats after summing msat, before routing fees and route HTLC limits; may require multiple parts'
						},
						recommendations: {
							type: 'array',
							items: { $ref: '#/components/schemas/LiquidityRecommendation' },
							description: 'Actionable recommendations'
						}
					}
				},
				RebalancePlan: {
					type: 'object',
					properties: {
						fromChannelId: {
							type: 'string',
							description: 'Channel to push liquidity out of'
						},
						toChannelId: {
							type: 'string',
							description: 'Channel to pull liquidity in on'
						},
						amountSats: { type: 'integer' },
						reason: { type: 'string' }
					},
					required: ['fromChannelId', 'toChannelId', 'amountSats', 'reason']
				},
				AdvisorRecommendations: {
					allOf: [
						{ $ref: '#/components/schemas/LiquiditySnapshot' },
						{
							type: 'object',
							properties: {
								rebalancePlan: {
									type: 'array',
									items: { $ref: '#/components/schemas/RebalancePlan' },
									description:
										'Circular rebalances the executor would run (nothing is executed by this endpoint)'
								}
							}
						}
					]
				},
				RebalanceResult: {
					type: 'object',
					properties: {
						paymentHash: { type: 'string' },
						amountSats: { type: 'integer' },
						feeMsat: {
							type: 'string',
							description: 'Routing fee paid, msat as decimal string'
						},
						feeSats: { type: 'integer' },
						hops: { type: 'integer' }
					},
					required: ['paymentHash', 'amountSats', 'feeMsat', 'feeSats', 'hops']
				},
				RebalanceExecutionSummary: {
					type: 'object',
					properties: {
						attempts: {
							type: 'array',
							items: {
								type: 'object',
								properties: {
									fromChannelId: { type: 'string' },
									toChannelId: { type: 'string' },
									amountSats: { type: 'integer' },
									status: {
										type: 'string',
										enum: ['SUCCEEDED', 'FAILED', 'SKIPPED_BUDGET']
									},
									feeMsat: { type: 'string' },
									error: { type: 'string' }
								}
							}
						},
						succeeded: { type: 'integer' },
						failed: { type: 'integer' },
						skippedBudget: { type: 'integer' },
						feeSpentMsat: {
							type: 'string',
							description:
								'Fees spent by this run, msat as decimal string. An attempt whose wait timed out counts at its fee cap'
						},
						budgetRemainingMsat: {
							type: 'string',
							description: 'Remaining budget for the current UTC day'
						}
					}
				},
				LiquidityRecommendation: {
					type: 'object',
					properties: {
						type: {
							type: 'string',
							enum: ['OPEN_CHANNEL', 'CLOSE_CHANNEL', 'REBALANCE_NEEDED']
						},
						priority: {
							type: 'string',
							enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO']
						},
						reason: {
							type: 'string',
							description: 'Human-readable explanation'
						},
						channelId: {
							type: 'string',
							description: 'Channel ID (for channel-specific recommendations)'
						}
					},
					required: ['type', 'priority', 'reason']
				},
				PorchRelayInfo: {
					type: 'object',
					description: 'One Porch relay, as the node stands with it',
					properties: {
						relay: {
							type: 'string',
							description: 'ws(s)://name, as configured'
						},
						state: {
							type: 'string',
							enum: [
								'stopped',
								'no-links',
								'connecting',
								'ready',
								'refused',
								'unreachable'
							],
							description:
								'ready: registered, so links through this relay work. connecting: on its way. unreachable: the last attempts failed and the node is retrying with backoff. refused: the relay turned the node down (a wrong token, too many links); retried every five minutes. no-links: every link is revoked, so the node stays away from the relay. stopped: not waiting (held, fenced or shut down)'
						},
						idle: {
							type: 'integer',
							description:
								'Connections waiting for a visitor; each takes one and is replaced'
						},
						circuits: {
							type: 'integer',
							description: 'Visitors connected through this relay now'
						},
						lastError: {
							type: 'string',
							description:
								'Why the last attempt failed, while the relay is not ready'
						},
						proxied: {
							type: 'boolean',
							description:
								"True when the node reaches this relay through a SOCKS5 proxy (porchProxy, porchVia tor, or torProxy), so the relay does not see the node's address. False: the relay's operator does, and nobody else"
						}
					},
					required: ['relay', 'state', 'idle', 'circuits', 'proxied']
				},
				PorchLinkInfo: {
					type: 'object',
					description:
						'One link the node can be reached by through its Porch relays',
					properties: {
						id: {
							type: 'string',
							description: "The link's id (32 hex characters), to revoke it by"
						},
						default: {
							type: 'boolean',
							enum: [true],
							description: 'Present on the link every node has from its seed'
						},
						label: { type: 'string' },
						createdAt: {
							type: 'integer',
							description: "Creation time (ms). The seed's link has none"
						},
						uris: {
							type: 'array',
							items: { type: 'string' },
							description:
								'pubkey@wss://relay/v1/p/<route>, one per relay in the configured order. Any of them reaches the node'
						}
					},
					required: ['id', 'uris']
				},
				PorchLinksInfo: {
					type: 'object',
					properties: {
						enabled: {
							type: 'boolean',
							description:
								'False when no Porch relay is configured; the lists are then empty'
						},
						listening: {
							type: 'boolean',
							description:
								'True while the node waits at its relays. False while a recovery mode holds the listener, on a fenced node, and when Porch is off; porchListenError on GET /info says which'
						},
						links: {
							type: 'array',
							items: { $ref: '#/components/schemas/PorchLinkInfo' }
						},
						relays: {
							type: 'array',
							items: { $ref: '#/components/schemas/PorchRelayInfo' }
						},
						problem: {
							type: 'string',
							description:
								"Present when the stored links could not be read. None is served until one is made, and the seed's link stays revoked"
						}
					},
					required: ['enabled', 'listening', 'links', 'relays']
				},
				WebhookRegistration: {
					type: 'object',
					properties: {
						id: { type: 'string', description: 'Unique webhook ID' },
						url: { type: 'string', description: 'URL to POST events to' },
						events: {
							type: 'array',
							items: { type: 'string' },
							description: 'Subscribed event types'
						},
						secret: {
							type: 'string',
							description: 'Masked secret (if configured)'
						},
						createdAt: {
							type: 'integer',
							description: 'Registration timestamp (ms)'
						}
					},
					required: ['id', 'url', 'events', 'createdAt']
				},
				QueuedPayment: {
					type: 'object',
					properties: {
						id: { type: 'string', description: 'Unique queue entry ID' },
						bolt11: { type: 'string', description: 'BOLT 11 invoice' },
						priority: {
							type: 'integer',
							description: 'Priority 1 (highest) to 10 (lowest)'
						},
						status: {
							type: 'string',
							enum: [
								'queued',
								'dispatching',
								'completed',
								'failed',
								'cancelled'
							]
						},
						amountSats: {
							type: 'integer',
							description: 'Payment amount in satoshis'
						},
						maxFeeSats: {
							type: 'integer',
							description: 'Maximum fee in satoshis'
						},
						metadata: {
							type: 'object',
							additionalProperties: { type: 'string' }
						},
						error: { type: 'string', description: 'Error message if failed' },
						createdAt: {
							type: 'integer',
							description: 'Creation timestamp (ms)'
						},
						completedAt: {
							type: 'integer',
							description: 'Completion timestamp (ms)'
						}
					},
					required: ['id', 'bolt11', 'priority', 'status', 'createdAt']
				},
				ActionLogEntry: {
					type: 'object',
					properties: {
						category: {
							type: 'string',
							enum: ['payment', 'channel', 'htlc', 'fee', 'peer', 'chain'],
							description: 'Log category'
						},
						action: {
							type: 'string',
							description: 'Action name (e.g. sent, received, ready)'
						},
						timestamp: {
							type: 'integer',
							description: 'Timestamp in milliseconds'
						},
						data: { type: 'object', description: 'Structured event data' }
					},
					required: ['category', 'action', 'timestamp', 'data']
				},
				ReadinessCheck: {
					type: 'object',
					properties: {
						name: { type: 'string' },
						status: { type: 'string', enum: ['PASS', 'WARN', 'FAIL'] },
						severity: { type: 'string', enum: ['CRITICAL', 'WARNING', 'INFO'] },
						message: { type: 'string' }
					},
					required: ['name', 'status', 'severity', 'message']
				},
				ReadinessReport: {
					type: 'object',
					properties: {
						score: {
							type: 'number',
							description: 'Weighted pass rate (0-100)'
						},
						ready: {
							type: 'boolean',
							description: 'True if no CRITICAL checks have failed'
						},
						checks: {
							type: 'array',
							items: { $ref: '#/components/schemas/ReadinessCheck' },
							description: 'Individual readiness checks'
						}
					},
					required: ['score', 'ready', 'checks']
				},
				ChannelHealth: {
					type: 'object',
					properties: {
						channelId: { type: 'string' },
						state: { type: 'string' },
						localBalancePct: {
							type: 'number',
							description: 'Local balance as percentage of capacity (0-100)'
						},
						remoteBalancePct: {
							type: 'number',
							description: 'Remote balance as percentage of capacity (0-100)'
						},
						htlcCount: {
							type: 'integer',
							description: 'Number of active HTLCs'
						},
						maxHtlcs: { type: 'integer', description: 'Maximum HTLCs allowed' },
						capacitySats: {
							type: 'integer',
							description: 'Total channel capacity in satoshis'
						},
						warnings: {
							type: 'array',
							items: {
								type: 'string',
								enum: [
									'LOW_OUTBOUND_LIQUIDITY',
									'LOW_INBOUND_LIQUIDITY',
									'HTLC_SLOTS_NEARLY_FULL',
									'AWAITING_REESTABLISH'
								]
							},
							description: 'Active health warnings'
						}
					}
				},
				PaymentEstimate: {
					type: 'object',
					properties: {
						successProbabilityPct: {
							type: 'integer',
							description: 'Estimated success probability (0-100)'
						},
						estimatedTimeMs: {
							type: 'integer',
							description: 'Estimated settlement time in milliseconds'
						},
						routeQuality: {
							type: 'string',
							enum: ['HIGH', 'MEDIUM', 'LOW'],
							description: 'Route quality assessment'
						},
						warning: {
							type: 'string',
							description: 'Warning message (if any)'
						},
						alternativeAvailable: {
							type: 'boolean',
							description: 'Whether multi-path alternatives exist'
						},
						estimatedFeeSats: {
							type: 'integer',
							description:
								'Estimated routing fee in satoshis, rounded up so it is safe to pass as maxFeeSats'
						},
						estimatedFeeMsat: {
							type: 'string',
							description:
								'Exact estimated routing fee in msat, as a decimal string'
						},
						hopCount: {
							type: 'integer',
							description: 'Number of hops in the route'
						}
					},
					required: [
						'successProbabilityPct',
						'estimatedTimeMs',
						'routeQuality',
						'alternativeAvailable',
						'estimatedFeeSats',
						'estimatedFeeMsat',
						'hopCount'
					]
				},
				RetryPaymentResult: {
					type: 'object',
					properties: {
						paymentHash: { type: 'string' },
						preimage: { type: 'string' },
						amountSats: { type: 'integer' },
						feeSats: { type: 'integer' },
						status: {
							type: 'string',
							enum: ['PENDING', 'COMPLETED', 'FAILED']
						},
						direction: { type: 'string', enum: ['OUTGOING', 'INCOMING'] },
						failureCode: { type: 'integer' },
						failureDescription: { type: 'string' },
						createdAt: { type: 'integer' },
						completedAt: { type: 'integer' },
						metadata: { type: 'object' },
						attempts: {
							type: 'integer',
							description: 'Number of attempts made (1 = first try succeeded)'
						}
					},
					required: [
						'paymentHash',
						'amountSats',
						'status',
						'direction',
						'createdAt',
						'attempts'
					]
				},
				ChannelSuggestion: {
					type: 'object',
					properties: {
						nodeId: {
							type: 'string',
							description: 'Public key of the suggested node'
						},
						alias: { type: 'string', description: 'Node alias (if known)' },
						score: { type: 'integer', description: 'Suggestion score (0-100)' },
						channelCount: {
							type: 'integer',
							description: 'Number of channels the node has'
						},
						totalCapacitySats: {
							type: 'integer',
							description: 'Total capacity in satoshis'
						},
						reason: {
							type: 'string',
							description: 'Human-readable reason for the suggestion'
						}
					},
					required: [
						'nodeId',
						'score',
						'channelCount',
						'totalCapacitySats',
						'reason'
					]
				},
				FeeSnapshot: {
					type: 'object',
					properties: {
						currentSatPerVbyte: {
							type: 'number',
							description: 'Most recent fee rate sample (sat/vByte)'
						},
						trend: {
							type: 'string',
							enum: ['RISING', 'FALLING', 'STABLE'],
							description: 'Fee rate trend over recent samples'
						},
						percentile: {
							type: 'integer',
							description: 'Current rate percentile within buffer (0-100)'
						},
						recommendation: {
							type: 'string',
							enum: ['OPEN_NOW', 'WAIT', 'NEUTRAL'],
							description: 'Channel-open timing recommendation'
						},
						estimatedOpenChannelCostSats: {
							type: 'integer',
							description:
								'Estimated cost to open a channel at current fee rate'
						},
						sampleCount: {
							type: 'integer',
							description: 'Number of fee rate samples in buffer (max 144)'
						},
						minSatPerVbyte: {
							type: 'number',
							description: 'Lowest fee rate in buffer'
						},
						maxSatPerVbyte: {
							type: 'number',
							description: 'Highest fee rate in buffer'
						},
						avgSatPerVbyte: {
							type: 'number',
							description: 'Average fee rate in buffer'
						}
					},
					required: [
						'currentSatPerVbyte',
						'trend',
						'percentile',
						'recommendation',
						'estimatedOpenChannelCostSats',
						'sampleCount',
						'minSatPerVbyte',
						'maxSatPerVbyte',
						'avgSatPerVbyte'
					]
				}
			}
		},
		security: [{ bearerAuth: [] }]
	};

	// Annotate every documented operation with the API key scopes it accepts
	// (from the daemon's route classification). Auth-exempt routes (security:
	// []) have no entry in ROUTE_SCOPES and stay unannotated.
	const paths = spec.paths as Record<string, Record<string, unknown>>;
	for (const [routePath, operations] of Object.entries(paths)) {
		for (const [method, operation] of Object.entries(operations)) {
			wrapSuccessBodies(operation as Record<string, unknown>);
			const routeKey = `${method.toUpperCase()} ${routePath}`;
			if (!(routeKey in ROUTE_SCOPES)) continue;
			(operation as Record<string, unknown>)['x-accepted-scopes'] = [
				...ROUTE_SCOPES[routeKey],
				'admin'
			];
		}
	}

	return spec;
}

/**
 * The daemon sends every JSON success as success()'s { ok: true, result },
 * but the entries above describe only the result, so the envelope goes on
 * here, once per 2xx response.
 */
function wrapSuccessBodies(operation: Record<string, unknown>): void {
	const responses = (operation.responses ?? {}) as Record<
		string,
		{ content?: Record<string, { schema?: Record<string, unknown> }> }
	>;
	for (const [status, response] of Object.entries(responses)) {
		const json = response.content?.['application/json'];
		if (!status.startsWith('2') || !json?.schema) continue;
		json.schema = {
			type: 'object',
			required: ['ok', 'result'],
			properties: {
				ok: { type: 'boolean', enum: [true] },
				result: json.schema
			}
		};
	}
}

function jsonContent(schema: Record<string, unknown>): Record<string, unknown> {
	return {
		'application/json': {
			schema
		}
	};
}

/** A reply that is one always-true flag, such as { closed: true }. */
function flagResult(name: string): Record<string, unknown> {
	return {
		type: 'object',
		required: [name],
		properties: { [name]: { type: 'boolean', enum: [true] } }
	};
}

function bodyContent(fields: Record<string, string>): Record<string, unknown> {
	const properties: Record<string, Record<string, unknown>> = {};
	const required: string[] = [];
	for (const [key, value] of Object.entries(fields)) {
		const isOptional = value.endsWith('?');
		const type = isOptional ? value.slice(0, -1) : value;
		if (type.startsWith('Record<')) {
			properties[key] = {
				type: 'object',
				additionalProperties: { type: 'string' }
			};
		} else {
			properties[key] = { type };
		}
		if (!isOptional) required.push(key);
	}
	return {
		content: {
			'application/json': {
				schema: {
					type: 'object',
					properties,
					...(required.length > 0 ? { required } : {})
				}
			}
		}
	};
}
