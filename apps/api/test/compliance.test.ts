import assert from "node:assert/strict"
import { Keypair } from "@solana/web3.js"
import { afterAll, afterEach, beforeAll, describe, test } from "vitest"
import { setAlertMailerForTests } from "../src/compliance/audit.ts"
import { readPaymentLimits } from "../src/compliance/limits.ts"
import {
	extractAddresses,
	refreshSanctionsLists,
	SANCTIONS_SOURCES,
} from "../src/compliance/sanctions-list.ts"
import { assertWalletsAllowed } from "../src/compliance/screening.ts"
import {
	captureTravelRule,
	notePayoutFailure,
} from "../src/compliance/index.ts"
import { createMemoryMailer } from "../src/auth/mailer.ts"
import { completeSolanaTransferSettle } from "../src/orchestrator/solana-claim.ts"
import { resetSolanaRuntimeConfigCache } from "../src/solana/runtime-config.ts"
import { auth, startTestServer, type TestServer } from "./helpers.ts"

const BAD_SOL = Keypair.generate().publicKey.toBase58()
const BAD_EVM = "0x175d44451403Edf28469dF03A9280c1197ADb92c"
const GOOD = Keypair.generate().publicKey.toBase58()
const strict = { FP_SCREENING_STRICT: "1" }

let api: TestServer
beforeAll(async () => {
	api = await startTestServer()
})
afterAll(async () => {
	await api.stop()
})
afterEach(() => {
	delete process.env.FP_LIMIT_PER_PAYMENT_USD
	delete process.env.FP_LIMIT_DAILY_USD
	delete process.env.FP_COMPLIANCE_ALERT_EMAIL
	delete process.env.FP_SCREENING_STRICT
	setAlertMailerForTests(null)
})

const fakeLists = (async (url: string) =>
	new Response(
		url.includes("ofac")
			? `<id><idType>Digital Currency Address - SOL</idType>\n <idNumber>${BAD_SOL}</idNumber></id>`
			: `"Associated addresses: ETH: ${BAD_EVM} and others"`,
	)) as typeof fetch
const sources = SANCTIONS_SOURCES.map((s) => ({ ...s, minCount: 1 }))

async function post(path: string, key: string, body: unknown) {
	const res = await fetch(`${api.base}${path}`, {
		method: "POST",
		headers: auth(key),
		body: JSON.stringify(body),
	})
	return { status: res.status, body: (await res.json()) as any }
}

async function bankSetup(key: string) {
	const rcp = await post("/v1/recipients", key, {
		name: "Ana Cruz",
		kind: "individual",
		country: "PH",
	})
	assert.equal(rcp.status, 201)
	return rcp.body.id as string
}

function quote(key: string, value: string) {
	return post("/v1/quotes", key, {
		source: { type: "bank_account", currency: "USD", country: "US" },
		destination: {
			type: "bank_account",
			currency: "PHP",
			country: "PH",
			recipientKind: "individual",
		},
		amount: { side: "send", value: { amount: value, currency: "USD" } },
		feeMode: "PayerPays",
	})
}

async function pay(key: string, recipientId: string, value: string) {
	const q = await quote(key, value)
	assert.equal(q.status, 201, JSON.stringify(q.body))
	return post("/v1/payments", key, {
		quoteId: q.body.id,
		recipientId,
		delivery: "claim_link",
		profile: "one_off",
	})
}

describe("sanctions list parsing", () => {
	test("finds addresses split across chunks and ignores transaction hashes", async () => {
		const uk = SANCTIONS_SOURCES[1]!.patterns
		const text = `ETH: ${BAD_EVM} tx 0x${"a".repeat(64)} SOL: ${GOOD}.`
		const chunks = text.match(/.{1,17}/g)!
		const found = await extractAddresses(chunks, uk)
		assert.deepEqual([...found].sort(), [BAD_EVM.toLowerCase(), GOOD].sort())
	})
})

describe("wallet screening", () => {
	test("strict mode fails closed with no list; lenient mode lets it through", async () => {
		await assert.rejects(
			assertWalletsAllowed(api.db, [GOOD], { context: "t" }, { env: strict }),
			{ code: "screening_unavailable" },
		)
		await assertWalletsAllowed(api.db, [GOOD], { context: "t" }, { env: {} })
	})

	test("refresh loads both lists; a failed refresh keeps them; hits and stale lists block", async () => {
		const loaded = await refreshSanctionsLists(api.db, {
			fetchImpl: fakeLists,
			sources,
		})
		assert.ok(
			loaded.every((r) => r.ok),
			JSON.stringify(loaded),
		)
		const failed = await refreshSanctionsLists(api.db, {
			fetchImpl: (async () =>
				new Response("x", { status: 500 })) as typeof fetch,
		})
		assert.ok(failed.every((r) => !r.ok))

		await assertWalletsAllowed(
			api.db,
			[GOOD],
			{ context: "t" },
			{ env: strict },
		)
		for (const address of [BAD_SOL, BAD_EVM, BAD_EVM.toLowerCase()]) {
			await assert.rejects(
				assertWalletsAllowed(
					api.db,
					[GOOD, address],
					{ context: "t" },
					{ env: {} },
				),
				{ code: "sanctions_blocked" },
			)
		}
		const later = new Date(Date.now() + 8 * 24 * 3600 * 1000)
		await assert.rejects(
			assertWalletsAllowed(
				api.db,
				[GOOD],
				{ context: "t" },
				{ env: strict, now: later },
			),
			{ code: "screening_unavailable" },
		)
	})

	test("optional Chainalysis hit blocks", async () => {
		const fetchImpl = (async () =>
			new Response(JSON.stringify({ identifications: [{}] }))) as typeof fetch
		await assert.rejects(
			assertWalletsAllowed(
				api.db,
				[GOOD],
				{ context: "t" },
				{
					env: { CHAINALYSIS_SANCTIONS_API_KEY: "k" },
					fetchImpl,
				},
			),
			{ code: "sanctions_blocked" },
		)
	})

	test("linking a sanctioned wallet is refused, and the operator sees the alert", async () => {
		const { key, orgId } = await api.newOrg()
		const recipientId = await bankSetup(key)
		const res = await post("/v1/endpoints", key, {
			recipientId,
			type: "crypto_wallet",
			country: "",
			currency: "USDC",
			network: "solana",
			details: { address: BAD_SOL },
			simulated: true,
		})
		assert.equal(res.status, 422, JSON.stringify(res.body))
		assert.equal(res.body.code, "sanctions_blocked")

		process.env.FP_OPERATOR_ORG_IDS = orgId
		const overview = await fetch(`${api.base}/v1/ops/compliance`, {
			headers: auth(key),
		})
		const body = (await overview.json()) as any
		delete process.env.FP_OPERATOR_ORG_IDS
		assert.equal(overview.status, 200)
		assert.ok(body.alerts.some((a: any) => a.kind === "sanctions_hit"))
	})
})

