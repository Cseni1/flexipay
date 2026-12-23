import {
	CURRENCY_DECIMALS,
	ProviderError,
	money,
	toMinor,
	type EndpointRef,
	type LegExecution,
	type LegQuote,
	type LegQuoteRequest,
	type Money,
	type PayoutFieldRequirements,
	type Provider,
	type ProviderAdapter,
	type ProviderCapabilities,
	type ProviderLegState,
} from "@flexipay/domain"
import { jsonRequest, type FetchLike, type HttpResult } from "./http.ts"

// Etherfuse ramp adapter (Mexico: USDC on Solana <-> MXN over SPEI). API: docs.etherfuse.com (v2).
// Etherfuse converts and pays the bank in one order, so like BlindPay and Due it serves the
// convert + payout pair:
// - convert: priced from an Etherfuse quote for the exact USDC input; executing it records the step.
// - payout: registers the recipient's CLABE, sizes a quote to the exact MXN amount (Etherfuse
//   quotes the source amount only) and creates the order. The order stays `created` (leg
//   processing) until the USDC reaches its deposit address; `fundingInstructions()` says where.
// - on-ramp (MXN -> USDC) is not a FlexiPay leg yet: `quoteOnramp()` and `createOnrampOrder()`.
// A bank account belongs to the Etherfuse organization that registers it. Sandbox registers
// recipients under FlexiPay's own organization; production needs the recipient's KYC-approved
// customer organization id in partnerRefs.etherfuse_organization_id.
// Any host other than the sandbox is refused unless FP_ETHERFUSE_LIVE_APPROVED=1.

export const ETHERFUSE_SANDBOX_BASE_URL = "https://api.sand.etherfuse.com"
export const ETHERFUSE_PRODUCTION_BASE_URL = "https://api.etherfuse.com"
const SOURCE_ASSET = "USDC"
const LOCAL = "MXN"
/** USDC on Solana has 6 decimals; Etherfuse amounts are decimal strings. */
const SOLANA_DECIMALS = 6
/** Source amount of the sizing quote; small enough for the sandbox cap of 25 USD. */
const SIZING_SOURCE = "10"
const HEALTH_TTL_MS = 60_000
const CONVERT_REF = "etherfuse-convert:"
const BANK_REF = "etherfuse_bank_account_id"
const ORG_REF = "etherfuse_organization_id"

const ORDER_STATUS: Record<string, ProviderLegState["status"]> = {
	created: "processing",
	funded: "processing",
	sourcingLiquidity: "processing",
	claimable: "processing",
	completed: "succeeded",
	failed: "failed",
	canceled: "failed",
	refunded: "failed",
}

export interface EtherfuseOptions {
	apiKey: string
	baseUrl?: string
	/** Solana address that funds off-ramp orders. Falls back to a ready wallet on the account. */
	senderWallet?: string
	/** Bank account id used to price convert legs. Falls back to a ready MXN account. */
	quoteBankAccountId?: string
	liveApproved: boolean
	fetch?: FetchLike
	now?: () => number
}

export interface EtherfuseQuote {
	quoteId: string
	sourceAmount: string
	destinationAmount: string
	/** Total fee in the source asset. */
	feeAmount: string
	feeBps: number
	fees: Array<{ type: string; amount: string; asset: string }>
	rateAfterFees: string
	expiresAt: string
}

export interface EtherfuseFunding {
	amount: string
	currency: string
	rail: string
	details: Record<string, unknown> | null
	expiresAt: string | null
}

type Json = Record<string, unknown>

function objectOf(v: unknown): Json | null {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null
}

function text(v: unknown): string {
	return typeof v === "string" ? v : ""
}

/** Decimal string to integer units, extra digits dropped. */
function parseUnits(value: string, decimals: number): bigint {
	const m = /^(\d+)(?:\.(\d+))?$/.exec(value)
	if (!m)
		throw new Error(`Etherfuse returned a bad amount: ${value.slice(0, 40)}`)
	const frac = (m[2] ?? "").slice(0, decimals).padEnd(decimals, "0")
	return BigInt(m[1]! + frac)
}

function formatUnits(units: bigint, decimals: number): string {
	const s = units.toString().padStart(decimals + 1, "0")
	const frac = s.slice(s.length - decimals).replace(/0+$/, "")
	const whole = s.slice(0, s.length - decimals)
	return frac ? `${whole}.${frac}` : whole
}

