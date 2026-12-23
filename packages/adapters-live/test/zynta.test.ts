import { describe, expect, it } from "vitest"
import {
	ProviderError,
	money,
	type EndpointRef,
	type FlexiPayConfig,
	type Provider,
} from "@flexipay/domain"
import {
	ZyntaAdapter,
	createLiveProviders,
	type FetchLike,
} from "../src/index.ts"

// Zynta adapter against a fake API (no network, no keys). The quote and error shapes are copied
// from the Zynta sandbox on 23 Dec 2026; the off-ramp responses are assumed (none made yet).

const ROW: Provider = {
	id: "zynta_sandbox",
	kind: "bank",
	countries: ["NG", "KE"],
	currencies: ["USDC", "NGN", "KES"],
	endpointTypes: ["bank_account"],
	legKinds: ["convert", "payout"],
	fee: { fixed: { amount: "0", currency: "USDC" }, bps: 0 },
	fxSpreadBps: 0,
	estimatedTimeSeconds: 3600,
	limits: null,
	simulated: true,
	placeholder: false,
	implementation: "zynta",
}

const ENDPOINT: EndpointRef = {
	endpointId: "ep_1",
	type: "bank_account",
	country: "NG",
	currency: "NGN",
	recipientName: "Ada Test Okafor",
	recipientKind: "individual",
	details: {
		accountNumber: "0000000000",
		bankName: "Test Bank",
		bankCode: "000000",
		documentType: "NIN",
		documentId: "00000000000",
		email: "ada@example.com",
		phoneNumber: "+2340000000000",
		dateOfBirth: "1990-01-01",
	},
	recipientAddress: {
		line1: "1 Test Street",
		city: "Lagos",
		state: "LA",
		postalCode: "100001",
		country: "NG",
	},
}

const QUOTE = {
	quoteId: "q-1",
	sourceAmount: 100,
	destinationAmount: 147900.45,
	rate: 1479.0045,
	feeBreakdown: {
		totalFee: { fiatAmount: "2099.55", fiatCurrency: "NGN" },
		exchangeRate: "1500",
	},
}

interface Call {
	method: string
	path: string
	headers: Record<string, string>
	body: Record<string, unknown> | null
}

function fake(overrides: Record<string, [number, unknown]> = {}) {
	const calls: Call[] = []
	const routes: Record<string, [number, unknown]> = {
		"POST /api/v1/quotes": [201, { data: QUOTE }],
		"POST /api/v1/recipients/individual": [201, { data: { id: "rec-1" } }],
		"POST /api/v1/off-ramp": [201, { data: { id: "tr-1" } }],
		"GET /api/v1/off-ramp/tr-1": [200, { data: { status: "PENDING" } }],
		"GET /api/v1/recipients?limit=1": [200, { data: [] }],
		...overrides,
	}
	const fetch: FetchLike = async (url, init) => {
		const u = new URL(url)
		const path = u.pathname + u.search
		calls.push({
			method: init.method,
			path,
			headers: init.headers,
			body: init.body ? JSON.parse(init.body) : null,
		})
		const [status, json] = routes[`${init.method} ${path}`] ?? [404, {}]
		return { status, text: async () => JSON.stringify(json) }
	}
	return { fetch, calls }
}

function adapter(fetch: FetchLike, apiKey = "sk_test_x") {
	return new ZyntaAdapter(ROW, { apiKey, liveApproved: false, fetch })
}

const CONVERT = {
	kind: "convert" as const,
	amountIn: money(100_000000n, "USDC"),
	outCurrency: "NGN",
}
const PAYOUT = {
	kind: "payout" as const,
	amountIn: money(14_790_045n, "NGN"),
	outCurrency: "NGN",
	endpoint: ENDPOINT,
}
const ids = { paymentId: "pay_1", attempt: 1 }

