/** Circle Iris API: fees, attestations, re-attestation. Public, no key. Limit 40 req/s. */
import { BASE_DOMAIN, SOLANA_DOMAIN, type BridgeConfig } from "./config.ts"
import type { FetchLike } from "./evm.ts"

/** minFinalityThreshold 1000 = Fast Transfer (attested at "confirmed"). */
export const FAST_FINALITY = 1000
export const STANDARD_FINALITY = 2000

export interface BridgeQuote {
	/** Minimum the Base recipient gets. */
	receiveMinor: bigint
	/** What the sender's wallet burns on Solana (6 decimals). */
	burnMinor: bigint
	/** Upper bound for Circle's fees; burnMinor - receiveMinor. */
	maxFeeMinor: bigint
	protocolFeeMinor: bigint
	forwardFeeMinor: bigint
	finalityThreshold: number
	/** Rough time from the signed burn to USDC on Base. Not a guarantee. */
	etaSeconds: number
}

interface FeeRow {
	finalityThreshold: number
	/** Protocol fee in basis points; may be fractional (e.g. 1.3). */
	minimumFee: number
	forwardFee?: { low: number; med: number; high: number }
}

export async function quoteBridge(
	cfg: BridgeConfig,
	receiveMinor: bigint,
	options: { speed?: "fast" | "standard"; fetch?: FetchLike } = {},
): Promise<BridgeQuote> {
	if (receiveMinor <= 0n) throw new Error("amount must be positive")
	const fast = (options.speed ?? "fast") === "fast"
	const threshold = fast ? FAST_FINALITY : STANDARD_FINALITY
	const res = await (options.fetch ?? fetch)(
		`${cfg.irisUrl}/v2/burn/USDC/fees/${SOLANA_DOMAIN}/${BASE_DOMAIN}?forward=true`,
	)
	if (!res.ok) throw new Error(`CCTP fee lookup failed: ${res.status}`)
	const rows = (await res.json()) as FeeRow[]
	const row = rows.find((r) => r.finalityThreshold === threshold)
	if (!row?.forwardFee) {
		throw new Error("CCTP forwarding is not quoted for Solana to Base")
	}
	const forwardFeeMinor = BigInt(Math.ceil(row.forwardFee.high))
	// Work in millionths so fractional basis points stay exact.
	const rate = BigInt(Math.ceil(row.minimumFee * 100))
	const SCALE = 1_000_000n
	const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b
	const burnMinor = ceil((receiveMinor + forwardFeeMinor) * SCALE, SCALE - rate)
	const protocolFeeMinor = ceil(burnMinor * rate, SCALE)
	return {
		receiveMinor,
		burnMinor,
		maxFeeMinor: burnMinor - receiveMinor,
		protocolFeeMinor,
		forwardFeeMinor,
		finalityThreshold: threshold,
		etaSeconds: fast ? 30 : 60,
	}
}

export interface IrisMessage {
	status: "complete" | "pending_confirmations"
	message: string
	attestation: string | null
	delayReason?: string | null
	forwardState?: string | null
	forwardTxHash?: string | null
}

/** Messages for a Solana burn signature; empty while Circle has not indexed it (404). */
export async function fetchMessages(
	cfg: BridgeConfig,
	burnSignature: string,
	fetchImpl: FetchLike = fetch,
): Promise<IrisMessage[]> {
	const res = await fetchImpl(
		`${cfg.irisUrl}/v2/messages/${SOLANA_DOMAIN}?transactionHash=${encodeURIComponent(burnSignature)}`,
	)
	if (res.status === 404) return []
	if (!res.ok) throw new Error(`CCTP attestation lookup failed: ${res.status}`)
	return ((await res.json()) as { messages?: IrisMessage[] }).messages ?? []
}

/** Revives an expired Fast Transfer attestation. The burn is never lost. */
export async function reattest(
	cfg: BridgeConfig,
	nonce: string,
	fetchImpl: FetchLike = fetch,
): Promise<void> {
	const res = await fetchImpl(`${cfg.irisUrl}/v2/reattest/${nonce}`, {
		method: "POST",
	})
	if (!res.ok) throw new Error(`CCTP re-attestation failed: ${res.status}`)
}

export interface DecodedBurnMessage {
	sourceDomain: number
	destinationDomain: number
	nonce: string
	/** bytes32 hex, no 0x. */
	mintRecipient: string
	burnToken: string
	messageSender: string
	amountMinor: bigint
	feeExecutedMinor: bigint
}

/** CCTP V2 header (148 bytes) + burn body. Read from the signed bytes, not Iris' decoded view. */
export function decodeBurnMessage(message: string): DecodedBurnMessage {
	const b = Buffer.from(message.replace(/^0x/, ""), "hex")
	const BODY = 148
	if (b.length < BODY + 228) throw new Error("not a CCTP V2 burn message")
	const hex = (from: number) => b.subarray(from, from + 32).toString("hex")
	const uint = (from: number) => BigInt(`0x${hex(from)}`)
	return {
		sourceDomain: b.readUInt32BE(4),
		destinationDomain: b.readUInt32BE(8),
		nonce: `0x${hex(12)}`,
		burnToken: hex(BODY + 4),
		mintRecipient: hex(BODY + 36),
		amountMinor: uint(BODY + 68),
		messageSender: hex(BODY + 100),
		feeExecutedMinor: uint(BODY + 164),
	}
}
