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
	type ProviderLegState,
} from "@flexipay/domain"
import { decimalToMinor, minorToDecimal } from "./due.ts"
import { jsonRequest, type FetchLike, type HttpResult } from "./http.ts"

// Zynta off-ramp adapter, sandbox only. Zynta converts USDC to local currency and pays the bank in
// one transfer, so it serves the convert + payout pair like Due:
// - convert: priced by POST /api/v1/quotes for the exact USDC input; executing it records the
//   amount, because the conversion happens inside the payout transfer.
// - payout: creates/reuses a recipient, takes a fresh quote (quotes live 60 s) and creates the
//   transfer (POST /api/v1/off-ramp). Funding it (sending the USDC to Zynta's deposit address) is
//   outside this adapter: `fundingInstructions()` returns the transfer as Zynta reports it.
// Zynta has no Solana (6 Nov and 23 Dec 2026), so USDC is quoted on Base; bridging Solana USDC to
// Base (Circle CCTP) is not built. Sandbox and live share one host: the key prefix picks the
// environment, and any key that is not sk_test_ is refused unless FP_ZYNTA_LIVE_APPROVED=1.
// Not verified against a real response: the off-ramp create/status body and its status words
// (no transfer has been made). Quote, recipient fields and errors were checked on the sandbox.

export const ZYNTA_BASE_URL = "https://api.zynta.com"
const HEALTH_TTL_MS = 60_000
const RECIPIENT_REF = "zynta_recipient_id"
const CONVERT_REF = "zynta-convert:"
const USDC_DECIMALS = 6
/** Most the payout quote may fall short of the promised local amount (rate moved since convert). */
const DEFAULT_MAX_SHORTFALL_BPS = 50n

/** Payout currency -> Zynta destination country and delivery rail. */
const CORRIDORS: Record<string, { country: string; rail: string }> = {
	NGN: { country: "NG", rail: "BANK_TRANSFER" },
	KES: { country: "KE", rail: "BANK_TRANSFER" },
	GHS: { country: "GH", rail: "BANK_TRANSFER" },
	ZAR: { country: "ZA", rail: "BANK_TRANSFER" },
	UGX: { country: "UG", rail: "BANK_TRANSFER" },
	TZS: { country: "TZ", rail: "BANK_TRANSFER" },
}

/** Anything not listed (pending, awaiting deposit, unknown words) stays processing. */
const SUCCEEDED = new Set(["completed", "succeeded", "settled"])
const FAILED = new Set([
	"failed",
	"cancelled",
	"canceled",
	"expired",
	"rejected",
	"refunded",
])

export interface ZyntaOptions {
	/** Secret key (x-api-key). */
	apiKey: string
	liveApproved: boolean
	baseUrl?: string
	/** Chain the USDC is sent on: BASE (default), ETHEREUM, TRON, BSC or STELLAR. */
	sourceChain?: string
	maxShortfallBps?: bigint
	fetch?: FetchLike
	now?: () => number
}

interface ZyntaQuote {
	quoteId: string
	outMinor: bigint
	/** Total fee in USDC minor units. */
	feeMinor: bigint
	rate: string
}

function objectOf(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null
}

export class ZyntaAdapter implements ProviderAdapter {
	readonly id: string
	private readonly row: Provider
	private readonly opts: ZyntaOptions
	private readonly fetchImpl: FetchLike
	private readonly now: () => number
	private readonly baseUrl: string
	private readonly sourceChain: string
	private readonly issued = new Map<string, string>()
	/** endpointId -> Zynta recipient id, so a second leg does not create another. */
	private readonly recipients = new Map<string, string>()
	/** paymentId -> USDC minor units, set when the convert step runs. */
	private readonly sourceByPayment = new Map<string, bigint>()
	private healthCache: { at: number; value: "up" | "down" } | null = null