describe("ZyntaAdapter", () => {
	it("prices the convert leg from a Base USDC quote", async () => {
		const { fetch, calls } = fake()
		const q = await adapter(fetch).quote(CONVERT)
		expect(q.amountOut).toEqual(money(14_790_045n, "NGN"))
		expect(q.fee).toEqual(money(1_399700n, "USDC"))
		expect(q.fxRate).toBe("1500.0000")
		expect(calls[0]!.headers["x-api-key"]).toBe("sk_test_x")
		expect(calls[0]!.body).toMatchObject({
			sourceChain: "BASE",
			sourceAsset: "USDC",
			notionalAmount: 100,
			destinationCountry: "NG",
			deliveryRail: "BANK_TRANSFER",
		})
	})

	it("creates a recipient and one idempotent transfer", async () => {
		const { fetch, calls } = fake()
		const a = adapter(fetch)
		await a.execute({ ...CONVERT, ...ids, legId: "leg_c" })
		const first = await a.execute({ ...PAYOUT, ...ids, legId: "leg_p" })
		const again = await a.execute({ ...PAYOUT, ...ids, legId: "leg_p" })
		expect(first).toEqual({
			externalRef: "tr-1",
			partnerRefs: { zynta_recipient_id: "rec-1" },
		})
		expect(again.externalRef).toBe("tr-1")
		const transfers = calls.filter((c) => c.path === "/api/v1/off-ramp")
		expect(transfers).toHaveLength(1)
		expect(transfers[0]!.headers["Idempotency-Key"]).toBe("leg_p:1")
		expect(transfers[0]!.body).toMatchObject({
			quoteId: "q-1",
			recipientId: "rec-1",
		})
		expect(
			calls.find((c) => c.path === "/api/v1/recipients/individual")!.body,
		).toMatchObject({
			firstName: "Ada Test",
			lastName: "Okafor",
			bankAccount: { accountNumber: "0000000000", currency: "NGN" },
		})
	})

	it("refuses a payout whose fresh quote delivers noticeably less", async () => {
		const { fetch, calls } = fake({
			"POST /api/v1/quotes": [
				201,
				{ data: { ...QUOTE, destinationAmount: 140000 } },
			],
		})
		const a = adapter(fetch)
		await a.execute({ ...CONVERT, ...ids, legId: "leg_c" })
		await expect(
			a.execute({ ...PAYOUT, ...ids, legId: "leg_p" }),
		).rejects.toThrow(/rate moved/)
		expect(calls.some((c) => c.path === "/api/v1/off-ramp")).toBe(false)
	})

	it("names the missing recipient fields and sends nothing", async () => {
		const { fetch, calls } = fake()
		const a = adapter(fetch)
		await a.execute({ ...CONVERT, ...ids, legId: "leg_c" })
		await expect(
			a.execute({
				...PAYOUT,
				...ids,
				legId: "leg_p",
				endpoint: { ...ENDPOINT, details: { accountNumber: "1" } },
			}),
		).rejects.toThrow(/dateOfBirth/)
		expect(calls).toHaveLength(0)
	})

	it.each([
		["PENDING", "processing"],
		["COMPLETED", "succeeded"],
		["FAILED", "failed"],
	])("maps transfer status %s to %s", async (raw, status) => {
		const { fetch } = fake({
			"GET /api/v1/off-ramp/tr-1": [200, { data: { status: raw } }],
		})
		expect((await adapter(fetch).status("tr-1")).status).toBe(status)
	})

	it("turns a 4xx refusal into a ProviderError and a 5xx into a plain error", async () => {
		const refused = fake({
			"POST /api/v1/quotes": [
				403,
				{ code: "forbidden", message: "KES off-ramp is not available" },
			],
		})
		await expect(
			adapter(refused.fetch).quote({ ...CONVERT, outCurrency: "KES" }),
		).rejects.toBeInstanceOf(ProviderError)
		const down = fake({ "POST /api/v1/quotes": [503, {}] })
		const error = await adapter(down.fetch)
			.quote(CONVERT)
			.catch((e: unknown) => e)
		expect(error).toBeInstanceOf(Error)
		expect(error).not.toBeInstanceOf(ProviderError)
	})

	it("refuses a live key without approval", async () => {
		const { fetch, calls } = fake()
		const a = adapter(fetch, "sk_live_x")
		await expect(a.quote(CONVERT)).rejects.toThrow(/not approved/)
		expect(await a.health()).toBe("down")
		expect(calls).toHaveLength(0)
	})

	it("is registered only when both keys are set", () => {
		const config = { providers: [ROW] } as unknown as FlexiPayConfig
		expect(createLiveProviders(config, {}).skipped).toEqual(["zynta_sandbox"])
		const live = createLiveProviders(config, {
			ZYNTA_PUBLIC_KEY: "pk_x",
			ZYNTA_SECRET_KEY: "sk_test_x",
		})
		expect(live.providers.has("zynta_sandbox")).toBe(true)
	})
})
