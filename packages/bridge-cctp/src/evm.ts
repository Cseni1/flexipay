/** The few EVM encodings and reads needed on Base, without an EVM library. No keys here. */
import type { BridgeConfig } from "./config.ts"

export type FetchLike = typeof fetch

/** keccak selectors / topic, checked in the tests. */
export const RECEIVE_MESSAGE_SELECTOR = "57ecfd28" // receiveMessage(bytes,bytes)
export const USED_NONCES_SELECTOR = "feb61724" // usedNonces(bytes32)
export const TRANSFER_TOPIC =
	"0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"

export function parseEvmAddress(value: string): string {
	if (!/^0x[0-9a-fA-F]{40}$/.test(value) || /^0x0{40}$/.test(value)) {
		throw new Error(`invalid Base address: ${JSON.stringify(value)}`)
	}
	return value.toLowerCase()
}

/** CCTP's bytes32 form of an EVM address (left padded). */
export function evmAddressToBytes32(address: string): Uint8Array {
	const out = new Uint8Array(32)
	out.set(Buffer.from(parseEvmAddress(address).slice(2), "hex"), 12)
	return out
}

const word = (n: number): string => n.toString(16).padStart(64, "0")
const padded = (hex: string): string =>
	hex.padEnd(Math.ceil(hex.length / 64) * 64, "0")

export function encodeReceiveMessage(
	message: string,
	attestation: string,
): string {
	const m = message.replace(/^0x/, "")
	const a = attestation.replace(/^0x/, "")
	const secondOffset = 64 + 32 + padded(m).length / 2
	return `0x${RECEIVE_MESSAGE_SELECTOR}${word(64)}${word(secondOffset)}${word(m.length / 2)}${padded(m)}${word(a.length / 2)}${padded(a)}`
}

export interface UnsignedBaseTx {
	chainId: number
	to: string
	data: string
	value: "0x0"
}

/**
 * Fallback when the Forwarding Service did not mint: any wallet with Base gas can send this.
 * It can only mint to the recipient fixed in the burn, so the sender learns nothing and controls nothing.
 */
export function buildReceiveMessageTx(
	cfg: BridgeConfig,
	message: string,
	attestation: string,
): UnsignedBaseTx {
	return {
		chainId: cfg.baseChainId,
		to: cfg.baseMessageTransmitter,
		data: encodeReceiveMessage(message, attestation),
		value: "0x0",
	}
}

async function rpc<T>(
	cfg: BridgeConfig,
	method: string,
	params: unknown[],
	fetchImpl: FetchLike,
): Promise<T> {
	const res = await fetchImpl(cfg.baseRpcUrl, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	})
	if (!res.ok) throw new Error(`Base RPC ${method} failed: ${res.status}`)
	const body = (await res.json()) as { result?: T; error?: unknown }
	if (body.error) throw new Error(`Base RPC ${method} returned an error`)
	return body.result as T
}

/** True once the attested message has been received on Base (by anyone). */
export async function isNonceUsed(
	cfg: BridgeConfig,
	nonce: string,
	fetchImpl: FetchLike = fetch,
): Promise<boolean> {
	const data = `0x${USED_NONCES_SELECTOR}${nonce.replace(/^0x/, "")}`
	const result = await rpc<string>(
		cfg,
		"eth_call",
		[{ to: cfg.baseMessageTransmitter, data }, "latest"],
		fetchImpl,
	)
	return BigInt(result) !== 0n
}

export type MintReceipt =
	| { state: "pending" }
	| { state: "failed" }
	| { state: "success"; receivedMinor: bigint }

/** USDC that the transaction actually transferred to the recipient. */
export async function readMintReceipt(
	cfg: BridgeConfig,
	txHash: string,
	recipient: string,
	fetchImpl: FetchLike = fetch,
): Promise<MintReceipt> {
	const receipt = await rpc<{
		status: string
		logs: { address: string; topics: string[]; data: string }[]
	} | null>(cfg, "eth_getTransactionReceipt", [txHash], fetchImpl)
	if (!receipt) return { state: "pending" }
	if (receipt.status !== "0x1") return { state: "failed" }
	const to = parseEvmAddress(recipient).slice(2)
	let receivedMinor = 0n
	for (const log of receipt.logs) {
		if (
			log.address.toLowerCase() === cfg.baseUsdc.toLowerCase() &&
			log.topics[0] === TRANSFER_TOPIC &&
			log.topics[2]?.toLowerCase().endsWith(to)
		) {
			receivedMinor += BigInt(log.data)
		}
	}
	return { state: "success", receivedMinor }
}
