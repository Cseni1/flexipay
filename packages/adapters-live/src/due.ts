import {
	CURRENCY_DECIMALS,
	ProviderError,
	money,
	toMinor,
	type EndpointRef,
	type EndpointType,
	type LegExecution,
	type LegQuote,
	type LegQuoteRequest,
	type PayoutFieldRequirements,
	type Provider,
	type ProviderAdapter,
	type ProviderCapabilities,
	type ProviderErrorCode,
	type ProviderLegState,
	type RecipientAddress,
} from "@flexipay/domain"
import { jsonRequest, type FetchLike, type HttpResult } from "./http.ts"

// Due off-ramp adapter (CCR-50). Due (due.network) converts a stablecoin (or a GBP bank pay-in) to
// local currency and pays the bank in one transfer, so like BlindPay it serves the
// convert + payout pair:
// - convert: priced from Due's transfer quote (POST /v1/transfers/quote) for the exact input;
//   executing it records the step, because the conversion happens inside the payout transfer.
// - payout: creates/reuses a Due recipient for the endpoint, takes a receive-amount quote for the
//   exact local amount and creates the transfer (POST /v1/transfers).
// Source: USDC goes in on Due's Solana rail ("solana-local" in the sandbox, "solana" in
// production), or on Base ("base-sepolia" / "base") when DueOptions.sourceNetwork says so;
// GBP and tGBP map to a GBP Faster Payments pay-in ("fp").
// Payout rail: by currency and by what the recipient has (bank account or mobile wallet), see
// PAYOUT_RAILS. Currencies in LEGAL_HOLD are refused whatever the config says. Funding the transfer (sending the USDC to Due's funding address, or paying
// the GBP deposit details) is outside this adapter: `fundingInstructions()` returns where to pay.
// An unfunded transfer stays `awaiting_funds` (leg processing) and Due expires it after 2 hours.
// The production base URL is refused unless FP_DUE_LIVE_APPROVED=1 (written approval only).

export const DUE_SANDBOX_BASE_URL = "https://api.sandbox.due.network"
export const DUE_PRODUCTION_BASE_URL = "https://api.due.network"
const HEALTH_TTL_MS = 60_000
const CHANNELS_TTL_MS = 10 * 60_000
const RECIPIENT_REF = "due_recipient_id"
const CONVERT_REF = "due-convert:"
/** Short reference shown to the recipient's bank where the rail allows a memo. */
const MEMO = "FlexiPay"

/** Due transfer statuses (transfer-flow guide) -> FlexiPay leg status. */
const TRANSFER_STATUS: Record<string, ProviderLegState["status"]> = {
	awaiting_funds: "processing",
	funds_received: "processing",
	approved: "processing",
	manual_review: "processing",
	action_required: "processing",
	payment_submitted: "processing",
	payment_processed: "succeeded",
	expired: "failed",
	failed: "failed",
	canceled: "failed",
	refund_submitted: "failed",
	refund_processed: "failed",
}

/** Which kind of destination a Due withdrawal rail pays. */
type DueDestination = "bank_account" | "ewallet"

/**
 * Due withdrawal rail per payout currency, checked against GET /v1/channels and a live sandbox
 * quote on 30 Dec 2026. Only rails whose recipient schema FlexiPay can fill are listed
 * (docs/COVERAGE.md lists the rails left off and why). BRL is mapped but not configured: Due
 * answers err_endorsement_required until the account has the Brazil endorsement.
 */
const PAYOUT_RAILS: Readonly<
	Record<string, Partial<Record<DueDestination, string>>>
> = {
	AED: { bank_account: "mena_local" },
	AUD: { bank_account: "aud_local" },
	BOB: { bank_account: "bob_local" },
	BRL: { bank_account: "brl_pix" },
	CAD: { bank_account: "cad_eft" },
	CLP: { bank_account: "clp_local" },
	COP: { bank_account: "cop_local" },
	DKK: { bank_account: "dkk_local" },
	DOP: { bank_account: "dop_local", ewallet: "dop_ewallet" },
	EUR: { bank_account: "sepa" },
	GBP: { bank_account: "fp" },
	HKD: { bank_account: "hkd_fps" },
	IDR: { bank_account: "idr_local", ewallet: "idr_ewallet" },
	INR: { bank_account: "inr_upi" },
	MXN: { bank_account: "spei" },
	MYR: { bank_account: "myr_local" },
	NGN: { bank_account: "ngn_local" },
	NOK: { bank_account: "nok_local" },
	PHP: { bank_account: "php_local", ewallet: "php_ewallet" },
	SAR: { bank_account: "sar_local" },
	SLE: { ewallet: "sle_local" },
	THB: { bank_account: "thb_local" },
	TZS: { ewallet: "tzs_local" },
	UGX: { ewallet: "ugx_local" },
	USD: { bank_account: "ach" },
	VND: { bank_account: "vnd_local" },
	XOF: { ewallet: "xof_local" },
	ZMW: { ewallet: "zmw_local" },
}

/**
 * Founder policy (30 Dec 2026): no corridors to Bangladesh, Pakistan, Nepal, Egypt or Morocco
 * yet, because of legal restrictions on stablecoin payments. Due quotes some of them; FlexiPay
 * keeps them off here and leaves them out of config/corridors.json until that changes.
 */
