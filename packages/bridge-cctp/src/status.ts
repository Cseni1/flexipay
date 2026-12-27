/** Stateless status tracking: everything is read from Solana, Circle and Base. */
import type { Connection } from "@solana/web3.js"
import { PublicKey } from "@solana/web3.js"
import { BASE_DOMAIN, SOLANA_DOMAIN, type BridgeConfig } from "./config.ts"
import {
	buildReceiveMessageTx,
	evmAddressToBytes32,
	isNonceUsed,
	readMintReceipt,
	type FetchLike,
	type UnsignedBaseTx,
} from "./evm.ts"
import { decodeBurnMessage, fetchMessages } from "./iris.ts"

export type BridgeState =
	| "awaiting_burn" // signature not seen on Solana yet
	| "burn_failed" // Solana rejected it; nothing left the wallet
	| "awaiting_attestation"
	| "forwarding" // attested, Circle is minting on Base
	| "mint_required" // forwarding failed: send `manualMint` from any Base wallet
	| "delivered" // USDC is at the recipient
	| "mismatch" // the burn is not the one expected; never treat as paid

export interface BridgeStatus {
	state: BridgeState
	/** e.g. insufficient_fee, insufficient_allowance_available. */
	delayReason?: string
	mintTxHash?: string
	/** Set when delivered. */
	receivedMinor?: bigint
	manualMint?: UnsignedBaseTx
	/** Raw attested bytes; keep them for re-attestation and rent reclaim. */
	message?: string
	attestation?: string
	nonce?: string
}

export interface ExpectedBurn {
	burnSignature: string
	sender: string
	baseRecipient: string
	/** From the quote used to build the burn. */
	burnMinor: bigint
	receiveMinor: bigint
}

/**
 * The caller must also make sure one burnSignature is never credited to two payments.
 * Network errors throw: retry later, the state lives on chain.
 */
export async function getBridgeStatus(
	cfg: BridgeConfig,
	expected: ExpectedBurn,
	deps: {
		connection: Pick<Connection, "getSignatureStatuses">
		fetch?: FetchLike
	},
): Promise<BridgeStatus> {
	const fetchImpl = deps.fetch ?? fetch
	const [found] = await fetchMessages(cfg, expected.burnSignature, fetchImpl)
	if (!found) {
		const { value } = await deps.connection.getSignatureStatuses(
			[expected.burnSignature],
			{ searchTransactionHistory: true },
		)
		const status = value[0]
		if (!status) return { state: "awaiting_burn" }
		return { state: status.err ? "burn_failed" : "awaiting_attestation" }
	}

	const delayReason = found.delayReason ?? undefined
	const { message, attestation } = found
	if (
		found.status !== "complete" ||
		!attestation ||
		attestation === "PENDING"
	) {
		return { state: "awaiting_attestation", delayReason }
	}

	const decoded = decodeBurnMessage(message)
	const hex = (b: Uint8Array) => Buffer.from(b).toString("hex")
	if (
		decoded.sourceDomain !== SOLANA_DOMAIN ||
		decoded.destinationDomain !== BASE_DOMAIN ||
		decoded.burnToken !== hex(new PublicKey(cfg.solanaUsdcMint).toBytes()) ||
		decoded.messageSender !== hex(new PublicKey(expected.sender).toBytes()) ||
		decoded.mintRecipient !==
			hex(evmAddressToBytes32(expected.baseRecipient)) ||
		decoded.amountMinor !== expected.burnMinor ||
		decoded.amountMinor - decoded.feeExecutedMinor < expected.receiveMinor
	) {
		return { state: "mismatch" }
	}

	const base = { message, attestation, nonce: decoded.nonce, delayReason }
	const mintTxHash = found.forwardTxHash ?? undefined
	const delivered = (): BridgeStatus => ({
		...base,
		state: "delivered",
		mintTxHash,
		receivedMinor: decoded.amountMinor - decoded.feeExecutedMinor,
	})
	const mintRequired: BridgeStatus = {
		...base,
		state: "mint_required",
		manualMint: buildReceiveMessageTx(cfg, message, attestation),
	}

	if (mintTxHash) {
		const receipt = await readMintReceipt(
			cfg,
			mintTxHash,
			expected.baseRecipient,
			fetchImpl,
		)
		if (receipt.state === "pending") {
			return { ...base, state: "forwarding", mintTxHash }
		}
		if (
			receipt.state === "success" &&
			receipt.receivedMinor >= expected.receiveMinor
		) {
			return { ...delivered(), receivedMinor: receipt.receivedMinor }
		}
	}
	// Someone (Circle or a manual send) may have received it in another transaction.
	if (await isNonceUsed(cfg, decoded.nonce, fetchImpl)) return delivered()
	if (mintTxHash || /fail/i.test(found.forwardState ?? "")) return mintRequired
	return { ...base, state: "forwarding" }
}
