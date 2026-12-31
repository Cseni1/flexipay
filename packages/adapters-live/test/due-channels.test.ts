import { describe, expect, it } from "vitest"
import {
	ProviderError,
	money,
	type EndpointRef,
	type Provider,
} from "@flexipay/domain"
import { DueAdapter, type FetchLike } from "../src/index.ts"

// CCR-55: rail by destination, wallet providers by name, addresses, legal hold and Base as a
// source, against a fake Due API. Schemas are copied from the sandbox on 30 Dec 2026.

const ROW: Provider = {
	id: "due_sandbox",
	kind: "bank",
	countries: ["PH", "TZ", "US", "AU", "CL", "BD"],
	currencies: ["USDC", "PHP", "TZS", "USD", "CLP", "BDT"],
	endpointTypes: ["bank_account", "ewallet"],
	legKinds: ["convert", "payout"],
	fee: { fixed: { amount: "0", currency: "USDC" }, bps: 0 },
	fxSpreadBps: 0,
	estimatedTimeSeconds: 300,
	limits: null,
	simulated: true,
	placeholder: false,
	implementation: "due",
}

const channel = (rail: string, currencyCode: string, schema: string) => ({
	rail,
	currencyCode,
	type: "withdrawal",
	railSettings: { schemas: [schema] },
})

const CHANNELS = [
	channel("php_local", "PHP", "bank_ph"),
	channel("php_ewallet", "PHP", "ewallet_ph"),
	channel("tzs_local", "TZS", "momo_africa"),
	channel("ach", "USD", "bank_us"),
	channel("clp_local", "CLP", "bank_cl"),
	channel("bdt_local", "BDT", "bank_bd"),
]

const req = (key: string, extra: Record<string, unknown> = {}) => ({
	key,
	required: true,
	...extra,
})

const SCHEMAS = [
	{
		id: "bank_ph",
		fields: [
			req("beneficiaryName"),
			req("financialInstitutionId"),
			req("accountNumber"),
		],
	},
	{
		id: "ewallet_ph",
		fields: [
			req("accountType"),
			req("phoneNumber"),
			req("financialInstitutionId"),
		],
	},
	{
		id: "momo_africa",
		fields: [
			req("phoneNumber"),
			req("accountName"),
			req("financialInstitutionId"),
			req("currency"),
		],
	},
	{
		id: "bank_us",
		fields: [
			req("accountType"),
			req("accountNumber"),
			req("routingNumber"),
			req("beneficiaryAddress", {
				fields: [
					req("street_line_1"),
					{ key: "street_line_2" },
					req("city"),
					req("postal_code"),
					req("country"),
					req("state"),
				],
			}),
		],
	},
	{
		id: "bank_cl",
		fields: [
			req("financialInstitutionId"),
			req("accountNumber"),
			req("bankAccountType", { oneOf: ["CHECKING", "SAVINGS"] }),
			req("beneficiaryCity"),
		],
	},
]

const INSTITUTIONS = [
	{ id: "fininst_gcash", name: "GCash" },
	{ id: "fininst_maya", name: "PayMaya/ Maya Wallet" },
	{ id: "fininst_bdo", name: "BDO Bank" },
	{ id: "fininst_bdon", name: "BDO Network Bank" },
	{ id: "fininst_twin1", name: "Twin Bank" },
	{ id: "fininst_twin2", name: "Twin" },
	{ id: "fininst_vcb", name: "Foreign Trade Bank (Vietcombank)" },
]

function fakeApi(opts: { institutionsDown?: boolean; status?: string } = {}) {
	const calls: { method: string; url: string; body: any }[] = []
	const fetch: FetchLike = async (url, init) => {
		const path = new URL(url).pathname
		const body = init.body ? JSON.parse(init.body) : undefined
		calls.push({ method: init.method, url, body })
		const reply = (status: number, json: unknown) => ({
			status,
			text: async () => JSON.stringify(json),
		})
		if (path === "/v1/channels") return reply(200, CHANNELS)
		if (path === "/v1/schemas") return reply(200, SCHEMAS)
		if (path === "/v1/financial_institutions")
			return opts.institutionsDown ? reply(200, null) : reply(200, INSTITUTIONS)
		if (path === "/v1/transfers/quote")
			return reply(200, {
				source: { fee: "0", totalFee: "0" },
				destination: { amount: "100" },
				fxRate: 0.5,
				token: "quote.token",
			})
		if (path === "/v1/recipients") return reply(200, { id: "rcp_1" })
		if (path === "/v1/transfers") return reply(200, { id: "tf_1" })
		return reply(200, { id: "tf_1", status: opts.status })
	}
	return { fetch, calls }
}

