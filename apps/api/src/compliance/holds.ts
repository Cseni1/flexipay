/**
 * Automatic holds. A held payment moves no money until the owner releases or refuses it
 * (POST /v1/ops/compliance/holds/{paymentId}/release or /refuse). There is no case
 * management and no document request: the rules below are all there is.
 */
import type { Corridor, FxRate } from "@flexipay/domain"
import type { Db } from "../db.ts"
import { ApiError } from "../errors.ts"
import { sendAmountOfStoredQuote, usdMinor } from "../live/limits.ts"
import { recordComplianceEvent } from "./audit.ts"
import {
	FATF_CALL_FOR_ACTION,
	FATF_INCREASED_MONITORING,
} from "./country-list.ts"
import { readPaymentLimits } from "./limits.ts"
import { normaliseAddress } from "./sanctions-list.ts"

const HOUR = 60 * 60 * 1000
const NOT_COUNTED = ["cancelled", "failed", "refunded", "expired"]

type Env = Record<string, string | undefined>

export interface HoldRules {
	/** null turns the structuring rule off. */
	structuring: { count: number; percent: number; windowHours: number } | null
	/** null turns the new-wallet rule off. */
	newWallet: { days: number; amountCents: bigint } | null
	blockCountries: Set<string>
	holdCountries: Set<string>
	/** null turns the "outside supported corridors" rule off. */
	supportedCountries: Set<string> | null
}

export const HOLD_DEFAULTS = {
	structuringCount: 3,
	structuringPercent: 90,
	// 72 hours: three payments at 90% of the per-payment limit are above the 24-hour limit,
	// so a 24-hour window could never fire with the default limits.
	structuringWindowHours: 72,
	newWalletDays: 7,
	newWalletAmountUsd: 2000,
}

function positive(env: Env, name: string, fallback: number): number | null {
	const raw = env[name]?.trim()
	if (!raw) return fallback
	if (raw === "off") return null
	if (!/^[1-9]\d*$/.test(raw))
		throw new Error(`${name} must be a whole number above 0, or "off"`)
	return Number(raw)
}

function countries(env: Env, name: string, fallback: string[]): Set<string> {
	const raw = env[name]?.trim()
	if (!raw) return new Set(fallback)
	const list = raw.split(",").map((c) => c.trim().toUpperCase())
	if (list.some((c) => !/^[A-Z]{2}$/.test(c)))
		throw new Error(`${name} must be a list of two-letter country codes`)
	return new Set(list)
}

export function readHoldRules(
	corridors: readonly Corridor[],
	env: Env = process.env,
): HoldRules {
	const count = positive(
		env,
		"FP_STRUCTURING_COUNT",
		HOLD_DEFAULTS.structuringCount,
	)
	const percent = positive(
		env,
		"FP_STRUCTURING_PERCENT",
		HOLD_DEFAULTS.structuringPercent,
	)
	const windowHours = positive(
		env,
		"FP_STRUCTURING_WINDOW_HOURS",
		HOLD_DEFAULTS.structuringWindowHours,
	)
	const days = positive(env, "FP_NEW_WALLET_DAYS", HOLD_DEFAULTS.newWalletDays)
	const amount = positive(
		env,
		"FP_NEW_WALLET_AMOUNT_USD",
		HOLD_DEFAULTS.newWalletAmountUsd,
	)
	const unsupported = env.FP_UNSUPPORTED_COUNTRY_HOLD?.trim()
	return {
		structuring:
			count && percent && windowHours ? { count, percent, windowHours } : null,
		newWallet:
			days && amount ? { days, amountCents: BigInt(amount) * 100n } : null,
		blockCountries: countries(
			env,
			"FP_BLOCKED_COUNTRIES",
			FATF_CALL_FOR_ACTION,
		),
		holdCountries: countries(
			env,
			"FP_HOLD_COUNTRIES",
			FATF_INCREASED_MONITORING,
		),
		supportedCountries:
			unsupported === "off"
				? null
				: new Set([
						...corridors.map((c) => c.to.country),
						...countries(env, "FP_EXTRA_SUPPORTED_COUNTRIES", []),
					]),
	}
}

interface HoldConfig {
	fxRates: readonly FxRate[]
	corridors: readonly Corridor[]
}
let config: HoldConfig | null = null

export function configureHolds(next: HoldConfig): void {
	readHoldRules(next.corridors)
	config = next
}

/** Records when an address was first seen; later sightings change nothing. */
export async function noteWalletsSeen(
	db: Db,
	addresses: readonly string[],
): Promise<void> {
	if (addresses.length === 0) return
	await db.walletSeen.createMany({
		data: addresses.map((a) => ({ address: normaliseAddress(a) })),
		skipDuplicates: true,
	})
}

/** 422 country_blocked for a FATF call-for-action country; nothing is created. */
export async function assertCountriesAllowed(
	db: Db,
	organizationId: string,
	codes: readonly (string | null | undefined)[],
): Promise<void> {
	if (!config) return
	const rules = readHoldRules(config.corridors)
	const hit = codes.find((c) => c && rules.blockCountries.has(c))
	if (!hit) return
	await recordComplianceEvent(db, {
		kind: "country_blocked",
		severity: "alert",
		organizationId,
		details: { country: hit },
	})
	throw new ApiError(
		422,
		"country_blocked",
		"Payments to this country are not possible",
	)
}

