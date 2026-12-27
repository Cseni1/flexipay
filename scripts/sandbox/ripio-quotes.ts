// Read-only Ripio sandbox quote probe (CCR-53). Moves no money.
//   node --env-file=.env.local scripts/sandbox/ripio-quotes.ts
// Needs RIPIO_CLIENT_ID and RIPIO_CLIENT_SECRET. Without RIPIO_SANDBOX_CUSTOMER_ID it creates a
// throwaway sandbox customer, because Ripio scopes every quote to one. Never prints keys.

import { readFileSync } from "node:fs"
import {
	RIPIO_SANDBOX_BASE_URL,
	RipioAdapter,
} from "../../packages/adapters-live/src/index.ts"

const clientId = process.env.RIPIO_CLIENT_ID?.trim()
const clientSecret = process.env.RIPIO_CLIENT_SECRET?.trim()
if (!clientId || !clientSecret) {
	console.error("Set RIPIO_CLIENT_ID and RIPIO_CLIENT_SECRET")
	process.exit(1)
}

const config = JSON.parse(
	readFileSync(new URL("../../config/providers.json", import.meta.url), "utf8"),
)
const row = config.providers.find(
	(p: { id: string }) => p.id === "ripio_sandbox",
)
const ripio = new RipioAdapter(row, {
	clientId,
	clientSecret,
	baseUrl: RIPIO_SANDBOX_BASE_URL,
	liveApproved: false,
})

const customerId =
	process.env.RIPIO_SANDBOX_CUSTOMER_ID?.trim() ||
	(await ripio.createSandboxCustomer(`ripio-probe-${Date.now()}@example.com`))

// USDC pairs are what FlexiPay needs; RTEST -> ARS is Ripio's own sandbox test pair.
const pairs = [
	{ fromCurrency: "USDC", toCurrency: "BRL" },
	{ fromCurrency: "USDC", toCurrency: "MXN" },
	{ fromCurrency: "RTEST", toCurrency: "ARS", chain: "ETHEREUM_SEPOLIA" },
]
for (const pair of pairs) {
	const label = `100 ${pair.fromCurrency} -> ${pair.toCurrency}`
	try {
		const q = await ripio.createQuote({
			...pair,
			customerId,
			fromAmount: "100",
		})
		const fees = q.fees.map((f) => `${f.amount} ${f.currency} (${f.type})`)
		console.log(
			`${label}: ${q.amountOut} ${pair.toCurrency}, rate ${q.rate}, fees ${fees.join(", ") || "none"}`,
		)
	} catch (error) {
		console.log(`${label}: ${error instanceof Error ? error.message : error}`)
	}
}