const LEGAL_HOLD: ReadonlySet<string> = new Set([
	"BDT",
	"PKR",
	"NPR",
	"EGP",
	"MAD",
])

/** Due recipient schema field -> CCR-17/CCR-34 endpoint detail key. */
const DETAIL_KEYS: Record<string, string> = {
	accountNumber: "accountNumber",
	pixKey: "pixKey",
	clabe: "clabe",
	IBAN: "iban",
	swiftCode: "swiftCode",
	bankName: "bankName",
	sortCode: "bankCode",
	routingNumber: "bankCode",
	bsbCode: "bankCode",
	financialInstitutionId: "bankCode",
	branchNumber: "branchCode",
	routingCode: "branchCode",
	nin: "documentId",
	idNumber: "documentId",
	taxId: "documentId",
	idType: "documentType",
	bankAccountType: "accountType",
	phoneNumber: "phoneNumber",
	email: "email",
}

/** Due fields FlexiPay fills from the recipient itself (name and kind), never asked for. */
const NAME_FIELDS = new Set(["name", "beneficiaryName", "accountName"])

/** Due address sub-field -> CCR-43 local field and recipient address property. */
const ADDRESS_FIELDS: Record<
	string,
	{ local: string; property: keyof RecipientAddress }
> = {
	street_line_1: { local: "address.line1", property: "line1" },
	street_line_2: { local: "address.line2", property: "line2" },
	city: { local: "address.city", property: "city" },
	postal_code: { local: "address.postal_code", property: "postalCode" },
	state: { local: "address.state", property: "state" },
	country: { local: "address.country", property: "country" },
}

/** ISO 3166-1 alpha-2 -> alpha-3 for the countries Due pays; Due addresses take alpha-3. */
const ALPHA3: Record<string, string> = Object.fromEntries(
	(
		"AE:ARE AT:AUT AU:AUS BE:BEL BF:BFA BG:BGR BJ:BEN BO:BOL BR:BRA CA:CAN CI:CIV CL:CHL " +
		"CO:COL CY:CYP DE:DEU DK:DNK DO:DOM EE:EST ES:ESP FI:FIN FR:FRA GB:GBR GR:GRC HK:HKG " +
		"HR:HRV ID:IDN IE:IRL IN:IND IT:ITA LT:LTU LU:LUX LV:LVA MT:MLT MX:MEX MY:MYS NG:NGA " +
		"NL:NLD NO:NOR PH:PHL PT:PRT SA:SAU SI:SVN SK:SVK SL:SLE SN:SEN TH:THA TZ:TZA UG:UGA " +
		"US:USA VN:VNM ZM:ZMB"
	)
		.split(" ")
		.map((pair) => pair.split(":") as [string, string]),
)

/**
 * A recipient address value in the format Due checks (30 Dec 2026 sandbox): alpha-3 country and
 * ISO 3166-2 state ("US-CA"). "CA" is completed from the country; a spelled-out state name
 * cannot be converted and returns undefined.
 */
function addressValue(
	key: string,
	value: string,
	country: string,
): string | undefined {
	if (key === "country")
		return value.length === 3
			? value.toUpperCase()
			: ALPHA3[value.toUpperCase()]
	if (key !== "state") return value
	const code = value.trim().toUpperCase()
	if (/^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(code)) return code
	return /^[A-Z0-9]{1,3}$/.test(code) ? `${country}-${code}` : undefined
}

/** Colombian account types: FlexiPay's checking/savings words -> Due codes. */
const CO_ACCOUNT_TYPES: Record<string, string> = {
	checking: "cc",
	savings: "ch",
}

/** The spelling Due's enum uses ("checking" -> "CHECKING", "NATIONAL_ID" -> "national_id"). */
function enumValue(value: string, oneOf: string[] | undefined): string {
	const wanted = value.toLowerCase()
	return oneOf?.find((v) => v.toLowerCase() === wanted) ?? value
}

const NAME_SUFFIXES = new Set(["bank", "wallet", "limited", "ltd", "plc", "berhad"])

/**
 * Names an institution answers to: "PayMaya/ Maya Wallet" -> paymaya, maya. The value can come
 * from a caller, so it is cut to 200 characters and split without backtracking patterns.
 */
function institutionAliases(name: string): string[] {
	const outside: string[] = []
	const inside: string[] = []
	const pieces = name.slice(0, 200).split(")")
	pieces.forEach((piece, i) => {
		const open = i < pieces.length - 1 ? piece.indexOf("(") : -1
		outside.push(open < 0 ? piece : piece.slice(0, open))
		if (open >= 0) inside.push(piece.slice(open + 1))
	})
	return [...outside.join(" ").split("/"), ...inside]
		.map((part) => {
			const words = part
				.toLowerCase()
				.split(/[^\p{L}\p{N}]+/u)
				.filter((w) => w.length > 0)
			while (words.length > 1 && NAME_SUFFIXES.has(words[words.length - 1]!))
				words.pop()
			return words.join("")
		})
		.filter((alias) => alias.length > 0)
}

/** Every key of `want` is on `got` with the same value (address objects included). */
function sameDetails(got: unknown, want: unknown): boolean {
	const w = objectOf(want)
	if (!w) return got === want
	const g = objectOf(got)
	return !!g && Object.entries(w).every(([k, v]) => sameDetails(g[k], v))
}