export interface HoldCheck {
	/** A wallet that is about to send, or has just sent, money for this payment. */
	senderWallet?: string | null
}

async function reasonsFor(
	db: Db,
	paymentId: string,
	check: HoldCheck,
): Promise<{ organizationId: string; reasons: string[] }> {
	const p = await db.payment.findUniqueOrThrow({
		where: { id: paymentId },
		include: { quote: true, recipient: true },
	})
	const reasons: string[] = []
	const result = { organizationId: p.organizationId, reasons }
	if (!config) return result
	const rules = readHoldRules(config.corridors)
	const { fxRates } = config
	const cents = (quote: Parameters<typeof sendAmountOfStoredQuote>[0]) => {
		try {
			return usdMinor(sendAmountOfStoredQuote(quote), fxRates)
		} catch {
			return null
		}
	}

	const payout = (p.quote.destination as { country?: string }).country
	for (const country of new Set([p.recipient.country, payout])) {
		if (!country) continue
		if (rules.blockCountries.has(country))
			reasons.push(`country_blocked:${country}`)
		else if (rules.holdCountries.has(country))
			reasons.push(`country_high_risk:${country}`)
		else if (rules.supportedCountries && !rules.supportedCountries.has(country))
			reasons.push(`country_unsupported:${country}`)
	}

	const amount = cents(p.quote)
	const wallet = check.senderWallet ?? p.solanaPayer ?? p.blindpaySenderWallet
	if (rules.newWallet && wallet) {
		await noteWalletsSeen(db, [wallet])
		const seen = await db.walletSeen.findUniqueOrThrow({
			where: { address: normaliseAddress(wallet) },
		})
		const age = Date.now() - seen.firstSeenAt.getTime()
		if (
			age < rules.newWallet.days * 24 * HOUR &&
			amount !== null &&
			amount >= rules.newWallet.amountCents
		)
			reasons.push(`new_wallet_large_amount:${wallet}`)
	}

	// Only before money moves: a later burst must not stop a payment already on its way.
	const limit = readPaymentLimits().perPayment
	if (rules.structuring && limit !== null && p.status === "awaiting_funding") {
		const floor = (limit * BigInt(rules.structuring.percent)) / 100n
		const nearLimit = (value: bigint | null) =>
			value !== null && value >= floor && value <= limit
		if (nearLimit(amount)) {
			const rows = await db.payment.findMany({
				where: {
					organizationId: p.organizationId,
					createdAt: {
						gte: new Date(Date.now() - rules.structuring.windowHours * HOUR),
					},
					status: { notIn: NOT_COUNTED },
				},
				select: { quote: true },
			})
			const near = rows.filter((r) => nearLimit(cents(r.quote))).length
			if (near >= rules.structuring.count) reasons.push("structuring")
		}
	}
	return result
}

export type HoldStatus = "held" | "released" | "refused"

/**
 * Runs the rules and returns the payment's hold status, or null if it was never held. A
 * release covers the reasons the owner saw: a new reason holds the payment again.
 */
export async function checkHold(
	db: Db,
	paymentId: string,
	check: HoldCheck = {},
): Promise<HoldStatus | null> {
	const existing = await db.complianceHold.findUnique({ where: { paymentId } })
	if (existing?.status === "refused") return "refused"
	const { organizationId, reasons } = await reasonsFor(db, paymentId, check)
	const known = (existing?.reasons as string[] | undefined) ?? []
	const added = reasons.filter((r) => !known.includes(r))
	if (added.length === 0) return (existing?.status as HoldStatus) ?? null

	const all = [...known, ...added]
	if (existing) {
		const changed = await db.complianceHold.updateMany({
			where: { paymentId, updatedAt: existing.updatedAt },
			data: { status: "held", reasons: all, decidedAt: null },
		})
		if (changed.count !== 1) return "held"
	} else {
		const created = await db.complianceHold.createMany({
			data: [{ paymentId, organizationId, status: "held", reasons: all }],
			skipDuplicates: true,
		})
		// Another request held it first and sent the alert.
		if (created.count !== 1) return "held"
	}
	await recordComplianceEvent(db, {
		kind: "payment_held",
		severity: "alert",
		organizationId,
		paymentId,
		details: {
			reasons: added,
			decide: `POST /v1/ops/compliance/holds/${paymentId}/release or /refuse`,
		},
	})
	return "held"
}

export async function isPaymentHeld(
	db: Db,
	paymentId: string,
	check: HoldCheck = {},
): Promise<boolean> {
	const status = await checkHold(db, paymentId, check)
	return status === "held" || status === "refused"
}

/** 409 payment_held: call before anything that moves, or asks someone to send, money. */
export async function assertNotHeld(
	db: Db,
	paymentId: string,
	check: HoldCheck = {},
): Promise<void> {
	if (await isPaymentHeld(db, paymentId, check)) {
		throw new ApiError(
			409,
			"payment_held",
			"This payment is on hold for a review. Do not send money for it; nothing more will move until the review is done.",
		)
	}
}
