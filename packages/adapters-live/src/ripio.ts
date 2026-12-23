import { createHash } from "node:crypto"
import {
	CURRENCY_DECIMALS,
	ProviderError,
	money,
	toMinor,
	type EndpointRef,
	type LegExecution,
	type LegQuote,
	type LegQuoteRequest,
	type PayoutFieldRequirements,
	type Provider,
	type ProviderAdapter,
	type ProviderCapabilities,
	type ProviderErrorCode,
	type ProviderLegState,
} from "@flexipay/domain"
import { decimalToMinor, minorToDecimal } from "./due.ts"
import { jsonRequest, type FetchLike, type HttpResult } from "./http.ts"

// Ripio Ramps off-ramp adapter (CCR-53): USDC to BRL (Pix), MXN (SPEI), COP and ARS. Like Due it
// serves the convert + payout pair:
// - convert: priced from POST /api/v1/quotes/ for the exact input; executing it records the step,
//   because the conversion happens inside the off-ramp order.
// - payout: finds or creates the receiver's fiat account, takes a fresh quote and creates the order
//   (POST /api/v1/offramp/). Ripio only quotes a source amount, so the order is refused when the
//   fresh quote delivers less than the promised local amount minus `maxSlippageBps`.
// Ripio rules: every quote belongs to a Ripio customer, and the receiver must be a KYC-verified
// customer paid into a bank account in their own name. Failed payouts are refunded.
// Chains are EVM only (no Solana), so USDC goes in on Base.
// TODO(funding): bridge Solana USDC to Base (Circle CCTP) and send it to the order's deposit
// address; `fundingInstructions()` returns where to pay. An unfunded order stays processing.
// TODO(travel rule): Ripio requires a declaration of who owns the sending wallet for MXN (from
// 30 Nov 2026) and BRL (from 1 Jan 2027); none is sent yet, so Ripio refuses those orders.
// Any base URL other than the sandbox is refused unless FP_RIPIO_LIVE_APPROVED=1.

export const RIPIO_SANDBOX_BASE_URL = "https://skala-sandbox.ripio.com"
export const RIPIO_PRODUCTION_BASE_URL = "https://skala.ripio.com"
const HEALTH_TTL_MS = 60_000
const CUSTOMER_REF = "ripio_customer_id"
const ACCOUNT_REF = "ripio_fiat_account_id"
const CONVERT_REF = "ripio-convert:"

/** Payout currency -> Ripio payment method. */
const PAYMENT_METHODS: Record<string, string> = {
	BRL: "pix",
	MXN: "bank_transfer",
	COP: "bank_transfer",
	ARS: "bank_transfer",
}

/** Ripio account field -> FlexiPay endpoint detail key; "name" is the recipient's name. */
const ACCOUNT_FIELDS: Record<string, Record<string, string>> = {
	BRL: { pix_key: "pixKey" },
	MXN: { clabe_destination: "clabe", holder_name: "name" },
	ARS: { alias_or_cvu_destination: "accountNumber" },
	COP: {
		counterparty_type: "accountType",
		counterparty_fullname: "name",
		counterparty_id_type: "documentType",
		counterparty_id_number: "documentId",
		beneficiary_institution: "bankCode",
		account_number: "accountNumber",
	},
}

/** Colombian account types: FlexiPay's checking/savings words -> Ripio codes. */
const CO_ACCOUNT_TYPES: Record<string, string> = {
	checking: "cc",
	savings: "ch",
}

const ORDER_STATUS: Record<string, ProviderLegState["status"]> = {
	PENDING: "processing",
	PROCESSING: "processing",
	COMPLETED: "succeeded",
	CANCELLED: "failed",
	REFUNDED: "failed",
}

export interface RipioOptions {
	clientId: string
	clientSecret: string
	liveApproved: boolean
	baseUrl?: string
	/** Ripio chain code the USDC is sent on; defaults to BASE_SEPOLIA (sandbox) or BASE. */
	chain?: string
	/** Sandbox only: the Ripio customer used when the endpoint has none. */
	sandboxCustomerId?: string | null
	/** Wallet Ripio refunds to, for accounts that need an explicit address. */
	refundAddress?: string
	maxSlippageBps?: number
	fetch?: FetchLike
	now?: () => number
}