const due = (
	api: ReturnType<typeof fakeApi>,
	extra: Partial<ConstructorParameters<typeof DueAdapter>[1]> = {},
) =>
	new DueAdapter(ROW, {
		apiKey: "k",
		accountId: "a",
		liveApproved: false,
		fetch: api.fetch,
		...extra,
	})

const wallet = (bankCode: string): EndpointRef => ({
	endpointId: `ep_${bankCode}`,
	type: "ewallet",
	country: "PH",
	currency: "PHP",
	details: { phoneNumber: "+639170000000", bankCode },
	recipientName: "Juan Sandbox",
	recipientKind: "individual",
})

async function pay(
	endpoint: EndpointRef,
	api = fakeApi(),
	extra: Partial<ConstructorParameters<typeof DueAdapter>[1]> = {},
) {
	await due(api, extra).execute({
		kind: "payout",
		amountIn: money("10000", endpoint.currency),
		outCurrency: endpoint.currency,
		endpoint,
		paymentId: "p",
		legId: "l",
		attempt: 1,
	})
	return {
		recipient: api.calls.find((c) => c.url.endsWith("/v1/recipients"))?.body,
		quote: api.calls.find((c) => c.url.endsWith("/v1/transfers/quote"))?.body,
		transfer: api.calls.find((c) => c.url.endsWith("/v1/transfers"))?.body,
	}
}

