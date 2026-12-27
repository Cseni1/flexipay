import { keccak_256 } from "@noble/hashes/sha3.js"
import { Keypair, PublicKey, type Connection } from "@solana/web3.js"
import { describe, expect, it } from "vitest"
import {
	buildReceiveMessageTx,
	buildReclaimRentTransaction,
	createCctpBridge,
	decodeBurnMessage,
	encodeReceiveMessage,
	evmAddressToBytes32,
	FORWARD_HOOK_DATA,
	loadBridgeConfig,
	parseEvmAddress,
	RECEIVE_MESSAGE_SELECTOR,
	TRANSFER_TOPIC,
	USED_NONCES_SELECTOR,
	type ExpectedBurn,
	type IrisMessage,
} from "../src/index.ts"
// A real devnet to Base Sepolia transfer (27 Dec 2026): 0.1 USDC, delivered in about 8 s.
import real from "./devnet-transfer.fixture.json" with { type: "json" }

const cfg = loadBridgeConfig("testnet", {})
const SENDER = real.sender
const RECIPIENT = real.baseRecipient
const decoded = decodeBurnMessage(real.message)
const expected: ExpectedBurn = {
	burnSignature: real.burnSignature,
	sender: SENDER,
	baseRecipient: RECIPIENT,
	burnMinor: decoded.amountMinor,
	receiveMinor: 100_000n,
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status })

type Receipt = { status: string; logs: unknown[] } | null

function fakeFetch(
	options: {
		message?: Partial<IrisMessage> | null
		receipt?: Receipt
		nonceUsed?: boolean
		fees?: unknown
		status?: number
	} = {},
) {
	const calls: { url: string; method?: string }[] = []
	const impl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input)
		calls.push({ url, method: init?.method })
		if (url === cfg.baseRpcUrl) {
			const { method } = JSON.parse(String(init?.body)) as { method: string }
			return json({
				result:
					method === "eth_call"
						? `0x${(options.nonceUsed ? "1" : "0").padStart(64, "0")}`
						: (options.receipt ?? null),
			})
		}
		if (options.status) return json({}, options.status)
		if (url.includes("/fees/")) {
			return json(
				options.fees ?? [
					{
						finalityThreshold: 1000,
						minimumFee: 1.3,
						forwardFee: { low: 50_000, med: 52_000, high: 55_000 },
					},
					{
						finalityThreshold: 2000,
						minimumFee: 0,
						forwardFee: { low: 50_000, med: 52_000, high: 55_000 },
					},
				],
			)
		}
		if (url.includes("/reattest/")) return json({})
		if (options.message === null) return json({ code: 404 }, 404)
		return json({
			messages: [
				{
					status: "complete",
					message: real.message,
					attestation: real.attestation,
					forwardTxHash: real.forwardTxHash,
					...options.message,
				},
			],
		})
	}) as typeof fetch
	return { impl, calls }
}

const connection = (status: { err: unknown } | null = null) =>
	({
		getLatestBlockhash: async () => ({
			blockhash: PublicKey.default.toBase58(),
			lastValidBlockHeight: 100,
		}),
		getSignatureStatuses: async () => ({ value: [status] }),
	}) as unknown as Connection

const bridge = (
	options: Parameters<typeof fakeFetch>[0] = {},
	sig: { err: unknown } | null = null,
) =>
	createCctpBridge(cfg, {
		fetch: fakeFetch(options).impl,
		connection: connection(sig),
	})

const transfer = (amount: bigint, to = RECIPIENT) => ({
	status: "0x1",
	logs: [
		{
			address: cfg.baseUsdc,
			topics: [
				TRANSFER_TOPIC,
				`0x${"0".repeat(64)}`,
				`0x${to.slice(2).padStart(64, "0")}`,
			],
			data: `0x${amount.toString(16)}`,
		},
	],
})

describe("config", () => {
	it("refuses mainnet without FP_LIVE_MONEY and honours RPC overrides", () => {
		expect(() => loadBridgeConfig("mainnet", {})).toThrow(/FP_LIVE_MONEY/)
		const live = loadBridgeConfig("mainnet", {
			FP_LIVE_MONEY: "1",
			FP_BASE_RPC_URL: "https://base.example",
		})
		expect(live.baseChainId).toBe(8453)
		expect(live.irisUrl).toBe("https://iris-api.circle.com")
		expect(live.baseRpcUrl).toBe("https://base.example")
	})
})

