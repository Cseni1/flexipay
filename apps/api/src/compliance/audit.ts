/**
 * Compliance audit log and alerts. Every decision is a ComplianceEvent row; severity "alert" rows
 * are listed by GET /v1/ops/compliance and, when configured, emailed through Brevo.
 */
import { createBrevoMailer, type Mailer } from "../auth/mailer.ts"
import type { Db } from "../db.ts"
import { newId } from "../ids.ts"

const EMAIL_THROTTLE_MS = 60 * 60 * 1000
const sentAt = new Map<string, number>()
let mailerOverride: Mailer | null = null

export function setAlertMailerForTests(mailer: Mailer | null): void {
	mailerOverride = mailer
	sentAt.clear()
}

export interface ComplianceEventInput {
	kind: string
	severity: "info" | "alert"
	organizationId?: string | null
	paymentId?: string | null
	/** Ids, amounts and wallet addresses only: never names or bank details. */
	details: Record<string, string | number | boolean | string[]>
}

export async function recordComplianceEvent(
	db: Db,
	event: ComplianceEventInput,
	env: Record<string, string | undefined> = process.env,
): Promise<void> {
	await db.complianceEvent.create({
		data: {
			id: newId("cev"),
			kind: event.kind,
			severity: event.severity,
			organizationId: event.organizationId ?? null,
			paymentId: event.paymentId ?? null,
			details: event.details,
		},
	})
	if (event.severity !== "alert") return

	const summary = `${event.kind} org=${event.organizationId ?? "-"} payment=${event.paymentId ?? "-"} ${JSON.stringify(event.details)}`
	console.warn(`compliance alert: ${summary}`)

	const to = env.FP_COMPLIANCE_ALERT_EMAIL?.trim()
	const mailer =
		mailerOverride ??
		(env.BREVO_API_KEY && env.BREVO_SENDER_EMAIL
			? createBrevoMailer(env.BREVO_API_KEY, env.BREVO_SENDER_EMAIL)
			: null)
	if (!to || !mailer) return
	// One email per held payment; other alerts at most one per kind and customer per hour.
	const key = `${event.kind}:${event.organizationId ?? ""}:${event.kind === "payment_held" ? event.paymentId : ""}`
	const now = Date.now()
	if (now - (sentAt.get(key) ?? 0) < EMAIL_THROTTLE_MS) return
	sentAt.set(key, now)
	// Not awaited: a slow or failing mail provider must never hold up or change a decision.
	void mailer
		.send({
			to,
			subject: `FlexiPay compliance alert: ${event.kind}`,
			text: summary,
		})
		.catch((e) =>
			console.error(
				`compliance alert email failed: ${e instanceof Error ? e.message : "error"}`,
			),
		)
}