function decimalsOf(currency: string): number {
	const d = CURRENCY_DECIMALS[currency]
	if (d === undefined)
		throw new ProviderError(
			"unsupported",
			`Etherfuse: unknown currency ${currency}`,
		)
	return d
}

export class EtherfuseAdapter implements ProviderAdapter {
	readonly id: string
	private readonly row: Provider
	private readonly opts: EtherfuseOptions
	private readonly fetchImpl: FetchLike
	private readonly now: () => number
	private readonly issued = new Map<string, string>()
	private organization: string | null = null
	private usdcAsset: string | null = null
	private healthCache: { at: number; value: "up" | "down" } | null = null

	constructor(row: Provider, opts: EtherfuseOptions) {
		this.id = row.id
		this.row = row
		this.opts = opts
		this.fetchImpl = opts.fetch ?? (globalThis.fetch as FetchLike)
		this.now = opts.now ?? (() => Date.now())
	}

	private get baseUrl(): string {
		return (this.opts.baseUrl ?? ETHERFUSE_SANDBOX_BASE_URL).replace(/\/+$/, "")
	}

	private get sandbox(): boolean {
		return this.baseUrl === ETHERFUSE_SANDBOX_BASE_URL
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

	async payoutRequirements(
		country: string,
		currency: string,
	): Promise<PayoutFieldRequirements | null> {
		if (country !== "MX" || currency !== LOCAL) return null
		// The holder name comes from the recipient name; the CLABE and tax id (RFC) must be given.
		return { detailKeys: ["clabe", "taxId"], localFields: [] }
	}

	async quote(req: LegQuoteRequest): Promise<LegQuote> {
		this.assertServes(req.kind)
		if (req.outCurrency !== LOCAL) {
			throw new ProviderError(
				"unsupported",
				`Etherfuse does not pay out ${req.outCurrency}`,
			)
		}
		if (req.kind === "payout") {
			if (req.amountIn.currency !== req.outCurrency) {
				throw new ProviderError(
					"currency_mismatch",
					"Etherfuse payout must be in MXN",
				)
			}
			return this.legQuote(
				money(0n, LOCAL),
				null,
				req.amountIn,
				this.row.estimatedTimeSeconds,
			)
		}
		if (req.amountIn.currency !== SOURCE_ASSET) {
			throw new ProviderError(
				"unsupported",
				`Etherfuse converts ${SOURCE_ASSET} only`,
			)
		}
		const org = await this.organizationId()
		const q = await this.createQuote(org, {
			source: await this.senderWalletId(org),
			destination: await this.quoteBankId(org),
			sourceAmount: this.usdcString(toMinor(req.amountIn)),
			sourceAsset: await this.usdc(),
			destinationAsset: LOCAL,
		})
		return this.legQuote(
			money(parseUnits(q.feeAmount, decimalsOf(SOURCE_ASSET)), SOURCE_ASSET),
			q.rateAfterFees,
			money(parseUnits(q.destinationAmount, decimalsOf(LOCAL)), LOCAL),
			0,
		)
	}

	/** On-ramp price for `amountIn` MXN paid over SPEI into `walletAddress` as USDC. */
	async quoteOnramp(input: {
		amountIn: Money
		walletAddress?: string
		bankAccountId?: string
	}): Promise<EtherfuseQuote> {
		this.assertEnvironment()
		if (input.amountIn.currency !== LOCAL) {
			throw new ProviderError(
				"currency_mismatch",
				"Etherfuse on-ramp takes MXN",
			)
		}
		const org = await this.organizationId()
		return this.createQuote(org, {
			source: input.bankAccountId ?? (await this.quoteBankId(org)),
			destination: input.walletAddress
				? await this.registerWallet(org, input.walletAddress)
				: await this.senderWalletId(org),
			sourceAmount: formatUnits(toMinor(input.amountIn), decimalsOf(LOCAL)),
			sourceAsset: LOCAL,
			destinationAsset: await this.usdc(),
		})
	}

	/** Turns a fresh on-ramp quote into an order and returns the SPEI details to pay. */
	async createOnrampOrder(
		quoteId: string,
	): Promise<EtherfuseFunding & { orderId: string }> {
		this.assertEnvironment()
		const org = await this.organizationId()
		const order = await this.createOrder(org, quoteId)
		return { orderId: text(order.id), ...this.funding(order) }
	}

	async execute(leg: LegExecution): Promise<{
		externalRef: string
		partnerRefs?: Record<string, string>
	}> {
		this.assertServes(leg.kind)
		this.assertEnvironment()
		const key = `${leg.legId}:${leg.attempt}`
		const known = this.issued.get(key)
		if (known) return { externalRef: known }
		if (leg.kind === "convert") {
			const ref = `${CONVERT_REF}${key}`
			this.issued.set(key, ref)
			return { externalRef: ref }
		}
		if (leg.amountIn.currency !== LOCAL) {
			throw new ProviderError(
				"currency_mismatch",
				"Etherfuse payout must be in MXN",
			)
		}
		const endpoint = leg.endpoint
		if (!endpoint || endpoint.country !== "MX") {
			throw new ProviderError(
				"unsupported",
				"Etherfuse pays out to Mexican (CLABE) accounts only",
			)
		}

		const own = await this.organizationId()
		const customer = endpoint.partnerRefs?.[ORG_REF]
		if (!customer && !this.sandbox) {
			throw new ProviderError(
				"unsupported",
				`Etherfuse payout needs the recipient's KYC-approved organization id in partnerRefs.${ORG_REF}`,
			)
		}
		const org = customer ?? own
		const bankId =
			endpoint.partnerRefs?.[BANK_REF] ??
			(await this.registerBank(org, endpoint))
		const wallet = await this.senderWalletId(own)
		const quoteId = await this.sizedQuote(
			org,
			wallet,
			bankId,
			toMinor(leg.amountIn),
		)
		const order = await this.createOrder(org, quoteId)
		const orderId = text(order.id)
		if (!orderId) throw new Error("Etherfuse order returned no id")
		const ref = org === own ? orderId : `${org}/${orderId}`
		this.issued.set(key, ref)
		return {
			externalRef: ref,
			partnerRefs: {
				[BANK_REF]: bankId,
				...(customer ? { [ORG_REF]: customer } : {}),
			},
		}
	}

	/**
	 * What to pay for an order: the USDC deposit address and unsigned Solana transaction
	 * (off-ramp) or the SPEI CLABE and reference (on-ramp). The destination can appear a few
	 * seconds after the order is created.
	 */
	async fundingInstructions(externalRef: string): Promise<EtherfuseFunding> {
		this.assertEnvironment()
		return this.funding(await this.readOrder(externalRef))
	}

	async status(externalRef: string): Promise<ProviderLegState> {
		if (externalRef.startsWith(CONVERT_REF))
			return { status: "succeeded", externalRef }
		const order = await this.readOrder(externalRef)
		const raw = text(order.status)
		const status = ORDER_STATUS[raw] ?? "processing"
		if (raw === "refunded") {
			return {
				status,
				externalRef,
				error: {
					code: "returned_to_wallet",
					message: "returned to your wallet",
				},
			}
		}
		if (status === "failed") {
			return {
				status,
				externalRef,
				error: { code: "provider_down", message: `Etherfuse order ${raw}` },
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
			"An Etherfuse payout cannot be reversed",
		)
	}

	async health(): Promise<"up" | "down"> {
		const t = this.now()
		if (this.healthCache && t - this.healthCache.at < HEALTH_TTL_MS)
			return this.healthCache.value
		let value: "up" | "down" = "down"
		try {
			this.assertEnvironment()
			const me = this.ok(await this.call("GET", "/me"), "organization")
			value = me.approvedAt ? "up" : "down"
		} catch {
			value = "down"
		}
		this.healthCache = { at: t, value }
		return value
	}

	/**
	 * Etherfuse quotes by source amount, so size the USDC from a first quote and check that the
	 * final quote delivers at least the MXN asked for (it can exceed it by a few centavos).
	 */
	private async sizedQuote(
		org: string,
		wallet: string,
		bank: string,
		targetMinor: bigint,
	): Promise<string> {
		const asset = await this.usdc()
		const price = (sourceAmount: string) =>
			this.createQuote(org, {
				source: wallet,
				destination: bank,
				sourceAmount,
				sourceAsset: asset,
				destinationAsset: LOCAL,
			})
		const first = await price(SIZING_SOURCE)
		const perSource = parseUnits(first.sourceAmount, SOLANA_DECIMALS)
		const perOut = parseUnits(first.destinationAmount, decimalsOf(LOCAL))
		if (perOut <= 0n)
			throw new ProviderError("no_fx_rate", "Etherfuse returned no MXN rate")
		const needed = (mxn: bigint) => (mxn * perSource + perOut - 1n) / perOut
		let source = needed(targetMinor)
		for (let i = 0; i < 2; i++) {
			const q = await price(formatUnits(source, SOLANA_DECIMALS))
			const out = parseUnits(q.destinationAmount, decimalsOf(LOCAL))
			if (out >= targetMinor) return q.quoteId
			source += needed(targetMinor - out) + 1n
		}
		throw new Error("Etherfuse could not quote the exact MXN amount")
	}

	private async createQuote(
		org: string,
		q: {
			source: string
			destination: string
			sourceAmount: string
			sourceAsset: string
			destinationAsset: string
		},
	): Promise<EtherfuseQuote> {
		this.assertEnvironment()
		const body = this.ok(
			await this.call(
				"POST",
				`/organization/${encodeURIComponent(org)}/quote`,
				{
					source: { type: "stored", id: q.source },
					destination: { type: "stored", id: q.destination },
					sourceAmount: q.sourceAmount,
					sourceAsset: q.sourceAsset,
					destinationAsset: q.destinationAsset,
				},
			),
			"quote",
		)
		if (!text(body.quoteId) || !text(body.destinationAmount)) {
			throw new Error("Etherfuse quote returned no id or amount")
		}
		return body as unknown as EtherfuseQuote
	}

	/** An order's id is its quote id, so a `conflict` means it already exists: read it. */
	private async createOrder(org: string, quoteId: string): Promise<Json> {
		const base = `/organization/${encodeURIComponent(org)}/order`
		const res = await this.call("POST", base, { quoteId })
		if (
			res.status === 409 &&
			text(objectOf(res.json)?.type).endsWith("/conflict")
		) {
			return this.ok(
				await this.call("GET", `${base}/${encodeURIComponent(quoteId)}`),
				"order",
			)
		}
		return this.ok(res, "order")
	}

	private async readOrder(externalRef: string): Promise<Json> {
		this.assertEnvironment()
		const slash = externalRef.indexOf("/")
		const org =
			slash < 0 ? await this.organizationId() : externalRef.slice(0, slash)
		const id = externalRef.slice(slash + 1)
		const res = await this.call(
			"GET",
			`/organization/${encodeURIComponent(org)}/order/${encodeURIComponent(id)}`,
		)
		if (res.status === 404) {
			throw new ProviderError(
				"unknown_reference",
				`Etherfuse has no order ${externalRef}`,
			)
		}
		return this.ok(res, "order status")
	}

	private funding(order: Json): EtherfuseFunding {
		const instructions = objectOf(order.fundingInstructions)
		const source = objectOf(order.source)
		return {
			amount: text(source?.amount),
			currency: source?.asset === LOCAL ? LOCAL : SOURCE_ASSET,
			rail: text(instructions?.rail),
			details: instructions
				? {
						...(objectOf(instructions.destination) ?? {}),
						...(instructions.reference
							? { reference: instructions.reference }
							: {}),
					}
				: null,
			expiresAt: text(instructions?.fundingDeadline) || null,
		}
	}

	/** Registering the same CLABE again returns the existing account. */
	private async registerBank(
		org: string,
		endpoint: EndpointRef,
	): Promise<string> {
		const details = endpoint.details ?? {}
		const holder = details.accountHolderName ?? endpoint.recipientName
		const missing = [
			...(details.clabe ? [] : ["clabe"]),
			...(holder ? [] : ["accountHolderName"]),
			...(details.taxId ? [] : ["taxId"]),
		]
		if (missing.length > 0) {
			throw new ProviderError(
				"unsupported",
				`Etherfuse bank account for endpoint ${endpoint.endpointId} is missing ${missing.join(", ")}`,
			)
		}
		return this.register(org, {
			kind: "bank",
			label: `FlexiPay ${endpoint.endpointId}`,
			country: "MX",
			currency: LOCAL,
			accountDetails: { kind: "clabe", clabe: details.clabe },
			registrationInfo: { accountHolderName: holder, taxId: details.taxId },
		})
	}

	private registerWallet(org: string, address: string): Promise<string> {
		return this.register(org, {
			kind: "wallet",
			label: "FlexiPay wallet",
			accountDetails: { kind: "address", address, chain: "solana" },
		})
	}

	private async register(org: string, body: Json): Promise<string> {
		const account = this.ok(
			await this.call(
				"POST",
				`/organization/${encodeURIComponent(org)}/payment_account`,
				body,
			),
			"payment account",
		)
		if (!text(account.id))
			throw new Error("Etherfuse payment account returned no id")
		return text(account.id)
	}

	private async senderWalletId(org: string): Promise<string> {
		if (this.opts.senderWallet)
			return this.registerWallet(org, this.opts.senderWallet)
		return this.readyAccount(
			org,
			"wallet",
			"solana",
			"source",
			"set ETHERFUSE_SENDER_WALLET",
		)
	}

	private async quoteBankId(org: string): Promise<string> {
		if (this.opts.quoteBankAccountId) return this.opts.quoteBankAccountId
		return this.readyAccount(
			org,
			"bank",
			"spei",
			"destination",
			"register an MXN bank account",
		)
	}

	private async readyAccount(
		org: string,
		kind: "bank" | "wallet",
		rail: string,
		direction: "source" | "destination",
		hint: string,
	): Promise<string> {
		const page = this.ok(
			await this.call(
				"GET",
				`/organization/${encodeURIComponent(org)}/payment_accounts?kinds=${kind}`,
			),
			"payment accounts",
		)
		const items = Array.isArray(page.items) ? page.items : []
		for (const item of items) {
			const account = objectOf(item)
			const state = objectOf(
				objectOf(objectOf(account?.rails)?.[rail])?.[direction],
			)
			if (account && text(account.id) && state?.status === "ready")
				return text(account.id)
		}
		throw new ProviderError(
			"unsupported",
			`Etherfuse has no ready ${kind} account: ${hint}`,
		)
	}

	private async organizationId(): Promise<string> {
		if (this.organization) return this.organization
		const me = this.ok(await this.call("GET", "/me"), "organization")
		if (!text(me.id)) throw new Error("Etherfuse returned no organization id")
		this.organization = text(me.id)
		return this.organization
	}

	/** Token ids differ between sandbox and production, so they are read, never hardcoded. */
	private async usdc(): Promise<string> {
		if (this.usdcAsset) return this.usdcAsset
		const body = this.ok(
			await this.call("GET", "/supported_assets?chain=solana"),
			"assets",
		)
		const tokens = Array.isArray(body.tokens) ? body.tokens : []
		const token = tokens.map(objectOf).find((t) => t?.symbol === SOURCE_ASSET)
		if (!token || !text(token.asset))
			throw new Error("Etherfuse lists no USDC on Solana")
		this.usdcAsset = text(token.asset)
		return this.usdcAsset
	}

	private usdcString(minor: bigint): string {
		const from = decimalsOf(SOURCE_ASSET)
		const units =
			from > SOLANA_DECIMALS
				? minor / 10n ** BigInt(from - SOLANA_DECIMALS)
				: minor * 10n ** BigInt(SOLANA_DECIMALS - from)
		return formatUnits(units, SOLANA_DECIMALS)
	}

	private legQuote(
		fee: Money,
		fxRate: string | null,
		amountOut: Money,
		estimatedTimeSeconds: number,
	): LegQuote {
		return {
			providerId: this.id,
			fee,
			fxRate,
			amountOut,
			estimatedTimeSeconds,
			simulated: this.row.simulated,
		}
	}

	private assertServes(kind: string) {
		if (!this.row.legKinds.includes(kind as Provider["legKinds"][number])) {
			throw new ProviderError("unsupported", `Etherfuse does not serve ${kind}`)
		}
	}

	private assertEnvironment() {
		if (!this.sandbox && !this.opts.liveApproved) {
			throw new ProviderError(
				"unsupported",
				"Etherfuse production is not approved for real money",
			)
		}
	}

	private call(method: "GET" | "POST", path: string, body?: unknown) {
		return jsonRequest(this.fetchImpl, {
			method,
			url: `${this.baseUrl}${path}`,
			// The raw key, no "Bearer" prefix (Etherfuse authentication docs).
			headers: { Authorization: this.opts.apiKey },
			body,
		})
	}

	private ok(res: HttpResult, what: string): Json {
		const body = objectOf(res.json)
		if (res.status >= 200 && res.status < 300 && body) return body
		const type = text(body?.type).split("/").pop() ?? ""
		const detail = text(body?.detail).slice(0, 200) || "no detail"
		const message = `Etherfuse ${what} failed (HTTP ${res.status}: ${detail})`
		if (type === "amount-out-of-range")
			throw new ProviderError("below_min", message)
		if (type === "order-limit-exceeded" || type === "sandbox-limit-exceeded") {
			throw new ProviderError("above_max", message)
		}
		throw new Error(message)
	}
}