interface DueSource {
	rail: string
	currency: string
}

interface DueChannel {
	rail: string
	currency: string
	schemas: string[]
	memo: { min: number; max: number } | null
	purposeCodes: Record<string, string[]>
}

interface SchemaField {
	key: string
	required: boolean
	requiredIf?: string
	excludedUnless?: string
	oneOf?: string[]
	fields?: SchemaField[]
}

export interface DueOptions {
	apiKey: string
	/** Sent as Due-Account-Id; without it Due answers 401. */
	accountId: string
	liveApproved: boolean
	/** Due wallet id or address registered as the USDC sender; Due matches funding to it. */
	senderWallet?: string
	/** Chain the USDC is sent from; "solana" unless set. */
	sourceNetwork?: "solana" | "base"
	/** Due source rail for Solana USDC; "solana-local" (sandbox) or "solana" (production). */
	solanaRail?: string
	/** Due source rail for Base USDC; "base-sepolia" (sandbox) or "base" (production). */
	baseRail?: string
	/** Sender address registered for Base USDC (Due matches the deposit to it). */
	baseSenderWallet?: string
	/** Purpose code used when a channel requires one and offers it; defaults to OTHER. */
	purposeCode?: string
	baseUrl?: string
	fetch?: FetchLike
	now?: () => number
}

function objectOf(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null
}

function decimalsOf(currency: string): number {
	const d = CURRENCY_DECIMALS[currency]
	if (d === undefined)
		throw new ProviderError("unsupported", `Due: unknown currency ${currency}`)
	return d
}

/** "546.29" -> minor units at `decimals`, rounding down; null when it is not a decimal. */
export function decimalToMinor(
	value: unknown,
	decimals: number,
): bigint | null {
	const text =
		typeof value === "number" && Number.isFinite(value)
			? value.toFixed(Math.max(decimals, 0) + 2)
			: typeof value === "string"
				? value.trim()
				: ""
	const m = /^(\d+)(?:\.(\d*))?$/.exec(text)
	if (!m) return null
	const frac = (m[2] ?? "").slice(0, decimals).padEnd(decimals, "0")
	return BigInt(m[1]!) * 10n ** BigInt(decimals) + (frac ? BigInt(frac) : 0n)
}

/** Minor units -> decimal string with at most `maxDecimals` places, rounding down. */
export function minorToDecimal(
	minor: bigint,
	decimals: number,
	maxDecimals = decimals,
): string {
	const keep = Math.min(decimals, maxDecimals)
	const scaled = minor / 10n ** BigInt(decimals - keep)
	if (keep === 0) return scaled.toString()
	const unit = 10n ** BigInt(keep)
	const frac = (scaled % unit).toString().padStart(keep, "0").replace(/0+$/, "")
	return frac ? `${scaled / unit}.${frac}` : `${scaled / unit}`
}

/** Due's fxRate is "source per 1 destination"; FlexiPay wants "out per 1 in", 4 places. */
function rateText(dueRate: number): string {
	const scaled = BigInt(Math.round((1 / dueRate) * 10_000))
	return `${scaled / 10_000n}.${(scaled % 10_000n).toString().padStart(4, "0")}`
}

/** "accountType=individual" holds for this recipient kind. */
function conditionHolds(
	cond: string | undefined,
	accountType: string,
): boolean {
	if (!cond) return true
	const [field, expected] = cond.split("=")
	return field === "accountType" ? expected === accountType : false
}

function splitName(full: string): { first: string; last: string } {
	const parts = full.trim().split(/\s+/)
	if (parts.length < 2) return { first: parts[0] ?? "", last: parts[0] ?? "" }
	return { first: parts.slice(0, -1).join(" "), last: parts[parts.length - 1]! }
}

function parseFields(value: unknown): SchemaField[] {
	if (!Array.isArray(value)) return []
	const fields: SchemaField[] = []
	for (const item of value) {
		const f = objectOf(item)
		if (!f || typeof f.key !== "string") continue
		fields.push({
			key: f.key,
			required: f.required === true,
			...(typeof f.requiredIf === "string" ? { requiredIf: f.requiredIf } : {}),
			...(typeof f.excludedUnless === "string"
				? { excludedUnless: f.excludedUnless }
				: {}),
			...(Array.isArray(f.oneOf)
				? {
						oneOf: f.oneOf.filter((v): v is string => typeof v === "string"),
					}
				: {}),
			...(Array.isArray(f.fields) ? { fields: parseFields(f.fields) } : {}),
		})
	}
	return fields
}

export class DueAdapter implements ProviderAdapter {
	readonly id: string
	private readonly row: Provider
	private readonly opts: DueOptions
	private readonly fetchImpl: FetchLike
	private readonly now: () => number
	private readonly baseUrl: string
	private readonly usdcRail: string
	private readonly usdcSender: string | undefined
	private readonly institutionsCache = new Map<
		string,
		{ id: string; name: string }[]
	>()
	private readonly issued = new Map<string, string>()
	/** endpointId -> Due recipient id, so a second leg does not create another. */
	private readonly recipients = new Map<string, string>()
	/** paymentId -> Due source, set when the convert step runs. */
	private readonly sourceByPayment = new Map<string, DueSource>()
	private channelsCache: { at: number; list: DueChannel[] } | null = null
	private schemasCache: Map<string, SchemaField[]> | null = null
	private healthCache: { at: number; value: "up" | "down" } | null = null

