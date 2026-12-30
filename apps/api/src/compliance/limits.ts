/**
 * Per-payment, daily (rolling 24h) and monthly (rolling 30d) limits for every customer
 * (organisation). The stricter individual caps in live/limits.ts still apply on top.
 */
import type { FxRate, Money } from "@flexipay/domain"
import type { Db } from "../db.ts"
import { ApiError } from "../errors.ts"
import { sendAmountOfStoredQuote, usdMinor } from "../live/limits.ts"
import { recordComplianceEvent } from "./audit.ts"

const HOUR = 60 * 60 * 1000
const EXCLUDED_STATUSES = ["cancelled", "failed", "refunded", "expired"]
/** A QR payment request nobody paid stays "processing"; it stops counting after its lifetime. */
const REQUEST_REFERENCE_PREFIX = "request:"
const REQUEST_LIFETIME_MS = 15 * 60 * 1000

/** USD cents; null turns that limit off. */
export interface PaymentLimits {
	perPayment: bigint | null
	daily: bigint | null
	monthly: bigint | null
}

export const DEFAULT_LIMITS_USD = {
	perPayment: "10000",
	daily: "25000",
	monthly: "100000",
}

export function readPaymentLimits(
	env: Record<string, string | undefined> = process.env,
): PaymentLimits {
	const read = (name: string, fallback: string): bigint | null => {
		const raw = env[name]?.trim() || fallback
		if (raw === "off") return null
		if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
			throw new Error(
				`${name} must be a USD amount with at most 2 decimals, or "off"`,
			)
		}
		const [whole, frac = ""] = raw.split(".")
		return BigInt(whole + frac.padEnd(2, "0"))
	}
	return {
		perPayment: read("FP_LIMIT_PER_PAYMENT_USD", DEFAULT_LIMITS_USD.perPayment),
		daily: read("FP_LIMIT_DAILY_USD", DEFAULT_LIMITS_USD.daily),
		monthly: read("FP_LIMIT_MONTHLY_USD", DEFAULT_LIMITS_USD.monthly),
	}
}

const usd = (cents: bigint) =>
	`${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")} USD`

/** Throws 422 limit_exceeded if these new payments (together) break a limit. */
export async function assertPaymentLimits(
	db: Db,
	fxRates: readonly FxRate[],
	organizationId: string,
	sends: readonly Money[],
	now: Date = new Date(),
	env: Record<string, string | undefined> = process.env,
): Promise<void> {
	const limits = readPaymentLimits(env)
	const block = async (limit: string, message: string) => {
		await recordComplianceEvent(
			db,
			{
				kind: "limit_blocked",
				severity: "alert",
				organizationId,
				details: {
					limit,
					amounts: sends.map((s) => `${s.amount} ${s.currency}`),
				},
			},
			env,
		)
		throw new ApiError(422, "limit_exceeded", message, {
			limit,
			currency: "USD",
		})
	}
	const cents = async (m: Money) => {
		try {
			return usdMinor(m, fxRates)
		} catch {
			return block(
				"fx_rate",
				`No USD rate for ${m.currency}, so payment limits cannot be checked`,
			)
		}
	}

	let total = 0n
	for (const send of sends) {
		const amount = await cents(send)
		if (limits.perPayment !== null && amount > limits.perPayment) {
			await block(
				"per_payment",
				`This payment is above the per-payment limit of ${usd(limits.perPayment)}`,
			)
		}
		total += amount
	}
	if (limits.daily === null && limits.monthly === null) return

	const rows = await db.payment.findMany({
		where: {
			organizationId,
			createdAt: { gte: new Date(now.getTime() - 30 * 24 * HOUR) },
			status: { notIn: EXCLUDED_STATUSES },
		},
		select: {
			createdAt: true,
			status: true,
			reference: true,
			legs: { where: { kind: "settle" }, select: { releaseTxRef: true } },
			quote: {
				select: {
					amountSide: true,
					amountValue: true,
					amountCurrency: true,
					route: true,
				},
			},
		},
	})
	let day = total
	let month = total
	for (const row of rows) {
		if (
			row.reference?.startsWith(REQUEST_REFERENCE_PREFIX) &&
			row.status === "processing" &&
			!row.legs.some((l) => l.releaseTxRef) &&
			now.getTime() - row.createdAt.getTime() > REQUEST_LIFETIME_MS
		) {
			continue
		}
		const amount = await cents(sendAmountOfStoredQuote(row.quote))
		month += amount
		if (now.getTime() - row.createdAt.getTime() <= 24 * HOUR) day += amount
	}
	if (limits.daily !== null && day > limits.daily) {
		await block(
			"daily",
			`This would go over your 24-hour limit of ${usd(limits.daily)}`,
		)
	}
	if (limits.monthly !== null && month > limits.monthly) {
		await block(
			"monthly",
			`This would go over your 30-day limit of ${usd(limits.monthly)}`,
		)
	}
}

/** One queue per organisation, so two concurrent creates cannot both pass the same headroom. */
const queues = new Map<string, Promise<unknown>>()
export function withOrgLock<T>(
	organizationId: string,
	run: () => Promise<T>,
): Promise<T> {
	const next = (queues.get(organizationId) ?? Promise.resolve()).then(run, run)
	const settled = next.catch(() => {})
	queues.set(organizationId, settled)
	void settled.then(() => {
		if (queues.get(organizationId) === settled) queues.delete(organizationId)
	})
	return next
}
