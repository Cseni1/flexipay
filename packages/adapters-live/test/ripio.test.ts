import { describe, expect, it } from "vitest"
import {
	ProviderError,
	money,
	type EndpointRef,
	type FlexiPayConfig,
	type Provider,
} from "@flexipay/domain"
import {
	RIPIO_PRODUCTION_BASE_URL,
	RipioAdapter,
	createLiveProviders,
	type FetchLike,
} from "../src/index.ts"

// Ripio adapter against a fake of the documented Ramps API (no network, no keys). The quote shape
// is copied from the Ripio sandbox on 23 Dec 2026.

const ROW: Provider = {
	id: "ripio_sandbox",
	kind: "bank",
	countries: ["BR", "MX", "CO", "AR"],
	currencies: ["USDC", "BRL", "MXN", "COP", "ARS"],
	endpointTypes: ["bank_account"],
	legKinds: ["convert", "payout"],
	fee: { fixed: { amount: "0", currency: "USDC" }, bps: 0 },
	fxSpreadBps: 0,
	estimatedTimeSeconds: 600,
	limits: null,
	simulated: true,
	placeholder: false,
	implementation: "ripio",
}

const USDC_100 = 1_000_000_000n // 7 decimals

interface Call {
	method: string
	path: string
	body: any
	headers: Record<string, string>
}

function fake(overrides: Record<string, [number, unknown]> = {}) {
	const calls: Call[] = []
	const routes: Record<string, [number, unknown]> = {
		"POST /oauth2/token/": [200, { access_token: "tok", expires_in: 36000 }],
		"POST /api/v1/quotes/": [
			201,
			{
				quoteId: "q1",
				fromAmount: "100.00000000",
				finalToAmount: "547.25000000",
				rate: "5.50000000",
				fees: [{ amount: "2.75", currency: "BRL", type: "operational_fee" }],
				expiration: "2026-12-23T10:09:19Z",
			},
		],
		"GET /api/v1/fiatAccounts/": [200, { results: [] }],
		"POST /api/v1/fiatAccounts/": [
			201,
			{ fiatAccountId: "fa1", status: "UNCONFIRMED" },
		],
		"POST /api/v1/fiatAccounts/fa1/confirm/": [
			200,
			{ fiatAccountId: "fa1", status: "ENABLED" },
		],
		"POST /api/v1/offramp/": [
			201,
			{
				transactionId: "tx1",
				depositAddress: { chain: "BASE_SEPOLIA", address: "0xabc" },
			},
		],
		"GET /api/v1/offramp/tx1/": [200, { customerId: "cus1" }],
		"GET /api/v1/customers/cus1/transactions/offramp/": [
			200,
			{ transactions: [{ transactionId: "tx1", status: "COMPLETED" }] },
		],
		...overrides,
	}
	const fetch: FetchLike = async (url, init) => {
		const path = new URL(url).pathname
		const body = init.body?.startsWith("{") ? JSON.parse(init.body) : init.body
		calls.push({ method: init.method, path, body, headers: init.headers })
		const [status, json] = routes[`${init.method} ${path}`] ?? [404, {}]
		return { status, text: async () => JSON.stringify(json) }
	}
	return { fetch, calls }
}

function adapter(fetch: FetchLike, extra: { baseUrl?: string } = {}) {
	return new RipioAdapter(ROW, {
		clientId: "id",
		clientSecret: "secret",
		liveApproved: false,
		sandboxCustomerId: "cus1",
		fetch,
		...extra,
	})
}

const ENDPOINT: EndpointRef = {
	endpointId: "ep1",
	type: "bank_account",
	country: "BR",
	currency: "BRL",
	recipientName: "Maria Silva",
	details: { pixKey: "maria@example.com" },
}

const convert = {
	kind: "convert" as const,
	amountIn: money(USDC_100, "USDC"),
	outCurrency: "BRL",
}
const payout = {
	kind: "payout" as const,
	amountIn: money(54_725n, "BRL"),
	outCurrency: "BRL",
	endpoint: ENDPOINT,
}
const ids = { paymentId: "p1", attempt: 1 }