describe("EVM encoding", () => {
	it("uses the right selectors and topic", () => {
		const k = (s: string) =>
			Buffer.from(keccak_256(Buffer.from(s))).toString("hex")
		expect(k("receiveMessage(bytes,bytes)")).toMatch(
			new RegExp(`^${RECEIVE_MESSAGE_SELECTOR}`),
		)
		expect(k("usedNonces(bytes32)")).toMatch(
			new RegExp(`^${USED_NONCES_SELECTOR}`),
		)
		expect(`0x${k("Transfer(address,address,uint256)")}`).toBe(TRANSFER_TOPIC)
	})

	it("left pads the recipient and rejects bad or zero addresses", () => {
		expect(Buffer.from(evmAddressToBytes32(RECIPIENT)).toString("hex")).toBe(
			RECIPIENT.slice(2).padStart(64, "0"),
		)
		expect(() => parseEvmAddress("0x12")).toThrow()
		expect(() => parseEvmAddress(`0x${"0".repeat(40)}`)).toThrow()
	})

	it("ABI encodes receiveMessage for any wallet to send", () => {
		const data = encodeReceiveMessage("0xaabb", `0x${"11".repeat(33)}`)
		const words = data.slice(10).match(/.{64}/g)!
		expect(words.map((w) => BigInt(`0x${w}`)).slice(0, 3)).toEqual([
			64n,
			128n,
			2n,
		])
		expect(words[3]!.startsWith("aabb00")).toBe(true)
		expect(BigInt(`0x${words[4]}`)).toBe(33n)
		expect(words).toHaveLength(7)
		const tx = buildReceiveMessageTx(cfg, real.message, real.attestation)
		expect(tx).toMatchObject({
			chainId: 84532,
			to: cfg.baseMessageTransmitter,
			value: "0x0",
		})
	})
})

describe("quote", () => {
	it("adds Circle's fees on top so the recipient gets the asked amount", async () => {
		const q = await bridge().quote(10_000_000n)
		expect(q.finalityThreshold).toBe(1000)
		expect(q.forwardFeeMinor).toBe(55_000n)
		expect(q.burnMinor - q.maxFeeMinor).toBe(10_000_000n)
		expect(q.maxFeeMinor).toBeGreaterThanOrEqual(
			q.forwardFeeMinor + (q.burnMinor * 130n) / 1_000_000n,
		)
	})

	it("rejects a zero amount, a missing forwarding quote and API errors", async () => {
		await expect(bridge().quote(0n)).rejects.toThrow(/positive/)
		await expect(
			bridge({ fees: [{ finalityThreshold: 1000, minimumFee: 1 }] }).quote(1n),
		).rejects.toThrow(/forwarding/)
		await expect(bridge({ status: 429 }).quote(1n)).rejects.toThrow(/429/)
	})
})

describe("burn transaction", () => {
	it("needs only the sender and the one-off event account", async () => {
		const sender = Keypair.generate()
		const b = bridge()
		const quote = await b.quote(1_000_000n)
		const built = await b.buildBurn({
			sender: sender.publicKey.toBase58(),
			baseRecipient: RECIPIENT,
			quote,
		})
		const tx = built.transaction
		expect(tx.feePayer?.equals(sender.publicKey)).toBe(true)
		expect(tx.instructions).toHaveLength(1)
		const ix = tx.instructions[0]!
		const signers = new Set(
			ix.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58()),
		)
		expect([...signers]).toEqual([
			sender.publicKey.toBase58(),
			built.eventAccount.publicKey.toBase58(),
		])
		const data = ix.data
		expect(data.readBigUInt64LE(8)).toBe(quote.burnMinor)
		expect(data.readUInt32LE(16)).toBe(6)
		expect(data.subarray(20, 52).toString("hex")).toBe(
			RECIPIENT.slice(2).padStart(64, "0"),
		)
		expect(data.subarray(52, 84).every((x) => x === 0)).toBe(true)
		expect(data.readBigUInt64LE(84)).toBe(quote.maxFeeMinor)
		expect(data.readUInt32LE(92)).toBe(1000)
		expect(data.subarray(100)).toEqual(FORWARD_HOOK_DATA)
		expect(FORWARD_HOOK_DATA.toString("hex")).toBe(
			"636374702d666f72776172640000000000000000000000000000000000000000",
		)
		tx.sign(sender, built.eventAccount)
		expect(tx.serialize().length).toBeLessThanOrEqual(1232)
	})

	it("lets the sender reclaim the event account rent", async () => {
		const sender = Keypair.generate().publicKey.toBase58()
		const tx = await buildReclaimRentTransaction({
			connection: connection(),
			sender,
			eventAccount: Keypair.generate().publicKey.toBase58(),
			message: real.message,
			attestation: real.attestation,
		})
		expect(tx.instructions[0]!.keys[0]!.pubkey.toBase58()).toBe(sender)
		expect(tx.instructions[0]!.data.length).toBeGreaterThan(400)
	})
})