	constructor(row: Provider, opts: DueOptions) {
		this.id = row.id
		this.row = row
		this.opts = opts
		this.fetchImpl = opts.fetch ?? (globalThis.fetch as FetchLike)
		this.now = opts.now ?? (() => Date.now())
		this.baseUrl = (opts.baseUrl ?? DUE_SANDBOX_BASE_URL).replace(/\/$/, "")
		const production = this.baseUrl === DUE_PRODUCTION_BASE_URL
		const onBase = opts.sourceNetwork === "base"
		this.usdcRail = onBase
			? (opts.baseRail ?? (production ? "base" : "base-sepolia"))
			: (opts.solanaRail ?? (production ? "solana" : "solana-local"))
		this.usdcSender = onBase ? opts.baseSenderWallet : opts.senderWallet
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
		return this.baseUrl === DUE_PRODUCTION_BASE_URL ? "live" : "sandbox"
	}

	async quote(req: LegQuoteRequest): Promise<LegQuote> {
		this.assertEnvironment()
		this.assertServes(req.kind)
		if (req.kind === "convert") return this.quoteConvert(req)
		// payout: the conversion and Due's fee are on the convert leg; nothing more is charged.
		if (req.amountIn.currency !== req.outCurrency) {
			throw new ProviderError(
				"currency_mismatch",
				"Due payout must be in the local currency; the convert leg runs first",
			)
		}
		this.assertPayoutCurrency(req.outCurrency)
		return {
			providerId: this.id,
			fee: money(0n, req.outCurrency),
			fxRate: null,
			amountOut: req.amountIn,
			estimatedTimeSeconds: this.row.estimatedTimeSeconds,
			simulated: this.row.simulated,
		}
	}

	private async quoteConvert(req: LegQuoteRequest): Promise<LegQuote> {
		const source = this.sourceFor(req.amountIn.currency)
		this.assertPayoutCurrency(req.outCurrency)
		const channel = await this.channelFor(req.outCurrency, req.endpoint?.type)
		const inDecimals = decimalsOf(req.amountIn.currency)
		const inMinor = toMinor(req.amountIn)
		// Due takes USDC with 6 decimals (the Solana mint) and fiat with 2.
		const amount = minorToDecimal(
			inMinor,
			inDecimals,
			source.currency === "USDC" ? 6 : 2,
		)
		if (amount === "0")
			throw new ProviderError("below_min", "Amount too small for Due")
		const data = this.ok(
			await this.call("POST", "/v1/transfers/quote", {
				source: { ...source, amount },
				destination: {
					rail: channel.rail,
					currency: req.outCurrency,
					amount: "0",
				},
			}),
			"quote",
		)
		const { outMinor, feeMinor, rate } = this.readQuote(
			data,
			req.amountIn.currency,
			req.outCurrency,
		)
		return {
			providerId: this.id,
			fee: money(
				feeMinor < inMinor ? feeMinor : inMinor,
				req.amountIn.currency,
			),
			fxRate: rate,
			amountOut: money(outMinor, req.outCurrency),
			estimatedTimeSeconds: this.row.estimatedTimeSeconds,
			simulated: this.row.simulated,
		}
	}

	/** Reads amount, total fee (source side, in the input currency) and rate from a Due quote. */
	private readQuote(
		data: Record<string, unknown>,
		inCurrency: string,
		outCurrency: string,
	): {
		outMinor: bigint
		feeMinor: bigint
		rate: string
		token: string | null
	} {
		const src = objectOf(data.source)
		const dst = objectOf(data.destination)
		const fxRate = data.fxRate
		const outMinor = decimalToMinor(dst?.amount, decimalsOf(outCurrency))
		const feeMinor = decimalToMinor(
			src?.totalFee ?? src?.fee ?? "0",
			decimalsOf(inCurrency),
		)
		if (
			outMinor === null ||
			feeMinor === null ||
			typeof fxRate !== "number" ||
			!(fxRate > 0)
		)
			throw new Error("Due quote returned no amount, fee or rate")
		if (outMinor <= 0n)
			throw new ProviderError(
				"fee_exceeds_amount",
				"Due fee exceeds the amount",
			)
		return {
			outMinor,
			feeMinor,
			rate: rateText(fxRate),
			token: typeof data.token === "string" ? data.token : null,
		}
	}