describe("limits, alerts and travel rule", () => {
	test("over-limit payments are blocked with a clear error and an alert email", async () => {
		const mail = createMemoryMailer()
		setAlertMailerForTests(mail)
		process.env.FP_COMPLIANCE_ALERT_EMAIL = "ops@example.com"
		process.env.FP_LIMIT_PER_PAYMENT_USD = "100"
		process.env.FP_LIMIT_DAILY_USD = "150"
		const { key } = await api.newOrg()
		const recipientId = await bankSetup(key)

		const big = await pay(key, recipientId, "10100")
		assert.equal(big.status, 422, JSON.stringify(big.body))
		assert.equal(big.body.code, "limit_exceeded")
		assert.equal((await pay(key, recipientId, "10000")).status, 201)
		const daily = await pay(key, recipientId, "6000")
		assert.equal(daily.status, 422)
		assert.match(daily.body.message, /24-hour limit of 150\.00 USD/)
		assert.equal(mail.outbox.length, 1) // throttled per customer and kind
	})

	test("defaults and off switch", () => {
		assert.equal(readPaymentLimits({}).perPayment, 1_000_000n)
		assert.equal(readPaymentLimits({ FP_LIMIT_DAILY_USD: "off" }).daily, null)
		assert.throws(() => readPaymentLimits({ FP_LIMIT_DAILY_USD: "ten" }))
	})

	test("travel-rule data is stored with the payment, using the sender profile", async () => {
		const { key } = await api.newOrg("Acme Ltd")
		const recipientId = await bankSetup(key)
		const profile = await post("/v1/compliance/originator", key, {
			name: "Acme Ltd",
			addressLine1: "1 High Street",
			addressCity: "London",
			postalCode: "E1 1AA",
			country: "GB",
		})
		assert.equal(profile.status, 200)
		const created = await pay(key, recipientId, "5000")
		assert.equal(created.status, 201)
		const row = await api.db.travelRuleRecord.findUniqueOrThrow({
			where: { paymentId: created.body.id },
		})
		const data = row.data as any
		assert.equal(data.originator.address.city, "London")
		assert.equal(data.beneficiary.name, "Ana Cruz")
		assert.equal(data.beneficiary.country, "PH")
		assert.ok(data.missing.includes("beneficiary.account"))
		assert.deepEqual(
			(await captureTravelRule(api.db, created.body.id)).originator,
			data.originator,
		)
	})

	test("many failed payouts raise one alert", async () => {
		const { orgId } = await api.newOrg()
		for (let i = 0; i < 7; i++)
			await notePayoutFailure(api.db, orgId, "pay_x", "provider_down")
		const alerts = await api.db.complianceEvent.count({
			where: { organizationId: orgId, kind: "many_failed_payouts" },
		})
		assert.equal(alerts, 1)
	})
})

describe("Solana transfers", () => {
	test("a sanctioned merchant wallet is refused and a sanctioned payer is never credited", async () => {
		process.env.FP_SOLANA_CLUSTER = "devnet"
		process.env.FP_SOLANA_TGBP_MINT = Keypair.generate().publicKey.toBase58()
		process.env.FP_SOLANA_TGBP_DECIMALS = "6"
		resetSolanaRuntimeConfigCache()
		await refreshSanctionsLists(api.db, { fetchImpl: fakeLists, sources })
		const { key } = await api.newOrg()

		const refused = await post("/v1/payment-requests", key, {
			amount: "500",
			merchantWallet: BAD_SOL,
		})
		assert.equal(
			refused.body.code,
			"sanctions_blocked",
			JSON.stringify(refused.body),
		)

		const ok = await post("/v1/payment-requests", key, {
			amount: "500",
			merchantWallet: GOOD,
		})
		assert.equal(ok.status, 201, JSON.stringify(ok.body))
		const id = ok.body.id as string
		await assert.rejects(
			completeSolanaTransferSettle(api.db, id, {
				signature: "sig-from-sanctioned-payer",
				destination: GOOD,
				payer: BAD_SOL,
			}),
			{ code: "sanctions_blocked" },
		)
		const settle = await api.db.leg.findFirstOrThrow({
			where: { paymentId: id, kind: "settle" },
		})
		assert.equal(settle.releaseTxRef, null)
		assert.equal(settle.status, "processing")
		delete process.env.FP_SOLANA_TGBP_MINT
		delete process.env.FP_SOLANA_TGBP_DECIMALS
		resetSolanaRuntimeConfigCache()
	})
})
