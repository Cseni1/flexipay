import { z } from "zod"
import { staleSources, screeningIsStrict } from "../compliance/screening.ts"
import { ApiError } from "../errors.ts"
import { defineRoute, type RouteDef } from "../routes.ts"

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
		summary: "Operator: sanctions list status and the latest compliance alerts",
		auth: "api_key",
		success: { status: 200, schema: Overview },
		handler: async (ctx) => {
			const operators = (process.env.FP_OPERATOR_ORG_IDS ?? "")
				.split(",")
				.map((id) => id.trim())
				.filter(Boolean)
			if (!ctx.org || !operators.includes(ctx.org.id)) {
				throw new ApiError(404, "not_found", "Not found")
			}
			const lists = await ctx.db.sanctionsListState.findMany({
				orderBy: { source: "asc" },
			})
			const alerts = await ctx.db.complianceEvent.findMany({
				where: { severity: "alert" },
				orderBy: { createdAt: "desc" },
				take: 100,
			})
			return {
				strict: screeningIsStrict(),
				staleSources: await staleSources(ctx.db),
				lists: lists.map((l) => ({
					source: l.source,
					fetchedAt: l.fetchedAt.toISOString(),
					count: l.count,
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
]