describe("status", () => {
	const run = (
		options: Parameters<typeof fakeFetch>[0],
		sig: { err: unknown } | null = null,
		over: Partial<ExpectedBurn> = {},
	) => bridge(options, sig).status({ ...expected, ...over })

	it("follows the burn before Circle has indexed it", async () => {
		expect((await run({ message: null })).state).toBe("awaiting_burn")
		expect((await run({ message: null }, { err: null })).state).toBe(
			"awaiting_attestation",
		)
		expect((await run({ message: null }, { err: {} })).state).toBe(
			"burn_failed",
		)
	})

	it("waits for the attestation and reports the delay reason", async () => {
		const status = await run({
			message: {
				status: "pending_confirmations",
				attestation: "PENDING",
				delayReason: "insufficient_fee",
			},
		})
		expect(status).toEqual({
			state: "awaiting_attestation",
			delayReason: "insufficient_fee",
		})
	})

	it("is delivered only when the recipient received the USDC", async () => {
		const status = await run({ receipt: transfer(100_000n) })
		expect(status.state).toBe("delivered")
		expect(status.receivedMinor).toBe(100_000n)
		const elsewhere = await run({
			receipt: transfer(100_000n, `0x${"1".repeat(40)}`),
		})
		expect(elsewhere.state).toBe("mint_required")
	})

	it("keeps forwarding while the mint is pending or not sent yet", async () => {
		expect((await run({ receipt: null })).state).toBe("forwarding")
		expect((await run({ message: { forwardTxHash: null } })).state).toBe(
			"forwarding",
		)
	})

	it("offers the manual mint when forwarding failed", async () => {
		const failed = await run({
			message: { forwardTxHash: null, forwardState: "FAILED" },
		})
		expect(failed.state).toBe("mint_required")
		expect(failed.manualMint?.data.startsWith("0x57ecfd28")).toBe(true)
		const reverted = await run({ receipt: { status: "0x0", logs: [] } })
		expect(reverted.state).toBe("mint_required")
	})

	it("sees a mint sent by someone else", async () => {
		const status = await run({
			message: { forwardTxHash: null },
			nonceUsed: true,
		})
		expect(status.state).toBe("delivered")
		expect(status.receivedMinor).toBe(100_000n)
	})

	it.each([
		["recipient", { baseRecipient: `0x${"2".repeat(40)}` }],
		["sender", { sender: Keypair.generate().publicKey.toBase58() }],
		["amount", { burnMinor: 1n }],
		["shortfall", { receiveMinor: 100_001n }],
	])("never credits a burn with the wrong %s", async (_, over) => {
		expect((await run({}, null, over)).state).toBe("mismatch")
	})

	it("throws on API errors and rejects non-burn messages", async () => {
		await expect(run({ status: 500 })).rejects.toThrow(/500/)
		expect(() => decodeBurnMessage("0x00")).toThrow()
	})
})

describe("reattest", () => {
	it("posts the nonce", async () => {
		const fake = fakeFetch()
		await createCctpBridge(cfg, {
			fetch: fake.impl,
			connection: connection(),
		}).reattest(decoded.nonce)
		expect(fake.calls[0]).toEqual({
			url: `${cfg.irisUrl}/v2/reattest/${decoded.nonce}`,
			method: "POST",
		})
		await expect(bridge({ status: 400 }).reattest("0x1")).rejects.toThrow()
	})
})
