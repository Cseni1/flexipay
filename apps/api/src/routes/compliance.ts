import { z } from "zod"
import { recordComplianceEvent } from "../compliance/audit.ts"
import { staleSources, screeningIsStrict } from "../compliance/screening.ts"
import { ApiError } from "../errors.ts"
import {
	fundAndRun,
	refuseHeldPayment,
	RefuseNotPossibleError,
} from "../orchestrator/run.ts"
import type { OrchestratorAdapters } from "../orchestrator/types.ts"
import { defineRoute, type Ctx, type RouteDef } from "../routes.ts"

const OPEN_STATUSES = ["awaiting_funding", "funded", "processing"]
const CLAIM_EXTENSION_MS = 7 * 24 * 60 * 60 * 1000

/** Only orgs listed in FP_OPERATOR_ORG_IDS; everyone else gets 404. */
function assertOperator(ctx: Ctx): void {
	const operators = (process.env.FP_OPERATOR_ORG_IDS ?? "")
		.split(",")
		.map((id) => id.trim())
		.filter(Boolean)
	if (!ctx.org || !operators.includes(ctx.org.id))
		throw new ApiError(404, "not_found", "Not found")
}

function adaptersOf(ctx: Ctx): OrchestratorAdapters {
	if (!ctx.runtime)
		throw new ApiError(500, "internal_error", "runtime not configured")
	return {
		getProvider: ctx.runtime.getProvider,
		settlement: ctx.runtime.settlement,
		vaultPayer: ctx.runtime.vaultPayer,
		now: ctx.runtime.now,
		claimSealKey: ctx.runtime.claimSealKey,
		defaultClaimDestination:
			process.env.FP_RECIPIENT_A_ADDRESS ?? ctx.runtime.vaultPayer,
		partnerProviderIds: new Set(ctx.runtime.liveProviderIds ?? []),
	}
}

async function openHold(ctx: Ctx, paymentId: string) {
	const hold = await ctx.db.complianceHold.findUnique({ where: { paymentId } })
	if (!hold) throw new ApiError(404, "not_found", "No hold on this payment")
	if (hold.status !== "held")
		throw new ApiError(
			409,
			"invalid_state",
			`This hold is already ${hold.status}`,
		)
	const payment = await ctx.db.payment.findUniqueOrThrow({
		where: { id: paymentId },
		include: { claimLink: true },
	})
	if (!OPEN_STATUSES.includes(payment.status))
		throw new ApiError(
			409,
			"invalid_state",
			`The payment is already ${payment.status}`,
		)
	return { hold, payment }
}

/** Claims the hold so that a release and a refusal cannot both win. */
async function decide(
	ctx: Ctx,
	paymentId: string,
	organizationId: string,
	status: "released" | "refused",
): Promise<void> {
	const changed = await ctx.db.complianceHold.updateMany({
		where: { paymentId, status: "held" },
		data: { status, decidedAt: new Date() },
	})
	if (changed.count !== 1)
		throw new ApiError(409, "invalid_state", "This hold was already decided")
	await recordComplianceEvent(ctx.db, {
		kind: `hold_${status}`,
		severity: "info",
		organizationId,
		paymentId,
		details: { decidedBy: ctx.org!.id },
	})
}

const Decision = z
	.object({
		paymentId: z.string(),
		status: z.enum(["released", "refused"]),
		paymentStatus: z.string(),
	})
	.strict()

const Originator = z
	.object({
		name: z.string().trim().min(1).max(200),
		addressLine1: z.string().trim().min(1).max(200),
		addressCity: z.string().trim().min(1).max(100),
		postalCode: z.string().trim().min(1).max(20),
		country: z.string().regex(/^[A-Z]{2}$/),
	})
	.strict()

const Overview = z
	.object({
		strict: z.boolean(),
		staleSources: z.array(z.string()),
		lists: z.array(
			z
				.object({
					source: z.string(),
					fetchedAt: z.string(),
					count: z.number().int(),
				})
				.strict(),
		),
		holds: z.array(
			z
				.object({
					paymentId: z.string(),
					organizationId: z.string(),
					reasons: z.array(z.string()),
					paymentStatus: z.string(),
					createdAt: z.string(),
				})
				.strict(),
		),
		alerts: z.array(
			z
				.object({
					id: z.string(),
					kind: z.string(),
					organizationId: z.string().nullable(),
					paymentId: z.string().nullable(),
					details: z.unknown(),
					createdAt: z.string(),
				})
				.strict(),
		),
	})
	.strict()

