/** Hooks the rest of the API calls; everything else stays inside this folder. */
import type { Corridor, FxRate, Money } from "@flexipay/domain"
import type { Db } from "../db.ts"
import { recordComplianceEvent } from "./audit.ts"
import { configureHolds } from "./holds.ts"
import {
	assertPaymentLimits,
	readPaymentLimits,
	withOrgLock,
} from "./limits.ts"
import { assertWalletsAllowed } from "./screening.ts"

export {
	assertCountriesAllowed,
	assertNotHeld,
	checkHold,
	isPaymentHeld,
} from "./holds.ts"
export { assertPaymentLimits } from "./limits.ts"
export { assertWalletsAllowed, type ScreeningContext } from "./screening.ts"
export { captureTravelRule } from "./travel-rule.ts"

let fxRates: readonly FxRate[] | null = null

/** Called by createApp: from then on every payment create is limit-checked. */
export function configureCompliance(config: {
	fxRates: readonly FxRate[]
	corridors: readonly Corridor[]
}): void {
	readPaymentLimits()
	configureHolds(config)
	fxRates = config.fxRates
}

export function withPaymentLimits<T>(
	db: Db,
	organizationId: string,
	send: () => Money,
	now: Date | undefined,
	create: () => Promise<T>,
): Promise<T> {
	return withOrgLock(organizationId, async () => {
		if (fxRates)
			await assertPaymentLimits(db, fxRates, organizationId, [send()], now)
		return create()
	})
}

/** Screens a crypto endpoint's address; bank and e-wallet endpoints have none. */
export async function assertEndpointAllowed(
	db: Db,
	endpoint: { type: string; details?: unknown },
	context: string,
	organizationId: string,
	paymentId?: string,
): Promise<void> {
	if (endpoint.type !== "crypto_wallet" && endpoint.type !== "crypto_custodial")
		return
	const address = (endpoint.details as { address?: string } | null)?.address
	await assertWalletsAllowed(db, [address], {
		context,
		organizationId,
		paymentId,
	})
}

/** Before an onward payout: re-screen every wallet on the payment, as the list may have changed. */
export async function assertPaymentWalletsAllowed(
	db: Db,
	paymentId: string,
	context: string,
): Promise<void> {
	const p = await db.payment.findUniqueOrThrow({
		where: { id: paymentId },
		include: { endpoint: true },
	})
	const address = (p.endpoint?.details as { address?: string } | undefined)
		?.address
	await assertWalletsAllowed(
		db,
		[p.solanaPayer, p.blindpaySenderWallet, address],
		{
			context,
			organizationId: p.organizationId,
			paymentId,
		},
	)
}

const FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000

/** Logs a failed payout attempt and alerts when one customer has many in 24 hours. */
export async function notePayoutFailure(
	db: Db,
	organizationId: string,
	paymentId: string,
	errorCode: string,
): Promise<void> {
	await recordComplianceEvent(db, {
		kind: "payout_failed",
		severity: "info",
		organizationId,
		paymentId,
		details: { errorCode },
	})
	const threshold = Number(process.env.FP_ALERT_FAILED_PAYOUTS) || 5
	const count = await db.complianceEvent.count({
		where: {
			organizationId,
			kind: "payout_failed",
			createdAt: { gte: new Date(Date.now() - FAILURE_WINDOW_MS) },
		},
	})
	if (count === threshold) {
		await recordComplianceEvent(db, {
			kind: "many_failed_payouts",
			severity: "alert",
			organizationId,
			paymentId,
			details: { failures24h: count },
		})
	}
}
