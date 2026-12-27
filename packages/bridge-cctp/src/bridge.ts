/** The interface payout adapters call. Nothing here is wired into routing yet. */
import { Connection } from "@solana/web3.js"
import type { BridgeConfig } from "./config.ts"
import type { FetchLike } from "./evm.ts"
import { quoteBridge, reattest, type BridgeQuote } from "./iris.ts"
import { buildBurnTransaction, type BuiltBurn } from "./solana.ts"
import {
	getBridgeStatus,
	type BridgeStatus,
	type ExpectedBurn,
} from "./status.ts"

export interface SolanaToBaseBridge {
	/** How much the sender burns so the recipient gets at least `receiveMinor` (6 decimals). */
	quote(receiveMinor: bigint): Promise<BridgeQuote>
	buildBurn(input: {
		sender: string
		baseRecipient: string
		quote: BridgeQuote
	}): Promise<BuiltBurn>
	status(expected: ExpectedBurn): Promise<BridgeStatus>
	reattest(nonce: string): Promise<void>
}

export function createCctpBridge(
	cfg: BridgeConfig,
	deps: {
		connection?: Pick<Connection, "getLatestBlockhash" | "getSignatureStatuses">
		fetch?: FetchLike
	} = {},
): SolanaToBaseBridge {
	const connection =
		deps.connection ?? new Connection(cfg.solanaRpcUrl, "confirmed")
	const fetchImpl = deps.fetch ?? fetch
	return {
		quote: (receiveMinor) =>
			quoteBridge(cfg, receiveMinor, { fetch: fetchImpl }),
		buildBurn: (input) => buildBurnTransaction({ cfg, connection, ...input }),
		status: (expected) =>
			getBridgeStatus(cfg, expected, { connection, fetch: fetchImpl }),
		reattest: (nonce) => reattest(cfg, nonce, fetchImpl),
	}
}
