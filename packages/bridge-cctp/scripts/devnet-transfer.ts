/**
 * Real testnet transfer: Solana devnet USDC to Base Sepolia through CCTP V2 + Forwarding Service.
 *   node --env-file=<.env.local> packages/bridge-cctp/scripts/devnet-transfer.ts [usdcMinor] [baseAddress]
 * Uses FP_DEVNET_PAYER_SECRET (a devnet-only test wallet standing in for the sender). Never prints it.
 * The wallet needs a little devnet SOL and devnet USDC (faucet.circle.com, Solana Devnet).
 */
import {
	Connection,
	Keypair,
	sendAndConfirmRawTransaction,
} from "@solana/web3.js"
import { getAssociatedTokenAddressSync } from "@solana/spl-token"
import { PublicKey } from "@solana/web3.js"
import bs58 from "bs58"
import { createCctpBridge, loadBridgeConfig } from "../src/index.ts"

const cfg = loadBridgeConfig("testnet", {
	FP_BASE_RPC_URL: process.env.FP_BASE_SEPOLIA_RPC_URL,
})
const secret = process.env.FP_DEVNET_PAYER_SECRET?.trim()
if (!secret) throw new Error("FP_DEVNET_PAYER_SECRET is not set")
const sender = Keypair.fromSecretKey(
	secret.startsWith("[")
		? Uint8Array.from(JSON.parse(secret) as number[])
		: bs58.decode(secret),
)
const receiveMinor = BigInt(process.argv[2] ?? "100000") // 0.1 USDC
const baseRecipient =
	process.argv[3] ?? "0x000000000000000000000000000000000000dEaD"

const connection = new Connection(cfg.solanaRpcUrl, "confirmed")
const bridge = createCctpBridge(cfg, { connection })
const quote = await bridge.quote(receiveMinor)
const sol = await connection.getBalance(sender.publicKey)
const ata = getAssociatedTokenAddressSync(
	new PublicKey(cfg.solanaUsdcMint),
	sender.publicKey,
)
const usdc = await connection
	.getTokenAccountBalance(ata)
	.then((r) => BigInt(r.value.amount))
	.catch(() => 0n)
console.log({
	sender: sender.publicKey.toBase58(),
	solLamports: sol,
	usdcMinor: usdc,
	quote,
})

const built = await bridge.buildBurn({
	sender: sender.publicKey.toBase58(),
	baseRecipient,
	quote,
})
built.transaction.sign(sender, built.eventAccount)
const sim = await connection.simulateTransaction(built.transaction)
console.log("simulation", sim.value.err ?? "ok", sim.value.unitsConsumed)
if (sim.value.err) {
	console.log(sim.value.logs?.join("\n"))
	process.exit(1)
}

const burnSignature = await sendAndConfirmRawTransaction(
	connection,
	built.transaction.serialize(),
)
console.log("burn", burnSignature)
console.log("eventAccount", built.eventAccount.publicKey.toBase58())
const expected = {
	burnSignature,
	sender: sender.publicKey.toBase58(),
	baseRecipient,
	burnMinor: quote.burnMinor,
	receiveMinor,
}
const started = Date.now()
while (Date.now() - started < 5 * 60_000) {
	const status = await bridge.status(expected)
	console.log(
		Math.round((Date.now() - started) / 1000),
		"s",
		status.state,
		status.mintTxHash ?? status.delayReason ?? "",
	)
	if (status.state === "delivered") {
		console.log("receivedMinor", status.receivedMinor)
		process.exit(0)
	}
	if (status.state === "mismatch" || status.state === "burn_failed") break
	await new Promise((r) => setTimeout(r, 3000))
}
process.exit(1)