	async execute(leg: LegExecution): Promise<{
		externalRef: string
		partnerRefs?: Record<string, string>
	}> {
		this.assertEnvironment()
		this.assertServes(leg.kind)
		const key = `${leg.legId}:${leg.attempt}`
		if (leg.kind === "convert") {
			const source = this.sourceFor(leg.amountIn.currency)
			this.sourceByPayment.set(leg.paymentId, source)
			return { externalRef: `${CONVERT_REF}${source.currency}:${key}` }
		}
		if (leg.amountIn.currency !== leg.outCurrency) {
			throw new ProviderError(
				"currency_mismatch",
				"Due payout must be in the local currency; the convert leg runs first",
			)
		}
		this.assertPayoutCurrency(leg.amountIn.currency)
		const known = this.issued.get(key)
		if (known) return { externalRef: known }

		const channel = await this.channelFor(
			leg.amountIn.currency,
			leg.endpoint?.type,
		)
		const recipient = await this.recipientFor(leg.endpoint, channel)
		const source =
			this.sourceByPayment.get(leg.paymentId) ?? this.sourceFor("USDC")
		// Receive-amount quote: the recipient gets exactly the quoted local amount.
		const quote = this.ok(
			await this.call("POST", "/v1/transfers/quote", {
				source: { ...source, amount: "0" },
				destination: {
					rail: channel.rail,
					currency: leg.amountIn.currency,
					amount: minorToDecimal(
						toMinor(leg.amountIn),
						decimalsOf(leg.amountIn.currency),
					),
				},
			}),
			"payout quote",
		)
		if (typeof quote.token !== "string")
			throw new Error("Due payout quote returned no token")
		const kind =
			leg.endpoint?.recipientKind === "company" ? "business" : "individual"
		const purpose = this.purposeFor(channel, kind)
		const memo = this.memoFor(channel)
		const transfer = this.ok(
			await this.call("POST", "/v1/transfers", {
				quote: quote.token,
				recipient: recipient.id,
				...(source.currency === "USDC" && this.usdcSender
					? { sender: this.usdcSender }
					: {}),
				...(memo ? { memo } : {}),
				...(purpose ? { purposeCode: purpose } : {}),
			}),
			"transfer",
		)
		if (typeof transfer.id !== "string")
			throw new Error("Due create transfer returned no id")
		this.issued.set(key, transfer.id)
		return {
			externalRef: transfer.id,
			...(recipient.created
				? { partnerRefs: { [RECIPIENT_REF]: recipient.id } }
				: {}),
		}
	}

	/**
	 * Where to pay a transfer's source funds: Due's funding address for a USDC transfer
	 * (POST /v1/transfers/{id}/funding_address), else the deposit details on the transfer.
	 * The amount must be sent exactly, in one transaction, before `expiresAt`.
	 */
	async fundingInstructions(transferId: string): Promise<{
		amount: string
		currency: string
		rail: string
		details: Record<string, unknown> | null
		expiresAt: string | null
	}> {
		this.assertEnvironment()
		const transfer = await this.readTransfer(transferId)
		const src = objectOf(transfer.source)
		const currency = typeof src?.currency === "string" ? src.currency : ""
		const rail = typeof src?.rail === "string" ? src.rail : ""
		let details = objectOf(objectOf(transfer.transferInstructions)?.details)
		if (currency === "USDC") {
			const funding = this.ok(
				await this.call(
					"POST",
					`/v1/transfers/${encodeURIComponent(transferId)}/funding_address`,
				),
				"funding address",
			)
			details = objectOf(funding.details)
		}
		return {
			amount: typeof src?.amount === "string" ? src.amount : "",
			currency,
			rail,
			details,
			expiresAt:
				typeof transfer.expiresAt === "string" ? transfer.expiresAt : null,
		}
	}

	/** CCR-32: reuse the recipient persisted on the endpoint, else create one from its details. */
	private async recipientFor(
		endpoint: EndpointRef | undefined,
		channel: DueChannel,
	): Promise<{ id: string; created: boolean }> {
		if (!endpoint) {
			throw new ProviderError(
				"unsupported",
				"Due payout needs the recipient's payout details",
			)
		}
		const known =
			endpoint.partnerRefs?.[RECIPIENT_REF] ??
			this.recipients.get(endpoint.endpointId)
		if (known) return { id: known, created: false }
		const id = await this.createRecipient(endpoint, channel)
		this.recipients.set(endpoint.endpointId, id)
		return { id, created: true }
	}

