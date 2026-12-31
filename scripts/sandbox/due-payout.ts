// CCR-55: end-to-end Due SANDBOX payout through DueAdapter, paid for with a simulated GBP
// Faster Payments pay-in (POST /dev/payin, sandbox only): quote -> create transfer -> pay in ->
// poll until Due finishes. No real money: the sandbox base URL is fixed, recipients are made up.
// USDC funding is not covered: Due matches a USDC deposit to a wallet linked on the account,
// and an API key may not link one (POST /v1/wallets answers err_forbidden).
//
//   DUE_SANDBOX_API_KEY=... DUE_SANDBOX_ACCOUNT_ID=... node scripts/sandbox/due-payout.ts
import { money, type EndpointRef } from "@flexipay/domain"
import { loadConfig } from "../../packages/domain/src/config/load.ts"
import { DueAdapter } from "../../packages/adapters-live/src/due.ts"

const API = "https://api.sandbox.due.network"

const apiKey = process.env.DUE_SANDBOX_API_KEY
const accountId = process.env.DUE_SANDBOX_ACCOUNT_ID
if (!apiKey || !accountId) throw new Error("Due sandbox keys are not set")

const headers = {
	Authorization: `Bearer ${apiKey}`,
	"Due-Account-Id": accountId,
	"Content-Type": "application/json",
}

async function api(path: string, body?: unknown): Promise<unknown> {
	const res = await fetch(`${API}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	})
	const text = await res.text()
	if (!res.ok)
		throw new Error(`${path} HTTP ${res.status}: ${text.slice(0, 300)}`)
	return text ? JSON.parse(text) : null
}

const loaded = await loadConfig(
	new URL("../../config", import.meta.url).pathname,
)
if (!loaded.ok) throw new Error("config is invalid")
const row = loaded.config.providers.find((p) => p.id === "due_sandbox")!

const adapter = new DueAdapter(row, {
	apiKey,
	accountId,
	liveApproved: false,
})

const CASES: { currency: string; endpoint: EndpointRef }[] = [
	{
		currency: "NGN",
		endpoint: {
			endpointId: "sandbox_ng_bank",
			type: "bank_account",
			country: "NG",
			currency: "NGN",
			details: { accountNumber: "0123456789", bankCode: "Access Bank" },
			recipientName: "Ada Sandbox",
			recipientKind: "individual",
		},
	},
	{
		currency: "PHP",
		endpoint: {
			endpointId: "sandbox_ph_wallet",
			type: "ewallet",
			country: "PH",
			currency: "PHP",
			details: { phoneNumber: "+639171234567", bankCode: "GCash" },
			recipientName: "Juan Sandbox",
			recipientKind: "individual",
		},
	},
]

let failed = false
for (const c of CASES) {
	try {
		const convert = {
			kind: "convert" as const,
			amountIn: money("2000", "GBP"),
			outCurrency: c.currency,
			endpoint: c.endpoint,
		}
		const quote = await adapter.quote(convert)
		console.log(
			c.currency,
			"20 GBP quotes",
			quote.amountOut.amount,
			"minor units",
		)
		const ids = { paymentId: `p_${c.currency}`, attempt: 1 }
		await adapter.execute({ ...convert, ...ids, legId: `c_${c.currency}` })
		const { externalRef } = await adapter.execute({
			kind: "payout",
			amountIn: quote.amountOut,
			outCurrency: c.currency,
			endpoint: c.endpoint,
			legId: `o_${c.currency}`,
			...ids,
		})
		console.log(c.currency, "transfer", externalRef)
		const funding = await adapter.fundingInstructions(externalRef)
		const transfer = (await api(`/v1/transfers/${externalRef}`)) as {
			transferInstructions: { memo?: string }
		}
		await api("/dev/payin", {
			currency: funding.currency,
			rail: funding.rail,
			amount: funding.amount,
			reference: transfer.transferInstructions.memo,
			sender: {
				schema: "bank_uk",
				accountType: "individual",
				firstName: "Sam",
				lastName: "Sender",
				accountNumber: "12345678",
				sortCode: "040004",
			},
			recipient: funding.details,
		})
		console.log(c.currency, "paid in", funding.amount, funding.currency)
		let status = ""
		let raw = ""
		for (let i = 0; i < 36; i++) {
			const t = (await api(`/v1/transfers/${externalRef}`)) as {
				status: string
			}
			raw = t.status
			status = (await adapter.status(externalRef)).status
			if (status !== "processing") break
			await new Promise((r) => setTimeout(r, 5000))
		}
		console.log(c.currency, "final", externalRef, raw, "->", status)
		if (status === "failed") failed = true
	} catch (e) {
		failed = true
		console.log(c.currency, "ERROR", e instanceof Error ? e.message : e)
	}
}
process.exit(failed ? 1 : 0)