describe("Due rails by destination (CCR-55)", () => {
	it("pays a wallet on the wallet rail, finding the provider by name", async () => {
		const sent = await pay(wallet("gcash"))
		expect(sent.quote.destination.rail).toBe("php_ewallet")
		expect(sent.recipient.details).toEqual({
			schema: "ewallet_ph",
			accountType: "individual",
			phoneNumber: "+639170000000",
			financialInstitutionId: "fininst_gcash",
		})
		for (const [name, id] of [
			["Maya", "fininst_maya"],
			["BDO", "fininst_bdo"],
			["Vietcombank", "fininst_vcb"],
			["fininst_given", "fininst_given"],
		] as const) {
			const r = await pay(wallet(name))
			expect(r.recipient.details.financialInstitutionId).toBe(id)
		}
	})

	it("pays a bank account on the bank rail", async () => {
		const sent = await pay({
			...wallet("BDO"),
			type: "bank_account",
			details: { accountNumber: "001", bankCode: "BDO" },
		})
		expect(sent.quote.destination.rail).toBe("php_local")
		expect(sent.recipient.details.schema).toBe("bank_ph")
	})

	it("refuses a provider name that is unknown or ambiguous, without repeating it", async () => {
		for (const name of ["Nobody", "Twin"]) {
			const error = await pay(wallet(name)).catch((e: unknown) => e)
			expect(error).toBeInstanceOf(ProviderError)
			expect((error as Error).message).toContain("institutions for PH")
			expect((error as Error).message).not.toContain(name)
		}
		await expect(
			pay(wallet("GCash"), fakeApi({ institutionsDown: true })),
		).rejects.toThrow()
	})

	it("fills mobile money name and currency from the recipient and endpoint", async () => {
		const sent = await pay({
			...wallet("GCash"),
			country: "TZ",
			currency: "TZS",
		})
		expect(sent.recipient.details).toMatchObject({
			schema: "momo_africa",
			accountName: "Juan Sandbox",
			currency: "TZS",
		})
		await expect(
			pay({
				...wallet("GCash"),
				type: "bank_account",
				country: "TZ",
				currency: "TZS",
			}),
		).rejects.toThrow(/no bank withdrawal channel/)
	})

	it("sends the recipient's address, and names what is missing", async () => {
		const endpoint: EndpointRef = {
			endpointId: "ep_us",
			type: "bank_account",
			country: "US",
			currency: "USD",
			details: { accountNumber: "1", bankCode: "021000021" },
			recipientName: "Ann Sandbox",
			recipientKind: "individual",
			recipientAddress: {
				line1: "1 Test St",
				city: "Testville",
				state: "CA",
				postalCode: "90000",
				country: "US",
			},
		}
		const sent = await pay(endpoint)
		expect(sent.recipient.details).toMatchObject({
			routingNumber: "021000021",
			beneficiaryAddress: {
				street_line_1: "1 Test St",
				city: "Testville",
				state: "US-CA",
				postal_code: "90000",
				country: "USA",
			},
		})
		// A spelled-out state cannot be turned into the code Due checks.
		await expect(
			pay({
				...endpoint,
				endpointId: "ep_us_2",
				recipientAddress: {
					...endpoint.recipientAddress!,
					state: "California",
				},
			}),
		).rejects.toThrow(/address\.state \(an ISO 3166-2 code such as US-CA\)/)
		await expect(
			pay({ ...endpoint, recipientAddress: undefined }),
		).rejects.toThrow(/address\.line1, address\.city, address\.postal_code/)
		expect(
			(await due(fakeApi()).payoutRequirements("US", "USD"))?.localFields,
		).toContain("address.state")
	})

	it("takes Chile's beneficiary city from the address and Due's account-type spelling", async () => {
		const endpoint: EndpointRef = {
			endpointId: "ep_cl",
			type: "bank_account",
			country: "CL",
			currency: "CLP",
			details: {
				accountNumber: "1",
				bankCode: "fininst_cl",
				accountType: "savings",
			},
			recipientName: "Ana Sandbox",
			recipientKind: "individual",
		}
		await expect(pay(endpoint)).rejects.toThrow(/address\.city/)
		const sent = await pay({
			...endpoint,
			recipientAddress: {
				line1: "1",
				city: "Santiago",
				state: "RM",
				postalCode: "1",
				country: "CL",
			},
		})
		expect(sent.recipient.details).toMatchObject({
			bankAccountType: "SAVINGS",
			beneficiaryCity: "Santiago",
		})
		expect(await due(fakeApi()).payoutRequirements("CL", "CLP")).toMatchObject({
			localFields: ["address.city"],
		})
	})

	it("keeps legally held currencies off even when the config lists them", async () => {
		await expect(
			due(fakeApi()).quote({
				kind: "convert",
				amountIn: money("100000000", "USDC"),
				outCurrency: "BDT",
			}),
		).rejects.toThrow("Due does not pay out BDT")
		expect(await due(fakeApi()).payoutRequirements("BD", "BDT")).toBeNull()
	})

	it("treats an expired transfer as failed", async () => {
		const state = await due(fakeApi({ status: "expired" })).status("tf_1")
		expect(state.status).toBe("failed")
	})
})

describe("Due USDC source chain (CCR-55)", () => {
	const source = async (
		extra: Partial<ConstructorParameters<typeof DueAdapter>[1]>,
	) => {
		const sent = await pay(wallet("GCash"), fakeApi(), {
			senderWallet: "wlt_sol",
			baseSenderWallet: "wlt_base",
			...extra,
		})
		return [sent.quote.source.rail, sent.transfer.sender]
	}

	it("is Solana unless Base is chosen", async () => {
		expect(await source({})).toEqual(["solana-local", "wlt_sol"])
		expect(await source({ sourceNetwork: "base" })).toEqual([
			"base-sepolia",
			"wlt_base",
		])
		expect(
			await source({
				sourceNetwork: "base",
				baseUrl: "https://api.due.network",
				liveApproved: true,
			}),
		).toEqual(["base", "wlt_base"])
		expect(await source({ sourceNetwork: "base", baseRail: "custom" })).toEqual(
			["custom", "wlt_base"],
		)
	})
})
