import { describe, expect, it } from "vitest"
import {
	money,
	type FlexiPayConfig,
	type LegExecution,
	type Provider,
} from "@flexipay/domain"
import {
	createLiveProviders,
	ETHERFUSE_PRODUCTION_BASE_URL,
	ETHERFUSE_SANDBOX_BASE_URL,
	EtherfuseAdapter,
	type FetchLike,
} from "../src/index.ts"

// Etherfuse adapter against a fake shaped like the sandbox API (no network).

const ROW: Provider = {
	id: "etherfuse_sandbox",
	kind: "bank",
	countries: ["MX"],
	currencies: ["USDC", "MXN"],
	endpointTypes: ["bank_account"],
	legKinds: ["convert", "payout"],
	fee: { fixed: { amount: "0", currency: "USDC" }, bps: 0 },
	fxSpreadBps: 0,
	estimatedTimeSeconds: 600,
	limits: null,
	simulated: true,
	placeholder: false,
	implementation: "etherfuse",
}

interface Seen {
	method: string
	path: string
	headers: Record<string, string>
	body: Record<string, any> | null
}

function fake(
	overrides: Record<string, [number, unknown]> = {},
	orderStatus = { v: "created" },
) {
	const seen: Seen[] = []
	let quotes = 0
	const fetch: FetchLike = async (url, init) => {
		const u = new URL(url)
		const path = u.pathname + u.search
		const body = init.body ? JSON.parse(init.body) : null
		seen.push({ method: init.method, path, headers: init.headers, body })
		const reply = (status: number, json: unknown) => ({
			status,
			text: async () => JSON.stringify(json),
		})
		const key = `${init.method} ${u.pathname}`
		const forced = overrides[key]
		if (forced) return reply(...forced)
		if (u.pathname === "/me")
			return reply(200, { id: "org1", approvedAt: "2026-01-01" })
		if (u.pathname === "/supported_assets")
			return reply(200, { tokens: [{ symbol: "USDC", asset: "UsdcMint" }] })
		if (u.pathname.endsWith("/payment_accounts")) {
			const rail = u.search.includes("wallet") ? "solana" : "spei"
			const dir = rail === "solana" ? "source" : "destination"
			return reply(200, {
				items: [
					{
						id: `${rail}-acc`,
						rails: { [rail]: { [dir]: { status: "ready" } } },
					},
				],
			})
		}
		if (u.pathname.endsWith("/payment_account"))
			return reply(201, { id: body.kind === "bank" ? "bank1" : "wallet1" })
		if (u.pathname.endsWith("/quote")) {
			const source = Number(body.sourceAmount)
			return reply(200, {
				quoteId: `q${++quotes}`,
				sourceAmount: body.sourceAmount,
				// 20 bps off a 19.968 rate, truncated to centavos like the sandbox.
				destinationAmount: (Math.floor(source * 19.928 * 100) / 100).toFixed(2),
				feeAmount: (Math.floor(source * 0.002 * 100) / 100).toFixed(2),
				rateAfterFees: "19.9280",
			})
		}
		const order = {
			id: "q3",
			status: orderStatus.v,
			source: { amount: "25.09" },
			fundingInstructions: {
				rail: "solana",
				destination: { address: "Deposit111" },
				fundingDeadline: "2026-12-23T12:00:00Z",
			},
		}
		if (u.pathname.endsWith("/order")) return reply(201, order)
		if (u.pathname.includes("/order/")) return reply(200, order)
		return reply(404, { type: "x/not-found" })
	}
	return { fetch, seen, orderStatus }
}

function adapter(f: ReturnType<typeof fake>, extra = {}) {
	return new EtherfuseAdapter(ROW, {
		apiKey: "api_sand:test",
		senderWallet: "Sender111",
		liveApproved: false,
		fetch: f.fetch,
		...extra,
	})
}

const PAYOUT: LegExecution = {
	kind: "payout",
	paymentId: "p1",
	legId: "l1",
	attempt: 1,
	amountIn: money(50_000n, "MXN"),
	outCurrency: "MXN",
	endpoint: {
		endpointId: "e1",
		type: "bank_account",
		country: "MX",
		currency: "MXN",
		recipientName: "Test Person",
		details: { clabe: "012180000000000002", taxId: "XAXX010101000" },
	},
}