describe("RipioAdapter", () => {
	it("quotes USDC to BRL with the fee in USDC", async () => {
		const { fetch, calls } = fake()
		const a = adapter(fetch)
		const q = await a.quote(convert)
		expect(q.amountOut).toEqual(money(54_725n, "BRL"))
		expect(q.fee).toEqual(money(5_000_000n, "USDC")) // 2.75 BRL / 5.5
		expect(q.fxRate).toBe("5.5")
		await a.quote(convert)
		expect(calls.filter((c) => c.path === "/oauth2/token/")).toHaveLength(1)
		expect(calls[0]!.headers.Authorization).toBe(
			`Basic ${Buffer.from("id:secret").toString("base64")}`,
		)
		expect(calls[1]!.body).toEqual({
			customerId: "cus1",
			fromCurrency: "USDC",
			toCurrency: "BRL",
			fromAmount: "100",
			chain: "BASE_SEPOLIA",
			paymentMethodType: "pix",
		})
	})

	it("creates the account and the off-ramp order once, then reads its status", async () => {
		const { fetch, calls } = fake()
		const a = adapter(fetch)
		await a.execute({ ...convert, ...ids, legId: "l1" })
		const leg = { ...payout, ...ids, legId: "l2" }
		const first = await a.execute(leg)
		expect(first).toEqual({
			externalRef: "tx1",
			partnerRefs: { ripio_fiat_account_id: "fa1" },
		})
		expect(await a.execute(leg)).toEqual({ externalRef: "tx1" })
		const orders = calls.filter(
			(c) => c.method === "POST" && c.path === "/api/v1/offramp/",
		)
		expect(orders).toHaveLength(1)
		expect(orders[0]!.body).toMatchObject({
			customerId: "cus1",
			quoteId: "q1",
			fiatAccountId: "fa1",
		})
		expect(orders[0]!.body.externalRef).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		)
		expect(a.fundingInstructions("tx1")).toEqual({
			chain: "BASE_SEPOLIA",
			address: "0xabc",
			amount: "100",
			currency: "USDC",
		})
		expect((await a.status("tx1")).status).toBe("succeeded")
	})

	it("refuses an order when the rate moved against the recipient", async () => {
		const { fetch } = fake()
		const a = adapter(fetch)
		await a.execute({ ...convert, ...ids, legId: "l1" })
		await expect(
			a.execute({
				...payout,
				amountIn: money(60_000n, "BRL"),
				...ids,
				legId: "l2",
			}),
		).rejects.toMatchObject({ code: "no_fx_rate" })
	})

	it("turns a 4xx into a ProviderError and keeps a 5xx plain", async () => {
		const refused = fake({
			"POST /api/v1/quotes/": [
				400,
				{
					code: 20000,
					detail: {
						paymentMethodType: [{ message: "'pix' is not available." }],
					},
				},
			],
		})
		await expect(adapter(refused.fetch).quote(convert)).rejects.toThrow(
			/paymentMethodType: 'pix' is not available/,
		)
		const down = fake({ "POST /api/v1/quotes/": [503, { code: 50003 }] })
		const error = await adapter(down.fetch)
			.quote(convert)
			.catch((e: unknown) => e)
		expect(error).toBeInstanceOf(Error)
		expect(error).not.toBeInstanceOf(ProviderError)
	})

	it("refuses production without approval, before any request", async () => {
		const { fetch, calls } = fake()
		const a = adapter(fetch, { baseUrl: RIPIO_PRODUCTION_BASE_URL })
		await expect(a.quote(convert)).rejects.toThrow(/not approved/)
		expect(await a.health()).toBe("down")
		expect(calls).toHaveLength(0)
	})

	it("is registered only when both keys are set", () => {
		const config = { providers: [ROW] } as unknown as FlexiPayConfig
		expect(createLiveProviders(config, {}).skipped).toEqual(["ripio_sandbox"])
		const built = createLiveProviders(config, {
			RIPIO_CLIENT_ID: "id",
			RIPIO_CLIENT_SECRET: "secret",
		})
		expect(built.providers.get("ripio_sandbox")).toBeInstanceOf(RipioAdapter)
	})
})