	constructor(row: Provider, opts: ZyntaOptions) {
		this.id = row.id
		this.row = row
		this.opts = opts
		this.fetchImpl = opts.fetch ?? (globalThis.fetch as FetchLike)
		this.now = opts.now ?? (() => Date.now())
		this.baseUrl = (opts.baseUrl ?? ZYNTA_BASE_URL).replace(/\/$/, "")
		this.sourceChain = opts.sourceChain ?? "BASE"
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

	/** Sandbox vs live, for the operator partner-status route. */
	mode(): "sandbox" | "live" {
		return this.opts.apiKey.startsWith("sk_test_") ? "sandbox" : "live"
	}

	async quote(req: LegQuoteRequest): Promise<LegQuote> {
		this.assertEnvironment()
		this.assertServes(req.kind)
		if (req.kind !== "convert") {
			// payout: the conversion and Zynta's fees are on the convert leg.
			this.assertPayout(req)
			return this.legQuote(money(0n, req.outCurrency), null, req.amountIn)
		}
		const inMinor = this.usdcMinor(req)
		const q = await this.fetchQuote(inMinor, req.outCurrency)
		return this.legQuote(
			money(q.feeMinor < inMinor ? q.feeMinor : inMinor, "USDC"),
			q.rate,
			money(q.outMinor, req.outCurrency),
		)
	}

	async execute(leg: LegExecution): Promise<{
		externalRef: string
		partnerRefs?: Record<string, string>
	}> {
		this.assertEnvironment()
		this.assertServes(leg.kind)
		const key = `${leg.legId}:${leg.attempt}`
		if (leg.kind === "convert") {
			this.sourceByPayment.set(leg.paymentId, this.usdcMinor(leg))
			return { externalRef: `${CONVERT_REF}${key}` }
		}
		this.assertPayout(leg)
		const known = this.issued.get(key)
		if (known) return { externalRef: known }

		const source = this.sourceByPayment.get(leg.paymentId)
		if (source === undefined) {
			// Zynta quotes from the source amount only, so there is nothing safe to guess.
			throw new ProviderError(
				"unsupported",
				"Zynta payout needs the USDC amount from its convert step",
			)
		}
		const recipient = await this.recipientFor(leg.endpoint)
		const currency = leg.amountIn.currency
		const quote = await this.fetchQuote(source, currency, recipient.id)
		const owed = toMinor(leg.amountIn)
		const floor =
			owed -
			(owed * (this.opts.maxShortfallBps ?? DEFAULT_MAX_SHORTFALL_BPS)) /
				10_000n
		if (quote.outMinor < floor) {
			throw new ProviderError(
				"unsupported",
				`Zynta rate moved: the payout would deliver less than the quoted ${currency} amount`,
			)
		}
		const transfer = this.ok(
			await this.call(
				"POST",
				"/api/v1/off-ramp",
				{
					quoteId: quote.quoteId,
					recipientId: recipient.id,
					clientReference: key,
					source: "external",
				},
				{ "Idempotency-Key": key },
			),
			"transfer",
		)
		const id = transfer.id ?? transfer.transferId
		if (typeof id !== "string" || id.length === 0)
			throw new Error("Zynta create transfer returned no id")
		this.issued.set(key, id)
		return {
			externalRef: id,
			...(recipient.created
				? { partnerRefs: { [RECIPIENT_REF]: recipient.id } }
				: {}),
		}
	}

	/** The transfer as Zynta reports it, including where to send the USDC. */
	async fundingInstructions(
		transferId: string,
	): Promise<{ chain: string; details: Record<string, unknown> }> {
		this.assertEnvironment()
		return {
			chain: this.sourceChain,
			details: await this.readTransfer(transferId),
		}
	}

	async status(externalRef: string): Promise<ProviderLegState> {
		if (externalRef.startsWith(CONVERT_REF))
			return { status: "succeeded", externalRef }
		this.assertEnvironment()
		const data = await this.readTransfer(externalRef)
		const raw = typeof data.status === "string" ? data.status.toLowerCase() : ""
		if (SUCCEEDED.has(raw)) return { status: "succeeded", externalRef }
		if (FAILED.has(raw)) {
			return {
				status: "failed",
				externalRef,
				error: { code: "provider_down", message: `Zynta transfer ${raw}` },
			}
		}
		return { status: "processing", externalRef }
	}

	async reverse(externalRef: string): Promise<{ externalRef: string }> {
		// The convert step is only a record, so undoing it moves nothing.
		if (externalRef.startsWith(CONVERT_REF))
			return { externalRef: `${externalRef}:reversed` }
		throw new ProviderError(
			"not_reversible",
			"A Zynta payout cannot be reversed",
		)
	}

	async health(): Promise<"up" | "down"> {
		const t = this.now()
		if (this.healthCache && t - this.healthCache.at < HEALTH_TTL_MS)
			return this.healthCache.value
		let value: "up" | "down" = "down"
		if (this.mode() === "sandbox" || this.opts.liveApproved) {
			try {
				const res = await this.call("GET", "/api/v1/recipients?limit=1")
				value = res.status === 200 ? "up" : "down"
			} catch {
				value = "down"
			}
		}
		this.healthCache = { at: t, value }
		return value
	}

	/**
	 * CCR-43: what Zynta's KYC needs for an individual recipient. FlexiPay does not collect
	 * dateOfBirth or phoneNumber for bank endpoints yet, so routing excludes Zynta until it does.
	 */
	async payoutRequirements(
		_country: string,
		currency: string,
	): Promise<PayoutFieldRequirements | null> {
		this.assertEnvironment()
		if (!this.serves(currency)) return null
		return {
			detailKeys: [
				"accountNumber",
				"bankName",
				...(currency === "NGN" ? ["bankCode"] : []),
				"documentType",
				"documentId",
				"email",
				"phoneNumber",
				"dateOfBirth",
			],
			localFields: ["address.line1", "address.city"],
		}
	}

	private async fetchQuote(
		sourceMinor: bigint,
		currency: string,
		recipientId?: string,
	): Promise<ZyntaQuote> {
		if (!this.serves(currency)) {
			throw new ProviderError(
				"unsupported",
				`Zynta does not pay out ${currency}`,
			)
		}
		const corridor = CORRIDORS[currency]!
		const data = this.ok(
			await this.call("POST", "/api/v1/quotes", {
				direction: "OFF_RAMP",
				sourceChain: this.sourceChain,
				sourceAsset: "USDC",
				notionalAmount: Number(minorToDecimal(sourceMinor, USDC_DECIMALS)),
				destinationCurrency: currency,
				destinationCountry: corridor.country,
				deliveryRail: corridor.rail,
				...(recipientId ? { recipientId } : {}),
			}),
			"quote",
		)
		const decimals = CURRENCY_DECIMALS[currency]!
		const breakdown = objectOf(data.feeBreakdown)
		// Zynta deducts fees from the output and reports the total in the local currency, next to
		// the rate before fees; the fee in USDC is one divided by the other (rounded up).
		const feeLocal = decimalToMinor(
			objectOf(breakdown?.totalFee)?.fiatAmount,
			8,
		)
		const midRate = decimalToMinor(breakdown?.exchangeRate, 8)
		const outMinor = decimalToMinor(data.destinationAmount, decimals)
		const rate = decimalToMinor(
			midRate ? breakdown?.exchangeRate : data.rate,
			4,
		)
		if (typeof data.quoteId !== "string" || outMinor === null || !rate)
			throw new Error("Zynta quote returned no id, amount or rate")
		if (outMinor <= 0n)
			throw new ProviderError(
				"fee_exceeds_amount",
				"Zynta fees exceed the amount",
			)
		const unit = 10n ** BigInt(USDC_DECIMALS)
		return {
			quoteId: data.quoteId,
			outMinor,
			feeMinor:
				feeLocal !== null && midRate
					? (feeLocal * unit + midRate - 1n) / midRate
					: 0n,
			rate: `${rate / 10_000n}.${(rate % 10_000n).toString().padStart(4, "0")}`,
		}
	}

	/** CCR-32: reuse the recipient persisted on the endpoint, else create one from its details. */
	private async recipientFor(
		endpoint: EndpointRef | undefined,
	): Promise<{ id: string; created: boolean }> {
		if (!endpoint) {
			throw new ProviderError(
				"unsupported",
				"Zynta payout needs the recipient's bank details",
			)
		}
		const known =
			endpoint.partnerRefs?.[RECIPIENT_REF] ??
			this.recipients.get(endpoint.endpointId)
		if (known) return { id: known, created: false }
		if (endpoint.recipientKind === "company") {
			// Zynta business KYB also needs a registration number and directors.
			throw new ProviderError(
				"unsupported",
				"Zynta company recipients are not supported yet",
			)
		}
		const d = endpoint.details ?? {}
		const address = endpoint.recipientAddress
		const name = (endpoint.recipientName ?? "").trim().split(/\s+/)
		const firstName =
			d.firstName ?? (name.length > 1 ? name.slice(0, -1).join(" ") : name[0])
		const lastName = d.lastName ?? name[name.length - 1]
		const required: Record<string, string | undefined> = {
			firstName,
			lastName,
			accountNumber: d.accountNumber,
			bankName: d.bankName,
			documentType: d.documentType,
			documentId: d.documentId,
			email: d.email,
			phoneNumber: d.phoneNumber,
			dateOfBirth: d.dateOfBirth,
			"address.line1": address?.line1,
			"address.city": address?.city,
		}
		const missing = Object.keys(required).filter((k) => !required[k])
		if (missing.length > 0) {
			throw new ProviderError(
				"unsupported",
				`Zynta recipient for endpoint ${endpoint.endpointId} is missing ${missing.join(", ")}`,
			)
		}
		const data = this.ok(
			await this.call("POST", "/api/v1/recipients/individual", {
				firstName,
				lastName,
				email: d.email,
				phoneNumber: d.phoneNumber,
				dateOfBirth: d.dateOfBirth,
				country: endpoint.country,
				idType: d.documentType,
				idNumber: d.documentId,
				address: {
					street: address!.line1,
					city: address!.city,
					country: address!.country || endpoint.country,
					...(address!.state ? { state: address!.state } : {}),
					...(address!.postalCode ? { postalCode: address!.postalCode } : {}),
				},
				bankAccount: {
					accountNumber: d.accountNumber,
					bankName: d.bankName,
					...(d.bankCode ? { bankCode: d.bankCode } : {}),
					accountHolderName: d.accountHolderName ?? endpoint.recipientName,
					currency: endpoint.currency,
					country: endpoint.country,
				},
			}),
			"recipient",
		)
		if (typeof data.id !== "string" || data.id.length === 0)
			throw new Error("Zynta create recipient returned no id")
		this.recipients.set(endpoint.endpointId, data.id)
		return { id: data.id, created: true }
	}

	private async readTransfer(id: string): Promise<Record<string, unknown>> {
		const res = await this.call(
			"GET",
			`/api/v1/off-ramp/${encodeURIComponent(id)}`,
		)
		if (res.status === 404)
			throw new ProviderError(
				"unknown_reference",
				`Zynta has no transfer ${id}`,
			)
		return this.ok(res, "transfer status")
	}

	private legQuote(
		fee: LegQuote["fee"],
		fxRate: string | null,
		amountOut: LegQuote["amountOut"],
	): LegQuote {
		return {
			providerId: this.id,
			fee,
			fxRate,
			amountOut,
			estimatedTimeSeconds: this.row.estimatedTimeSeconds,
			simulated: this.row.simulated,
		}
	}

	private usdcMinor(req: LegQuoteRequest): bigint {
		if (req.amountIn.currency !== "USDC") {
			throw new ProviderError(
				"unsupported",
				`Zynta does not convert from ${req.amountIn.currency}`,
			)
		}
		const minor = toMinor(req.amountIn)
		if (minor <= 0n)
			throw new ProviderError("below_min", "Amount too small for Zynta")
		return minor
	}

	private serves(currency: string): boolean {
		return currency in CORRIDORS && this.row.currencies.includes(currency)
	}

	private assertPayout(req: LegQuoteRequest) {
		if (req.amountIn.currency !== req.outCurrency) {
			throw new ProviderError(
				"currency_mismatch",
				"Zynta payout must be in the local currency; the convert leg runs first",
			)
		}
		if (!this.serves(req.outCurrency)) {
			throw new ProviderError(
				"unsupported",
				`Zynta does not pay out ${req.outCurrency}`,
			)
		}
	}

	private assertEnvironment() {
		if (this.mode() === "live" && !this.opts.liveApproved) {
			throw new ProviderError(
				"unsupported",
				"Zynta production is not approved for real money",
			)
		}
	}

	private assertServes(kind: string) {
		if (!this.row.legKinds.includes(kind as Provider["legKinds"][number])) {
			throw new ProviderError("unsupported", `Zynta does not serve ${kind}`)
		}
	}

	private call(
		method: "GET" | "POST",
		path: string,
		body?: unknown,
		headers: Record<string, string> = {},
	) {
		return jsonRequest(this.fetchImpl, {
			method,
			url: `${this.baseUrl}${path}`,
			headers: { "x-api-key": this.opts.apiKey, ...headers },
			body,
		})
	}

	/**
	 * Success is `{ data }` (or the object itself); errors are `{ code, message }`. A 4xx other
	 * than 409/429 is a refusal, so nothing was created: a ProviderError fails the leg cleanly.
	 * Otherwise the outcome is unknown and stays a plain error.
	 */
	private ok(res: HttpResult, what: string): Record<string, unknown> {
		const json = objectOf(res.json)
		if (res.status >= 200 && res.status < 300 && json)
			return objectOf(json.data) ?? json
		const code = typeof json?.code === "string" ? json.code : ""
		const detail =
			typeof json?.message === "string" ? json.message : "no detail"
		const message = `Zynta ${what} failed (HTTP ${res.status}${code ? ` ${code}` : ""}: ${detail.slice(0, 200)})`
		if (
			res.status >= 400 &&
			res.status < 500 &&
			res.status !== 409 &&
			res.status !== 429
		)
			throw new ProviderError("unsupported", message)
		throw new Error(message)
	}
}