	private async createRecipient(
		endpoint: EndpointRef,
		channel: DueChannel,
	): Promise<string> {
		if (!endpoint.recipientName) {
			throw new ProviderError(
				"unsupported",
				`Due recipient for endpoint ${endpoint.endpointId} needs the recipient name`,
			)
		}
		const schema = channel.schemas[0]!
		const fields = (await this.schemaFields())?.get(schema)
		if (!fields) {
			throw new ProviderError(
				"unsupported",
				`Due has no recipient schema ${schema} for ${channel.currency}`,
			)
		}
		const accountType =
			endpoint.recipientKind === "company" ? "business" : "individual"
		const name = endpoint.details?.accountHolderName ?? endpoint.recipientName
		const split = splitName(endpoint.recipientName)
		const detail = (key: string) => endpoint.details?.[key]
		const details: Record<string, unknown> = { schema }
		const missing: string[] = []
		for (const field of fields) {
			if (!conditionHolds(field.excludedUnless, accountType)) continue
			const required =
				field.required ||
				(field.requiredIf !== undefined &&
					conditionHolds(field.requiredIf, accountType))
			if (field.fields && field.fields.length > 0) {
				const address = this.addressFor(endpoint, field.fields, missing)
				if (address) details[field.key] = address
				continue
			}
			let value: string | undefined
			if (field.key === "accountType") value = accountType
			else if (field.key === "firstName")
				value = detail("firstName") ?? split.first
			else if (field.key === "lastName")
				value = detail("lastName") ?? split.last
			else if (field.key === "companyName") value = endpoint.recipientName
			else if (field.key === "currency") value = endpoint.currency
			else if (field.key === "beneficiaryCity")
				value = endpoint.recipientAddress?.city
			else if (NAME_FIELDS.has(field.key)) value = name
			else if (DETAIL_KEYS[field.key]) {
				value = detail(DETAIL_KEYS[field.key]!)
				if (value && field.key === "bankAccountType") {
					if (schema === "bank_colombia")
						value = CO_ACCOUNT_TYPES[value.toLowerCase()] ?? value
					value = enumValue(value, field.oneOf)
				}
				if (value && field.key === "idType")
					value = enumValue(value, field.oneOf)
				if (value && field.key === "financialInstitutionId")
					value = await this.institutionId(value, endpoint.country, schema)
			}
			if (value) details[field.key] = value
			else if (required)
				missing.push(
					field.key === "beneficiaryCity"
						? "address.city"
						: DETAIL_KEYS[field.key]
							? `${DETAIL_KEYS[field.key]} (Due ${field.key})`
							: field.key,
				)
		}
		if (missing.length > 0) {
			throw new ProviderError(
				"unsupported",
				`Due recipient for endpoint ${endpoint.endpointId} is missing ${missing.join(", ")} (schema ${schema})`,
			)
		}
		const res = await this.call("POST", "/v1/recipients", {
			name: endpoint.recipientName,
			details,
			isExternal: true,
		})
		// Due deduplicates recipients by account details (sandbox answers 409; the guide says 400).
		// Reuse the existing one, e.g. when an earlier process created it before the id was saved.
		if (objectOf(res.json)?.code === "err_recipient_already_exists") {
			const existing = await this.findRecipient(details)
			if (existing) return existing
		}
		const data = this.ok(res, "recipient")
		if (typeof data.id !== "string" || data.id.length === 0)
			throw new Error("Due create recipient returned no id")
		return data.id
	}

	/** Due address object from the recipient's postal address (CCR-43). */
	private addressFor(
		endpoint: EndpointRef,
		fields: SchemaField[],
		missing: string[],
	): Record<string, string> | null {
		const address: Record<string, string> = {}
		for (const sub of fields) {
			const known = ADDRESS_FIELDS[sub.key]
			const raw = known && endpoint.recipientAddress?.[known.property]
			const value =
				raw &&
				addressValue(
					sub.key,
					raw,
					endpoint.recipientAddress?.country || endpoint.country,
				)
			if (value) address[sub.key] = value
			else if (sub.required)
				missing.push(
					raw && sub.key === "state"
						? "address.state (an ISO 3166-2 code such as US-CA)"
						: (known?.local ?? `beneficiaryAddress.${sub.key}`),
				)
		}
		return Object.keys(address).length > 0 ? address : null
	}

	/**
	 * The bank or wallet provider Due pays through. `bankCode` holds Due's own id
	 * ("fininst_…") or the institution's name ("GCash", "BDO"), which is looked up in Due's
	 * list for the country and schema. Anything but exactly one match is refused.
	 */
	private async institutionId(
		value: string,
		country: string,
		schema: string,
	): Promise<string> {
		if (value.startsWith("fininst_")) return value
		const key = `${country}:${schema}`
		let list = this.institutionsCache.get(key)
		if (!list) {
			const query = new URLSearchParams({ country, schema })
			const res = await this.call(
				"GET",
				`/v1/financial_institutions?${query.toString()}`,
			)
			if (!Array.isArray(res.json)) {
				this.ok(res, "financial institutions")
				throw new Error("Due returned no institution list")
			}
			list = res.json.flatMap((item) => {
				const i = objectOf(item)
				return i && typeof i.id === "string" && typeof i.name === "string"
					? [{ id: i.id, name: i.name }]
					: []
			})
			this.institutionsCache.set(key, list)
		}
		const [wanted] = institutionAliases(value)
		const matches = list.filter(
			(i) => wanted && institutionAliases(i.name).includes(wanted),
		)
		if (matches.length !== 1) {
			// The value is recipient data, so it is not repeated in the message.
			throw new ProviderError(
				"unsupported",
				`Due: bankCode matches ${matches.length} institutions for ${country} (${schema}); send Due's fininst_ id`,
			)
		}
		return matches[0]!.id
	}

	/** First page of GET /v1/recipients: the active one whose details match exactly. */
	private async findRecipient(
		details: Record<string, unknown>,
	): Promise<string | null> {
		const res = await this.call("GET", "/v1/recipients")
		const items = objectOf(res.json)?.items
		if (res.status !== 200 || !Array.isArray(items)) return null
		for (const item of items) {
			const r = objectOf(item)
			const got = objectOf(r?.details)
			if (!r || typeof r.id !== "string" || !got || r.isActive === false)
				continue
			if (sameDetails(got, details)) return r.id
		}
		return null
	}