export interface RipioFee {
	amount: string
	currency: string
	type: string
}

export interface RipioQuote {
	quoteId: string
	fromAmount: string
	/** What the customer receives, after fees. */
	amountOut: string
	rate: string
	fees: RipioFee[]
	expiration: string
}

export interface RipioFundingInstructions {
	chain: string
	address: string
	amount: string
	currency: string
}

function objectOf(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null
}

function text(value: unknown): string {
	return typeof value === "string" ? value : ""
}

function decimalsOf(currency: string): number {
	const d = CURRENCY_DECIMALS[currency]
	if (d === undefined)
		throw new ProviderError(
			"unsupported",
			`Ripio: unknown currency ${currency}`,
		)
	return d
}

/** A stable UUID for one leg attempt: Ripio's `externalRef` is its idempotency key. */
function uuidFor(key: string): string {
	const h = createHash("sha256").update(key).digest("hex")
	const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** Ripio's messages: `detail.message`, a list of `{message}`, or one list per field. */
function errorDetail(detail: unknown): string {
	if (Array.isArray(detail)) return detail.map(errorDetail).join(" ")
	const d = objectOf(detail)
	if (!d) return text(detail)
	if (typeof d.message === "string") return d.message
	return Object.entries(d)
		.map(([field, v]) => `${field}: ${errorDetail(v)}`)
		.join("; ")
}

export class RipioAdapter implements ProviderAdapter {
	readonly id: string
	private readonly row: Provider
	private readonly opts: RipioOptions
	private readonly fetchImpl: FetchLike
	private readonly now: () => number
	private readonly baseUrl: string
	private readonly chain: string
	private token: { value: string; expiresAt: number } | null = null
	private healthCache: { at: number; value: "up" | "down" } | null = null
	private readonly issued = new Map<string, string>()
	private readonly funding = new Map<string, RipioFundingInstructions>()
	/** paymentId -> the USDC minor units of its convert step. */
	private readonly sourceByPayment = new Map<string, bigint>()

	constructor(row: Provider, opts: RipioOptions) {
		this.id = row.id
		this.row = row
		this.opts = opts
		this.fetchImpl = opts.fetch ?? (globalThis.fetch as FetchLike)
		this.now = opts.now ?? (() => Date.now())
		this.baseUrl = (opts.baseUrl ?? RIPIO_SANDBOX_BASE_URL).replace(/\/$/, "")
		this.chain =
			opts.chain ?? (this.mode() === "live" ? "BASE" : "BASE_SEPOLIA")
	}

	capabilities(): ProviderCapabilities {
		return {
			providerId: this.id,
			countries: this.row.countries,
			currencies: this.row.currencies,
			endpointTypes: this.row.endpointTypes,
			legKinds: this.row.legKinds,
			limits: this.row.limits,
			simulated: this.row.simulated,
		}
	}

	/** Sandbox vs live; anything that is not the sandbox host counts as live. */
	mode(): "sandbox" | "live" {
		return this.baseUrl === RIPIO_SANDBOX_BASE_URL ? "sandbox" : "live"
	}

	async quote(req: LegQuoteRequest): Promise<LegQuote> {
		this.assertEnvironment()
		this.assertServes(req.kind)
		if (req.kind === "payout") {
			// The conversion and Ripio's fee are on the convert leg; nothing more is charged.
			this.assertPayout(req.amountIn.currency, req.outCurrency)
			return {
				providerId: this.id,
				fee: money(0n, req.outCurrency),
				fxRate: null,
				amountOut: req.amountIn,
				estimatedTimeSeconds: this.row.estimatedTimeSeconds,
				simulated: this.row.simulated,
			}
		}
		this.assertSource(req.amountIn.currency)
		this.assertPayoutCurrency(req.outCurrency)
		const inDecimals = decimalsOf(req.amountIn.currency)
		const inMinor = toMinor(req.amountIn)
		const quote = await this.createQuote({
			customerId: this.customerFor(req.endpoint),
			fromCurrency: req.amountIn.currency,
			toCurrency: req.outCurrency,
			fromAmount: this.usdcText(inMinor),
		})
		const rate = decimalToMinor(quote.rate, 8)
		const out = decimalToMinor(quote.amountOut, decimalsOf(req.outCurrency))
		if (rate === null || rate <= 0n || out === null)
			throw new Error("Ripio quote returned no amount or rate")
		if (out <= 0n)
			throw new ProviderError(
				"fee_exceeds_amount",
				"Ripio fees exceed the amount",
			)
		let fee = 0n
		for (const f of quote.fees) {
			if (f.currency === req.amountIn.currency)
				fee += decimalToMinor(f.amount, inDecimals) ?? 0n
			else if (f.currency === req.outCurrency)
				fee +=
					((decimalToMinor(f.amount, 8) ?? 0n) * 10n ** BigInt(inDecimals)) /
					rate
			else throw new Error(`Ripio quote has a fee in ${f.currency}`)
		}
		return {
			providerId: this.id,
			fee: money(fee < inMinor ? fee : inMinor, req.amountIn.currency),
			fxRate: minorToDecimal(rate, 8, 7),
			amountOut: money(out, req.outCurrency),
			estimatedTimeSeconds: this.row.estimatedTimeSeconds,
			simulated: this.row.simulated,
		}
	}

	/** POST /api/v1/quotes/ as Ripio takes it (also used by the sandbox probe script). */
	async createQuote(req: {
		customerId: string
		fromCurrency: string
		toCurrency: string
		fromAmount: string
		chain?: string
		paymentMethodType?: string
	}): Promise<RipioQuote> {
		this.assertEnvironment()
		const data = this.ok(
			await this.call("POST", "/api/v1/quotes/", {
				...req,
				chain: req.chain ?? this.chain,
				paymentMethodType:
					req.paymentMethodType ??
					PAYMENT_METHODS[req.toCurrency] ??
					"bank_transfer",
			}),
			"quote",
		)
		if (typeof data.quoteId !== "string")
			throw new Error("Ripio quote returned no quoteId")
		const fees = Array.isArray(data.fees) ? data.fees : []
		return {
			quoteId: data.quoteId,
			fromAmount: text(data.fromAmount),
			amountOut: text(data.finalToAmount),
			rate: text(data.rate),
			fees: fees.map((item) => {
				const f = objectOf(item)
				return {
					amount: text(f?.amount),
					currency: text(f?.currency),
					type: text(f?.type),
				}
			}),
			expiration: text(data.expiration),
		}
	}

	/** Sandbox only: a test customer, because Ripio scopes every quote to one. */
	async createSandboxCustomer(email: string): Promise<string> {
		if (this.mode() === "live")
			throw new ProviderError("unsupported", "Ripio: sandbox only")
		const data = this.ok(
			await this.call("POST", "/api/v1/customers/", {
				email,
				type: "INDIVIDUAL",
			}),
			"customer",
		)
		if (typeof data.customerId !== "string")
			throw new Error("Ripio create customer returned no id")
		return data.customerId
	}

	async execute(leg: LegExecution): Promise<{
		externalRef: string
		partnerRefs?: Record<string, string>
	}> {
		this.assertEnvironment()
		this.assertServes(leg.kind)
		const key = `${leg.legId}:${leg.attempt}`
		if (leg.kind === "convert") {
			this.assertSource(leg.amountIn.currency)
			this.sourceByPayment.set(leg.paymentId, toMinor(leg.amountIn))
			return { externalRef: `${CONVERT_REF}${key}` }
		}
		this.assertPayout(leg.amountIn.currency, leg.outCurrency)
		const known = this.issued.get(key)
		if (known) return { externalRef: known }
		const currency = leg.amountIn.currency
		const source = this.sourceByPayment.get(leg.paymentId)
		if (source === undefined) {
			// TODO: the USDC amount lives in memory; persist it before real use.
			throw new ProviderError(
				"unsupported",
				"Ripio payout needs the convert step's USDC amount",
			)
		}
		const endpoint = leg.endpoint
		if (!endpoint) {
			throw new ProviderError(
				"unsupported",
				"Ripio payout needs the recipient's bank details",
			)
		}
		const customerId = this.customerFor(endpoint)
		const account = await this.fiatAccountFor(customerId, endpoint, currency)
		const amount = this.usdcText(source)
		const quote = await this.createQuote({
			customerId,
			fromCurrency: "USDC",
			toCurrency: currency,
			fromAmount: amount,
		})
		const out = decimalToMinor(quote.amountOut, decimalsOf(currency))
		const floor =
			(toMinor(leg.amountIn) *
				BigInt(10_000 - (this.opts.maxSlippageBps ?? 50))) /
			10_000n
		if (out === null || out < floor) {
			throw new ProviderError(
				"no_fx_rate",
				`Ripio rate moved: the ${currency} amount is below the quoted one`,
			)
		}
		const order = this.ok(
			await this.call("POST", "/api/v1/offramp/", {
				customerId,
				quoteId: quote.quoteId,
				fiatAccountId: account.id,
				externalRef: uuidFor(key),
				...(this.opts.refundAddress
					? { refundAddress: this.opts.refundAddress }
					: {}),
			}),
			"off-ramp order",
		)
		if (typeof order.transactionId !== "string")
			throw new Error("Ripio off-ramp order returned no transactionId")
		const deposit = objectOf(order.depositAddress)
		this.funding.set(order.transactionId, {
			chain: text(deposit?.chain),
			address: text(deposit?.address),
			amount,
			currency: "USDC",
		})
		this.issued.set(key, order.transactionId)
		return {
			externalRef: order.transactionId,
			...(account.created
				? { partnerRefs: { [ACCOUNT_REF]: account.id } }
				: {}),
		}
	}

	/** Where to send the order's USDC; only known to the process that created the order. */
	fundingInstructions(orderId: string): RipioFundingInstructions {
		const known = this.funding.get(orderId)
		if (!known)
			throw new ProviderError(
				"unknown_reference",
				`Ripio has no funding details for ${orderId}`,
			)
		return known
	}

	private customerFor(endpoint: EndpointRef | undefined): string {
		const id =
			endpoint?.partnerRefs?.[CUSTOMER_REF] ??
			(this.mode() === "sandbox" ? this.opts.sandboxCustomerId : null)
		if (!id)
			throw new ProviderError(
				"unsupported",
				"Ripio needs a verified Ripio customer for this recipient",
			)
		return id
	}

	/** The saved or listed account, else a new one; it must be ENABLED to take a payout. */
	private async fiatAccountFor(
		customerId: string,
		endpoint: EndpointRef,
		currency: string,
	): Promise<{ id: string; created: boolean }> {
		const saved = endpoint.partnerRefs?.[ACCOUNT_REF]
		if (saved) return { id: saved, created: false }
		const accountFields = this.accountFields(endpoint, currency)
		const paymentMethodType = PAYMENT_METHODS[currency]!
		const query = new URLSearchParams({ customerId, paymentMethodType })
		const list = this.ok(
			await this.call("GET", `/api/v1/fiatAccounts/?${query}`),
			"fiat account list",
		)
		let account = (Array.isArray(list.results) ? list.results : [])
			.map(objectOf)
			.find((a) => {
				const fields = objectOf(a?.fiatAccountFields)
				return (
					fields !== null &&
					Object.entries(accountFields).every(([k, v]) => fields[k] === v)
				)
			})
		account ??= this.ok(
			await this.call("POST", "/api/v1/fiatAccounts/", {
				customerId,
				paymentMethodType,
				accountFields,
			}),
			"fiat account",
		)
		const id = text(account.fiatAccountId)
		if (!id) throw new Error("Ripio fiat account returned no id")
		if (account.status === "UNCONFIRMED") {
			account = this.ok(
				await this.call(
					"POST",
					`/api/v1/fiatAccounts/${encodeURIComponent(id)}/confirm/`,
				),
				"fiat account confirmation",
			)
		}
		if (account.status !== "ENABLED") {
			throw new ProviderError(
				"unsupported",
				`Ripio bank account is not enabled yet (${text(account.status)})`,
			)
		}
		return { id, created: true }
	}

	private accountFields(
		endpoint: EndpointRef,
		currency: string,
	): Record<string, string> {
		const fields: Record<string, string> = {}
		const missing: string[] = []
		for (const [field, key] of Object.entries(ACCOUNT_FIELDS[currency]!)) {
			let value =
				key === "name"
					? (endpoint.details?.accountHolderName ?? endpoint.recipientName)
					: endpoint.details?.[key]
			if (value && field === "counterparty_type")
				value = CO_ACCOUNT_TYPES[value.toLowerCase()] ?? value
			if (value && field === "counterparty_id_type") value = value.toLowerCase()
			if (value) fields[field] = value
			else missing.push(key === "name" ? "recipient name" : key)
		}
		if (missing.length > 0) {
			throw new ProviderError(
				"unsupported",
				`Ripio account for endpoint ${endpoint.endpointId} is missing ${missing.join(", ")}`,
			)
		}
		return fields
	}

	async payoutRequirements(
		_country: string,
		currency: string,
	): Promise<PayoutFieldRequirements | null> {
		this.assertEnvironment()
		const fields = ACCOUNT_FIELDS[currency]
		if (!fields || !this.row.currencies.includes(currency)) return null
		return {
			detailKeys: Object.values(fields).filter((k) => k !== "name"),
			localFields: [],
		}
	}

	async status(externalRef: string): Promise<ProviderLegState> {
		if (externalRef.startsWith(CONVERT_REF))
			return { status: "succeeded", externalRef }
		this.assertEnvironment()
		const res = await this.call(
			"GET",
			`/api/v1/offramp/${encodeURIComponent(externalRef)}/`,
		)
		if (res.status === 404)
			throw new ProviderError(
				"unknown_reference",
				`Ripio has no order ${externalRef}`,
			)
		const order = this.ok(res, "order status")
		let raw = text(order.status)
		if (!raw) {
			// The documented order object has no status; the customer's history does.
			const history = this.ok(
				await this.call(
					"GET",
					`/api/v1/customers/${encodeURIComponent(text(order.customerId))}/transactions/offramp/?limit=100`,
				),
				"order history",
			)
			const match = (
				Array.isArray(history.transactions) ? history.transactions : []
			)
				.map(objectOf)
				.find((t) => t?.transactionId === externalRef)
			raw = text(match?.status)
		}
		const status = ORDER_STATUS[raw] ?? "processing"
		if (status === "failed") {
			return {
				status,
				externalRef,
				error: { code: "provider_down", message: `Ripio order ${raw}` },
			}
		}
		return { status, externalRef }
	}

	async reverse(externalRef: string): Promise<{ externalRef: string }> {
		// The convert step is only a record, so undoing it moves nothing.
		if (externalRef.startsWith(CONVERT_REF))
			return { externalRef: `${externalRef}:reversed` }
		throw new ProviderError(
			"not_reversible",
			"A Ripio payout cannot be reversed",
		)
	}

	async health(): Promise<"up" | "down"> {
		const t = this.now()
		if (this.healthCache && t - this.healthCache.at < HEALTH_TTL_MS)
			return this.healthCache.value
		let value: "up" | "down" = "down"
		if (this.mode() === "sandbox" || this.opts.liveApproved) {
			try {
				const res = await this.call("GET", "/api/v1/rates/")
				value = res.status === 200 ? "up" : "down"
			} catch {
				value = "down"
			}
		}
		this.healthCache = { at: t, value }
		return value
	}

	/** USDC minor units -> the 6-decimal amount that exists on chain. */
	private usdcText(minor: bigint): string {
		const amount = minorToDecimal(minor, decimalsOf("USDC"), 6)
		if (amount === "0")
			throw new ProviderError("below_min", "Amount too small for Ripio")
		return amount
	}

	/** OAuth2 client credentials; the token is reused until a minute before it expires. */
	private async accessToken(): Promise<string> {
		if (this.token && this.now() < this.token.expiresAt) return this.token.value
		const basic = Buffer.from(
			`${this.opts.clientId}:${this.opts.clientSecret}`,
		).toString("base64")
		const res = await this.fetchImpl(`${this.baseUrl}/oauth2/token/`, {
			method: "POST",
			headers: {
				Authorization: `Basic ${basic}`,
				"Content-Type": "application/x-www-form-urlencoded",
			},
			body: "grant_type=client_credentials",
			signal: AbortSignal.timeout(20_000),
		})
		let json: Record<string, unknown> | null = null
		try {
			json = objectOf(JSON.parse(await res.text()))
		} catch {
			json = null
		}
		if (res.status !== 200 || typeof json?.access_token !== "string")
			throw new Error(`Ripio token request failed (HTTP ${res.status})`)
		const ttl = typeof json.expires_in === "number" ? json.expires_in : 0
		this.token = {
			value: json.access_token,
			expiresAt: this.now() + (ttl - 60) * 1000,
		}
		return this.token.value
	}

	private assertEnvironment() {
		if (this.mode() === "live" && !this.opts.liveApproved) {
			throw new ProviderError(
				"unsupported",
				"Ripio production is not approved for real money",
			)
		}
	}

	private assertServes(kind: string) {
		if (!this.row.legKinds.includes(kind as Provider["legKinds"][number])) {
			throw new ProviderError("unsupported", `Ripio does not serve ${kind}`)
		}
	}

	private assertSource(currency: string) {
		if (currency !== "USDC") {
			throw new ProviderError(
				"unsupported",
				`Ripio does not convert from ${currency}`,
			)
		}
	}

	private assertPayoutCurrency(currency: string) {
		if (!PAYMENT_METHODS[currency] || !this.row.currencies.includes(currency)) {
			throw new ProviderError(
				"unsupported",
				`Ripio does not pay out ${currency}`,
			)
		}
	}

	private assertPayout(amountCurrency: string, outCurrency: string) {
		if (amountCurrency !== outCurrency) {
			throw new ProviderError(
				"currency_mismatch",
				"Ripio payout must be in the local currency; the convert leg runs first",
			)
		}
		this.assertPayoutCurrency(outCurrency)
	}

	private async call(method: "GET" | "POST", path: string, body?: unknown) {
		return jsonRequest(this.fetchImpl, {
			method,
			url: `${this.baseUrl}${path}`,
			headers: { Authorization: `Bearer ${await this.accessToken()}` },
			body,
		})
	}

	/**
	 * Ripio errors are `{ code, type, detail, status }`. A 4xx is a refusal, so nothing moved
	 * (ProviderError); 5xx and network errors stay plain errors because the outcome is unknown.
	 */
	private ok(res: HttpResult, what: string): Record<string, unknown> {
		const json = objectOf(res.json)
		if (res.status >= 200 && res.status < 300 && json) return json
		const code = typeof json?.code === "number" ? json.code : 0
		const detail = errorDetail(json?.detail) || "no detail"
		const message = `Ripio ${what} failed (HTTP ${res.status}${code ? ` ${code}` : ""}: ${detail.slice(0, 200)})`
		if (res.status >= 400 && res.status < 500) {
			const mapped: ProviderErrorCode =
				code === 20104
					? "fee_exceeds_amount"
					: code === 20006
						? "no_fx_rate"
						: "unsupported"
			throw new ProviderError(mapped, message)
		}
		throw new Error(message)
	}
}
