// Sandbox probe: real Etherfuse quotes for USDC -> MXN and MXN -> USDC. No money moves.
// Run from the repo root:
//   node --env-file=<your .env.local> scripts/probe/etherfuse.ts [--order]
// --order also creates one off-ramp order (never funded) and cancels it.
import { randomBytes, randomInt } from "node:crypto"
import {
	ETHERFUSE_SANDBOX_BASE_URL as BASE,
	EtherfuseAdapter,
} from "../../packages/adapters-live/src/etherfuse.ts"

const key = process.env.ETHERFUSE_SANDBOX_API_KEY?.trim()
if (!key) throw new Error("ETHERFUSE_SANDBOX_API_KEY is not set")

async function api(method: "GET" | "POST", path: string, body?: unknown) {
	const res = await fetch(`${BASE}${path}`, {
		method,
		headers: { Authorization: key!, "Content-Type": "application/json" },
		body: body ? JSON.stringify(body) : undefined,
	})
	return { status: res.status, json: (await res.json()) as any }
}

const me = (await api("GET", "/me")).json
const org = `/organization/${me.id}`
const assets = (await api("GET", "/supported_assets?chain=solana")).json
const usdc: string = assets.tokens.find((t: any) => t.symbol === "USDC").asset

const ready = (rail: string, direction: string, list: any[]) =>
	list.find((a) => a.rails?.[rail]?.[direction]?.status === "ready")

async function account(
	kind: "wallet" | "bank",
	rail: string,
	create: () => unknown,
) {
	const find = async () =>
		ready(
			rail,
			"source",
			(await api("GET", `${org}/payment_accounts?kinds=${kind}`)).json.items,
		)
	let found = await find()
	if (found) return found.id as string
	const made = await api("POST", `${org}/payment_account`, create())
	if (made.status >= 300)
		throw new Error(`register ${kind}: ${made.json.detail}`)
	for (let i = 0; i < 20 && !found; i++) {
		await new Promise((r) => setTimeout(r, 2000))
		found = await find()
	}
	if (!found) throw new Error(`${kind} account never became ready`)
	return found.id as string
}

// Throwaway devnet address (nobody holds its key) and a random CLABE with a valid check digit.
function address() {
	const abc = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
	let n = BigInt(`0x${randomBytes(32).toString("hex")}`)
	let out = ""
	for (; n > 0n; n /= 58n) out = abc[Number(n % 58n)] + out
	return out
}
function clabe() {
	const body = `012180${String(randomInt(10 ** 11)).padStart(11, "0")}`
	const sum = [...body].reduce(
		(s, d, i) => s + Number(d) * [3, 7, 1][i % 3]!,
		0,
	)
	return body + ((10 - (sum % 10)) % 10)
}

const wallet = await account("wallet", "solana", () => ({
	kind: "wallet",
	label: "FlexiPay probe wallet",
	accountDetails: { kind: "address", address: address(), chain: "solana" },
}))
const bank = await account("bank", "spei", () => ({
	kind: "bank",
	label: "FlexiPay probe CLABE",
	country: "MX",
	currency: "MXN",
	accountDetails: { kind: "clabe", clabe: clabe() },
	// Etherfuse's published sandbox test person.
	registrationInfo: {
		accountHolderName: "CARLOS RAMIREZ LOPEZ",
		taxId: "HEGL900101AB6",
	},
}))

async function quote(
	from: string,
	to: string,
	sourceAmount: string,
	sourceAsset: string,
	destinationAsset: string,
) {
	const res = await api("POST", `${org}/quote`, {
		source: { type: "stored", id: from },
		destination: { type: "stored", id: to },
		sourceAmount,
		sourceAsset,
		destinationAsset,
	})
	const name = (a: string) => (a === usdc ? "USDC" : a.split(/[-:]/)[0]!)
	const label = `${sourceAmount} ${name(sourceAsset)} -> ${name(destinationAsset)}`
	if (res.status >= 300) {
		console.log(`${label}: HTTP ${res.status} ${res.json.detail}`)
		return
	}
	const q = res.json
	const fees = q.fees
		.map((f: any) => `${f.type} ${f.amount} ${name(f.asset)}`)
		.join(", ")
	console.log(
		`${label}: out ${q.destinationAmount}, fee ${q.feeAmount} ${name(sourceAsset)} (${q.feeBps} bps; ${fees}), rate ${q.rateAfterFees}, mid ${q.midMarketRate}`,
	)
}

await quote(wallet, bank, "100", usdc, "MXN")
await quote(wallet, bank, "25", usdc, "MXN")
await quote(bank, wallet, "500", "MXN", usdc)

if (process.argv.includes("--order")) {
	const adapter = new EtherfuseAdapter(
		{
			id: "etherfuse_sandbox",
			legKinds: ["convert", "payout"],
			simulated: true,
		} as any,
		{ apiKey: key, liveApproved: false },
	)
	const { externalRef } = await adapter.execute({
		kind: "payout",
		paymentId: "probe",
		legId: `probe-${Date.now()}`,
		attempt: 1,
		amountIn: { amount: "20000", currency: "MXN" },
		outCurrency: "MXN",
		endpoint: {
			endpointId: "probe",
			type: "bank_account",
			country: "MX",
			currency: "MXN",
			partnerRefs: { etherfuse_bank_account_id: bank },
		},
	})
	// The deposit details can arrive a few seconds after the order is created.
	const poll = async (
		read: () => Promise<{ details: Record<string, unknown> | null }>,
	) => {
		let value = await read()
		for (let i = 0; i < 10 && !Object.keys(value.details ?? {}).length; i++) {
			await new Promise((r) => setTimeout(r, 2000))
			value = await read()
		}
		return value
	}
	const funding = (await poll(() =>
		adapter.fundingInstructions(externalRef),
	)) as Awaited<ReturnType<typeof adapter.fundingInstructions>>
	console.log(
		`off-ramp order for 200.00 MXN: status ${(await adapter.status(externalRef)).status}, send ${funding.amount} USDC on ${funding.rail}, fields ${Object.keys(funding.details ?? {}).join("+")}`,
	)
	console.log(
		`cancel: HTTP ${(await api("POST", `${org}/order/${externalRef}/cancel`)).status}`,
	)

	const onramp = await adapter.quoteOnramp({
		amountIn: { amount: "50000", currency: "MXN" },
		bankAccountId: bank,
	})
	const pay = await adapter.createOnrampOrder(onramp.quoteId)
	const spei = (await poll(async () => {
		const value = await adapter.fundingInstructions(pay.orderId)
		// An on-ramp has its reference at once; the CLABE follows.
		return value.details?.clabe ? value : { ...value, details: null }
	})) as typeof pay
	console.log(
		`on-ramp order: pay ${pay.amount} MXN on ${pay.rail}, fields ${Object.keys(spei.details ?? pay.details ?? {}).join("+")}`,
	)
	console.log(
		`cancel: HTTP ${(await api("POST", `${org}/order/${pay.orderId}/cancel`)).status}`,
	)
}
