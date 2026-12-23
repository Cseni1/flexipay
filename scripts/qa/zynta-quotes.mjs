// Zynta sandbox quote probe: 100 USDC to each listed currency, on Solana and on Base.
// Creates quotes only (they expire after 60 s); moves no money. Refuses non-test keys.
// Run: node --env-file=.env.local scripts/qa/zynta-quotes.mjs

const key = process.env.ZYNTA_SECRET_KEY?.trim()
const base = process.env.ZYNTA_BASE_URL?.trim() || "https://api.zynta.com"
if (!key?.startsWith("sk_test_")) {
	console.error("ZYNTA_SECRET_KEY must be set to a test (sk_test_) key")
	process.exit(1)
}

// [currency, country, delivery rail]
const CORRIDORS = [
	["NGN", "NG"],
	["KES", "KE"],
	["GHS", "GH"],
	["ZAR", "ZA"],
	["UGX", "UG"],
	["TZS", "TZ"],
	["RWF", "RW"],
	["ETB", "ET"],
	["EGP", "EG"],
	["MWK", "MW"],
	["ZMW", "ZM"],
	["XOF", "SN"],
	["XAF", "CM"],
	["ZWD", "ZW"],
	["AOA", "AO"],
	["USD", "US", "ACH"],
	["EUR", "DE", "SEPA"],
	["GBP", "GB", "FPS"],
	["BRL", "BR"],
	["TRY", "TR"],
]

console.log("chain | currency | 100 USDC pays out | rate | total fee")
for (const chain of ["SOLANA", "BASE"]) {
	for (const [currency, country, rail = "BANK_TRANSFER"] of CORRIDORS) {
		const res = await fetch(`${base}/api/v1/quotes`, {
			method: "POST",
			headers: { "x-api-key": key, "Content-Type": "application/json" },
			body: JSON.stringify({
				direction: "OFF_RAMP",
				sourceChain: chain,
				sourceAsset: "USDC",
				notionalAmount: 100,
				destinationCurrency: currency,
				destinationCountry: country,
				deliveryRail: rail,
			}),
		})
		const json = await res.json().catch(() => ({}))
		const q = json.data
		const fee = q?.feeBreakdown?.totalFee
		console.log(
			res.ok && q
				? `${chain} | ${currency} | ${q.destinationAmount} | ${q.rate} (mid ${q.feeBreakdown?.exchangeRate}) | ${fee?.fiatAmount} ${fee?.fiatCurrency}`
				: `${chain} | ${currency} | refused ${res.status}: ${json.message ?? "no detail"}`,
		)
		// Stay under rate limits.
		await new Promise((r) => setTimeout(r, 700))
	}
}