	/**
	 * CCR-43: FlexiPay detail keys and local fields Due needs for a payout in this currency,
	 * from the channel's recipient schema (GET /v1/channels + GET /v1/schemas). Fields Due
	 * fills from the recipient's name and kind are not listed.
	 */
	async payoutRequirements(
		_country: string,
		currency: string,
		type?: EndpointType,
	): Promise<PayoutFieldRequirements | null> {
		this.assertEnvironment()
		if (!this.payoutCurrencies().includes(currency)) return null
		if (type === "ewallet" && !PAYOUT_RAILS[currency]?.ewallet) return null
		if (type === "bank_account" && !PAYOUT_RAILS[currency]?.bank_account)
			return null
		const channel = await this.channelFor(currency, type)
		const fields = (await this.schemaFields())?.get(channel.schemas[0]!)
		if (!fields) return null
		const detailKeys: string[] = []
		const localFields: string[] = []
		for (const field of fields) {
			// Conditional detail fields (e.g. Colombian idType for individuals) are listed too:
			// most recipients are individuals, and the payout leg checks the real kind.
			if (!field.required && !(field.requiredIf && DETAIL_KEYS[field.key]))
				continue
			if (
				field.key === "accountType" ||
				field.key === "companyName" ||
				field.key === "currency" ||
				field.key === "firstName" ||
				field.key === "lastName" ||
				NAME_FIELDS.has(field.key)
			)
				continue
			if (field.fields && field.fields.length > 0) {
				for (const sub of field.fields) {
					if (sub.required)
						localFields.push(
							ADDRESS_FIELDS[sub.key]?.local ?? `${field.key}.${sub.key}`,
						)
				}
				continue
			}
			if (field.key === "beneficiaryCity") {
				localFields.push("address.city")
				continue
			}
			detailKeys.push(DETAIL_KEYS[field.key] ?? field.key)
		}
		return {
			detailKeys: [...new Set(detailKeys)],
			localFields: [...new Set(localFields)],
		}
	}

	async status(externalRef: string): Promise<ProviderLegState> {
		if (externalRef.startsWith(CONVERT_REF))
			return { status: "succeeded", externalRef }
		this.assertEnvironment()
		const data = await this.readTransfer(externalRef)
		const raw = typeof data.status === "string" ? data.status : ""
		const status = TRANSFER_STATUS[raw] ?? "processing"
		if (status === "failed") {
			return {
				status,
				externalRef,
				error: { code: "provider_down", message: `Due transfer ${raw}` },
			}
		}
		return { status, externalRef }
	}

	private async readTransfer(id: string): Promise<Record<string, unknown>> {
		const res = await this.call(
			"GET",
			`/v1/transfers/${encodeURIComponent(id)}`,
		)
		if (res.status === 404)
			throw new ProviderError("unknown_reference", `Due has no transfer ${id}`)
		return this.ok(res, "transfer status")
	}

	async reverse(externalRef: string): Promise<{ externalRef: string }> {
		// The convert step is only a record (the money converts inside the transfer), so undoing
		// it moves nothing. A Due payout cannot be pulled back through the API.
		if (externalRef.startsWith(CONVERT_REF))
			return { externalRef: `${externalRef}:reversed` }
		throw new ProviderError("not_reversible", "A Due payout cannot be reversed")
	}

	async health(): Promise<"up" | "down"> {
		const t = this.now()
		if (this.healthCache && t - this.healthCache.at < HEALTH_TTL_MS)
			return this.healthCache.value
		let value: "up" | "down" = "down"
		if (this.baseUrl !== DUE_PRODUCTION_BASE_URL || this.opts.liveApproved) {
			try {
				const channels = await this.channels(true)
				value = this.payoutCurrencies().some((c) =>
					channels.some((ch) => ch.currency === c),
				)
					? "up"
					: "down"
			} catch {
				value = "down"
			}
		}
		this.healthCache = { at: t, value }
		return value
	}

	/** GET /v1/channels, withdrawal channels only, cached for 10 minutes. */
	private async channels(force = false): Promise<DueChannel[]> {
		const t = this.now()
		if (
			!force &&
			this.channelsCache &&
			t - this.channelsCache.at < CHANNELS_TTL_MS
		)
			return this.channelsCache.list
		const res = await this.call("GET", "/v1/channels")
		const raw = Array.isArray(res.json)
			? res.json
			: objectOf(res.json)?.channels
		if (res.status < 200 || res.status >= 300 || !Array.isArray(raw))
			this.ok(res, "channels")
		const list: DueChannel[] = []
		for (const item of raw as unknown[]) {
			const c = objectOf(item)
			if (!c || c.type !== "withdrawal" || typeof c.rail !== "string") continue
			const currency = c.currencyCode ?? c.currency_code
			const settings = objectOf(c.railSettings)
			const schemas = Array.isArray(settings?.schemas)
				? settings.schemas.filter((s): s is string => typeof s === "string")
				: []
			if (typeof currency !== "string" || schemas.length === 0) continue
			const memo = objectOf(settings?.memoConfig)
			const purposeCodes: Record<string, string[]> = {}
			for (const [k, v] of Object.entries(objectOf(c.purposeCodes) ?? {})) {
				if (Array.isArray(v))
					purposeCodes[k] = v.filter((s): s is string => typeof s === "string")
			}
			list.push({
				rail: c.rail,
				currency,
				schemas,
				memo: memo
					? {
							min:
								typeof memo.minCharacters === "number" ? memo.minCharacters : 0,
							max:
								typeof memo.maxCharacters === "number" ? memo.maxCharacters : 0,
						}
					: null,
				purposeCodes,
			})
		}
		this.channelsCache = { at: t, list }
		return list
	}