export const complianceRoutes: RouteDef<any, any>[] = [
	defineRoute({
		method: "post",
		path: "/v1/compliance/originator",
		summary:
			"Set the sender name and address sent with your payments (travel rule)",
		auth: "customer",
		body: Originator,
		success: { status: 200, schema: Originator },
		handler: async (ctx, { body }) => {
			if (!ctx.org)
				throw new ApiError(401, "unauthorized", "missing organization")
			await ctx.db.originatorProfile.upsert({
				where: { organizationId: ctx.org.id },
				create: { organizationId: ctx.org.id, ...body },
				update: body,
			})
			return body
		},
	}),
	defineRoute({
		method: "get",
		path: "/v1/ops/compliance",
		summary:
			"Operator: sanctions list status, held payments and the latest compliance alerts",
		auth: "api_key",
		success: { status: 200, schema: Overview },
		handler: async (ctx) => {
			assertOperator(ctx)
			const lists = await ctx.db.sanctionsListState.findMany({
				orderBy: { source: "asc" },
			})
			const alerts = await ctx.db.complianceEvent.findMany({
				where: { severity: "alert" },
				orderBy: { createdAt: "desc" },
				take: 100,
			})
			const held = await ctx.db.complianceHold.findMany({
				where: { status: "held" },
				orderBy: { createdAt: "asc" },
			})
			const payments = await ctx.db.payment.findMany({
				where: {
					id: { in: held.map((h) => h.paymentId) },
					status: { in: OPEN_STATUSES },
				},
				select: { id: true, status: true },
			})
			const statusOf = new Map(payments.map((p) => [p.id, p.status]))
			return {
				strict: screeningIsStrict(),
				staleSources: await staleSources(ctx.db),
				lists: lists.map((l) => ({
					source: l.source,
					fetchedAt: l.fetchedAt.toISOString(),
					count: l.count,
				})),
				// A hold whose payment the customer cancelled needs no decision.
				holds: held
					.filter((h) => statusOf.has(h.paymentId))
					.map((h) => ({
						paymentId: h.paymentId,
						organizationId: h.organizationId,
						reasons: h.reasons as string[],
						paymentStatus: statusOf.get(h.paymentId)!,
						createdAt: h.createdAt.toISOString(),
					})),
				alerts: alerts.map((a) => ({
					id: a.id,
					kind: a.kind,
					organizationId: a.organizationId,
					paymentId: a.paymentId,
					details: a.details,
					createdAt: a.createdAt.toISOString(),
				})),
			}
		},
	}),
	defineRoute({
		method: "post",
		path: "/v1/ops/compliance/holds/{id}/release",
		summary: "Operator: release a held payment (id is the payment id)",
		auth: "api_key",
		body: z.object({}).strict(),
		success: { status: 200, schema: Decision },
		handler: async (ctx, { params }) => {
			assertOperator(ctx)
			const { hold, payment } = await openHold(ctx, params.id!)
			if (
				(hold.reasons as string[]).some((r) => r.startsWith("country_blocked"))
			)
				throw new ApiError(
					409,
					"invalid_state",
					"A blocked country cannot be released; refuse it",
				)
			const adapters = adaptersOf(ctx)
			await decide(ctx, payment.id, payment.organizationId, "released")
			// Give the receiver time to claim a link that waited for the review.
			const until = new Date(adapters.now().getTime() + CLAIM_EXTENSION_MS)
			if (
				payment.claimLink?.status === "open" &&
				payment.claimLink.expiresAt < until
			) {
				await ctx.db.claimLink.update({
					where: { paymentId: payment.id },
					data: { expiresAt: until },
				})
			}
			// Money already received carries on now; otherwise the sender can go on as usual.
			const paymentStatus =
				payment.status === "processing"
					? (await fundAndRun(ctx.db, payment.id, adapters)).status
					: payment.status
			return {
				paymentId: payment.id,
				status: "released" as const,
				paymentStatus,
			}
		},
	}),
	defineRoute({
		method: "post",
		path: "/v1/ops/compliance/holds/{id}/refuse",
		summary:
			"Operator: refuse a held payment; it is cancelled or refunded (id is the payment id)",
		auth: "api_key",
		body: z.object({}).strict(),
		success: { status: 200, schema: Decision },
		handler: async (ctx, { params }) => {
			assertOperator(ctx)
			const { payment } = await openHold(ctx, params.id!)
			const adapters = adaptersOf(ctx)
			await decide(ctx, payment.id, payment.organizationId, "refused")
			try {
				const { status } = await refuseHeldPayment(ctx.db, payment.id, adapters)
				return {
					paymentId: payment.id,
					status: "refused" as const,
					paymentStatus: status,
				}
			} catch (e) {
				// Put the hold back so the owner can try again.
				await ctx.db.complianceHold.update({
					where: { paymentId: payment.id },
					data: { status: "held", decidedAt: null },
				})
				if (e instanceof RefuseNotPossibleError)
					throw new ApiError(409, "invalid_state", e.message)
				throw e
			}
		},
	}),
]