describe("EtherfuseAdapter", () => {
	it("prices a USDC to MXN convert from a quote, with the raw key and no Bearer", async () => {
		const f = fake()
		const q = await adapter(f).quote({
			kind: "convert",
			amountIn: money(250_000_000n, "USDC"),
			outCurrency: "MXN",
		})
		expect(q.amountOut).toEqual(money(49_820n, "MXN"))
		expect(q.fee).toEqual(money(500_000n, "USDC"))
		expect(q.fxRate).toBe("19.9280")
		const call = f.seen.find((s) => s.path.endsWith("/quote"))!
		expect(call.headers.Authorization).toBe("api_sand:test")
		expect(call.body).toMatchObject({
			sourceAmount: "25",
			sourceAsset: "UsdcMint",
		})
	})

	it("sizes the payout quote to at least the MXN asked for and creates the order", async () => {
		const f = fake()
		const a = adapter(f)
		const started = await a.execute(PAYOUT)
		expect(started.externalRef).toBe("q3")
		expect(started.partnerRefs).toEqual({ etherfuse_bank_account_id: "bank1" })
		const quotes = f.seen.filter((s) => s.path.endsWith("/quote"))
		const sized = Number(quotes.at(-1)!.body!.sourceAmount)
		expect(sized * 19.928).toBeGreaterThanOrEqual(500)
		expect(sized * 19.928).toBeLessThan(500.02)
		// idempotent per (leg, attempt)
		const calls = f.seen.length
		expect((await a.execute(PAYOUT)).externalRef).toBe("q3")
		expect(f.seen.length).toBe(calls)
		expect(await a.fundingInstructions("q3")).toMatchObject({
			amount: "25.09",
			currency: "USDC",
			rail: "solana",
			details: { address: "Deposit111" },
		})
	})

	it("refuses a payout without the recipient's tax id", async () => {
		const endpoint = {
			...PAYOUT.endpoint!,
			details: { clabe: "012180000000000002" },
		}
		await expect(
			adapter(fake()).execute({ ...PAYOUT, endpoint }),
		).rejects.toThrow(/taxId/)
	})

	it("maps order statuses and never reverses a payout", async () => {
		const f = fake()
		const a = adapter(f)
		for (const [raw, status] of [
			["funded", "processing"],
			["completed", "succeeded"],
			["canceled", "failed"],
		] as const) {
			f.orderStatus.v = raw
			expect((await a.status("q3")).status).toBe(status)
		}
		f.orderStatus.v = "refunded"
		expect((await a.status("q3")).error?.code).toBe("returned_to_wallet")
		await expect(a.reverse("q3")).rejects.toMatchObject({
			code: "not_reversible",
		})
	})

	it("reports the sandbox cap as above_max", async () => {
		const f = fake({
			"POST /organization/org1/quote": [
				400,
				{
					type: "https://x/sandbox-limit-exceeded",
					detail: "capped at 25 USD",
				},
			],
		})
		await expect(
			adapter(f).quote({
				kind: "convert",
				amountIn: money(1_000_000_000n, "USDC"),
				outCurrency: "MXN",
			}),
		).rejects.toMatchObject({ code: "above_max" })
	})

	it("quotes an MXN to USDC on-ramp", async () => {
		const f = fake()
		await adapter(f).quoteOnramp({ amountIn: money(50_000n, "MXN") })
		const call = f.seen.find((s) => s.path.endsWith("/quote"))!
		expect(call.body).toMatchObject({
			sourceAmount: "500",
			sourceAsset: "MXN",
			destinationAsset: "UsdcMint",
		})
	})

	it("refuses production without approval and sends nothing", async () => {
		const f = fake()
		const a = adapter(f, { baseUrl: ETHERFUSE_PRODUCTION_BASE_URL })
		await expect(a.execute(PAYOUT)).rejects.toMatchObject({
			code: "unsupported",
		})
		expect(await a.health()).toBe("down")
		expect(f.seen).toHaveLength(0)
		expect(
			await adapter(f, { baseUrl: ETHERFUSE_SANDBOX_BASE_URL }).health(),
		).toBe("up")
	})

	it("is registered only when a key is set", () => {
		const config = { providers: [ROW] } as unknown as FlexiPayConfig
		expect(createLiveProviders(config, {}).skipped).toEqual([
			"etherfuse_sandbox",
		])
		const live = createLiveProviders(config, {
			ETHERFUSE_SANDBOX_API_KEY: "api_sand:x",
		})
		expect(live.providers.get("etherfuse_sandbox")).toBeInstanceOf(
			EtherfuseAdapter,
		)
	})
})