	/**
	 * The withdrawal channel for this currency and destination. Without a destination type
	 * (a quote that has none) the bank rail is used, else the wallet rail.
	 */
	private async channelFor(
		currency: string,
		type?: EndpointType,
	): Promise<DueChannel> {
		this.assertPayoutCurrency(currency)
		const rails = PAYOUT_RAILS[currency]
		const rail =
			type === "ewallet"
				? rails?.ewallet
				: type === "bank_account"
					? rails?.bank_account
					: (rails?.bank_account ?? rails?.ewallet)
		const channel = (await this.channels()).find(
			(c) => c.currency === currency && c.rail === rail,
		)
		if (!channel) {
			throw new ProviderError(
				"unsupported",
				`Due has no ${type === "ewallet" ? "mobile wallet" : "bank"} withdrawal channel for ${currency}`,
			)
		}
		return channel
	}

	/** GET /v1/schemas, cached for the life of the adapter. */
	private async schemaFields(): Promise<Map<string, SchemaField[]>> {
		if (this.schemasCache) return this.schemasCache
		const res = await this.call("GET", "/v1/schemas")
		const raw = Array.isArray(res.json) ? res.json : objectOf(res.json)?.schemas
		if (res.status < 200 || res.status >= 300 || !Array.isArray(raw))
			this.ok(res, "schemas")
		const map = new Map<string, SchemaField[]>()
		for (const item of raw as unknown[]) {
			const s = objectOf(item)
			if (s && typeof s.id === "string") map.set(s.id, parseFields(s.fields))
		}
		this.schemasCache = map
		return map
	}

	private purposeFor(channel: DueChannel, kind: string): string | null {
		const codes = [
			...(channel.purposeCodes.any ?? []),
			...(channel.purposeCodes[kind] ?? []),
		]
		if (codes.length === 0) return null
		const wanted = this.opts.purposeCode ?? "OTHER"
		if (codes.includes(wanted)) return wanted
		return codes.includes("OTHER") ? "OTHER" : codes[0]!
	}

	private memoFor(channel: DueChannel): string | null {
		if (!channel.memo || channel.memo.max <= 0) return null
		if (MEMO.length < channel.memo.min) return null
		return MEMO.slice(0, channel.memo.max)
	}

	/** Convert input -> Due source rail and currency. */
	private sourceFor(currency: string): DueSource {
		if (!this.row.currencies.includes(currency)) {
			throw new ProviderError(
				"unsupported",
				`Due does not convert from ${currency}`,
			)
		}
		if (currency === "USDC") return { rail: this.usdcRail, currency: "USDC" }
		if (currency === "GBP" || currency === "TGBP")
			return { rail: "fp", currency: "GBP" }
		throw new ProviderError(
			"unsupported",
			`Due does not convert from ${currency}`,
		)
	}

	/** Row currencies Due pays out: everything with a rail that is not on legal hold. */
	private payoutCurrencies(): string[] {
		return this.row.currencies.filter(
			(c) => c in PAYOUT_RAILS && !LEGAL_HOLD.has(c),
		)
	}

	private assertPayoutCurrency(currency: string) {
		if (!this.payoutCurrencies().includes(currency)) {
			throw new ProviderError("unsupported", `Due does not pay out ${currency}`)
		}
	}

	private assertEnvironment() {
		if (this.baseUrl === DUE_PRODUCTION_BASE_URL && !this.opts.liveApproved) {
			throw new ProviderError(
				"unsupported",
				"Due production is not approved for real money",
			)
		}
	}

	private assertServes(kind: string) {
		if (!this.row.legKinds.includes(kind as Provider["legKinds"][number])) {
			throw new ProviderError("unsupported", `Due does not serve ${kind}`)
		}
	}

	private call(method: "GET" | "POST", path: string, body?: unknown) {
		return jsonRequest(this.fetchImpl, {
			method,
			url: `${this.baseUrl}${path}`,
			headers: {
				Authorization: `Bearer ${this.opts.apiKey}`,
				"Due-Account-Id": this.opts.accountId,
			},
			body,
		})
	}

	/**
	 * Due errors are `{ message, code, httpCode, data }`. A 4xx is Due refusing the request, so
	 * nothing was created or moved: a ProviderError lets the orchestrator fail the leg cleanly
	 * (CCR-36). 5xx and network errors stay plain errors because the outcome is unknown.
	 */
	private ok(res: HttpResult, what: string): Record<string, unknown> {
		const json = objectOf(res.json)
		if (res.status >= 200 && res.status < 300 && json) return json
		const code = typeof json?.code === "string" ? json.code : ""
		const detail =
			typeof json?.message === "string" ? json.message : "no detail"
		const message = `Due ${what} failed (HTTP ${res.status}${code ? ` ${code}` : ""}: ${detail.slice(0, 200)})`
		if (res.status >= 400 && res.status < 500) {
			const mapped: ProviderErrorCode =
				code === "err_quote_limit_below_fee"
					? "fee_exceeds_amount"
					: code === "err_quote_limit_exceeded"
						? "above_max"
						: "unsupported"
			throw new ProviderError(mapped, message)
		}
		throw new Error(message)
	}
}
