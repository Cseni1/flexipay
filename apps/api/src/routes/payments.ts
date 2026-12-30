import { z } from "zod";
import { VaultTxFeeError } from "@flexipay/adapter-stellar";
import {
	CreatePaymentRequestSchema,
	PaymentDetailSchema,
	PaymentListResponseSchema,
	PaymentSchema,
} from "@flexipay/domain";
import { assertNotHeld } from "../compliance/index.ts";
import { ApiError } from "../errors.ts";
import { livePaymentsPaused } from "../live/kill-switch.ts";
import { assertIndividualSenderLimit, sendAmountOfStoredQuote } from "../live/limits.ts";
import {
	cancelPayment,
	createPaymentFromQuote,
	FeeDriftError,
	fundAndRun,
} from "../orchestrator/index.ts";
import { missingPayoutFieldsForPayment } from "../orchestrator/payout-check.ts";
import { defineRoute, type RouteDef } from "../routes.ts";
import { loadPaymentApi, loadPaymentDetail } from "../serialize.ts";

const orgOf = (ctx: { org?: { id: string } }) => {
	if (!ctx.org) throw new ApiError(401, "unauthorized", "missing organization");
	return ctx.org;
};

function mapCreateError(e: unknown): never {
	if (e instanceof ApiError) throw e;
	const msg = e instanceof Error ? e.message : "create failed";
	if (/expired/i.test(msg)) throw new ApiError(422, "quote_expired", msg);
	if (/duplicate externalId/i.test(msg)) {
		throw new ApiError(409, "duplicate_external_id", msg);
	}
	if (/feeMode/i.test(msg)) throw new ApiError(422, "invalid_quote", msg);
	if (/^endpoint /i.test(msg) || /endpoint is required/i.test(msg)) {
		throw new ApiError(422, "invalid_endpoint", msg);
	}
	if (/sender_wallet_blindpay requires delivery/i.test(msg)) {
		throw new ApiError(422, "invalid_delivery", msg);
	}
	throw new ApiError(400, "bad_request", msg);
}

export const paymentRoutes: RouteDef<any, any>[] = [
	defineRoute({
		method: "post",
		path: "/v1/payments",
		summary: "Create a payment from a valid quote (direct or claim link)",
		auth: "customer",
		body: CreatePaymentRequestSchema,
		success: { status: 201, schema: PaymentSchema },
		handler: async (ctx, { body }) => {
			const org = orgOf(ctx);
			if (livePaymentsPaused()) {
				throw new ApiError(
					503,
					"live_payments_paused",
					"Live payments are paused. Reads, refunds and status checks still work.",
				);
			}
			const quoted = await ctx.db.quote.findFirst({
				where: { id: body.quoteId, organizationId: org.id },
			});
			if (quoted) {
				await assertIndividualSenderLimit(
					ctx.db,
					ctx.config,
					org.id,
					sendAmountOfStoredQuote(quoted),
					ctx.runtime?.now(),
				);
			}
			// CCR-48: a direct payout whose saved recipient misses partner-required fields
			// (address, branch code, ...) is refused before the sender pays.
			if (quoted && body.delivery === "direct" && body.endpointId && ctx.runtime) {
				const gap = await missingPayoutFieldsForPayment(ctx.db, ctx.runtime.getProvider, {
					organizationId: org.id,
					quoteRoute: quoted.route,
					endpointId: body.endpointId,
				});
				if (gap) {
					throw new ApiError(
						422,
						"recipient_incomplete",
						`Recipient details are incomplete for this payout: ${gap.missing.join(", ")}`,
						{ providerId: gap.providerId, missing: gap.missing },
					);
				}
			}
			let created: { paymentId: string; claimToken?: string };
			try {
				created = await createPaymentFromQuote(ctx.db, {
					organizationId: org.id,
					recipientId: body.recipientId,
					quoteId: body.quoteId,
					delivery: body.delivery,
					profile: body.profile,
					externalId: body.externalId,
					reference: body.reference,
					endpointId: body.endpointId,
					now: ctx.runtime?.now(),
				});
			} catch (e) {
				mapCreateError(e);
			}
			return loadPaymentApi(ctx.db, created.paymentId, org.id, {
				claimToken: created.claimToken,
				apiPublicBase: ctx.runtime?.apiPublicBase,
			});
		},
	}),
	defineRoute({
		method: "get",
		path: "/v1/payments",
		summary: "List payments",
		auth: "customer",
		success: { status: 200, schema: PaymentListResponseSchema },
		handler: async (ctx) => {
			const org = orgOf(ctx);
			const rows = await ctx.db.payment.findMany({
				where: { organizationId: org.id },
				orderBy: { createdAt: "desc" },
				include: { legs: { orderBy: { position: "asc" } }, claimLink: true },
			});
			const payments = [];
			for (const row of rows) {
				payments.push(await loadPaymentApi(ctx.db, row.id, org.id));
			}
			return { payments };
		},
	}),
	defineRoute({
		method: "get",
		path: "/v1/payments/{id}",
		summary: "Payment with legs and events",
		auth: "customer",
		success: { status: 200, schema: PaymentDetailSchema },
		handler: async (ctx, { params }) => {
			const org = orgOf(ctx);
			try {
				return await loadPaymentDetail(ctx.db, params.id!, org.id);
			} catch {
				throw new ApiError(404, "not_found", "Payment not found");
			}
		},
	}),
	defineRoute({
		method: "post",
		path: "/v1/payments/{id}/fund",
		summary: "Mark funded (simulated collection); runs the legs",
		auth: "customer",
		// Takes no fields; unknown ones are a 400 like every other POST (test audit, 7 Nov).
		body: z.object({}).strict(),
		success: { status: 200, schema: PaymentSchema },
		handler: async (ctx, { params }) => {
			const org = orgOf(ctx);
			if (!ctx.runtime) throw new ApiError(500, "internal_error", "runtime not configured");
			const payment = await ctx.db.payment.findFirst({
				where: { id: params.id, organizationId: org.id },
			});
			if (!payment) throw new ApiError(404, "not_found", "Payment not found");
			if (payment.status === "awaiting_funding") await assertNotHeld(ctx.db, payment.id);
			try {
				await fundAndRun(ctx.db, payment.id, {
					getProvider: ctx.runtime.getProvider,
					settlement: ctx.runtime.settlement,
					vaultPayer: ctx.runtime.vaultPayer,
					now: ctx.runtime.now,
					claimSealKey: ctx.runtime.claimSealKey,
					defaultClaimDestination:
						process.env.FP_RECIPIENT_A_ADDRESS ?? ctx.runtime.vaultPayer,
					partnerProviderIds: new Set(ctx.runtime.liveProviderIds ?? []),
				});
			} catch (e) {
				if (e instanceof ApiError) throw e;
				const msg = e instanceof Error ? e.message : "fund failed";
				// CCR-15: the drifted lock was failed and refunded; the payment is never paid.
				if (e instanceof FeeDriftError) throw new ApiError(409, "fee_drift", msg);
				// CCR-23: preserve VaultTxFeeError name + reason (API shape finalized in review).
				if (e instanceof VaultTxFeeError) {
					throw new ApiError(409, e.reason, e.message, {
						name: e.name,
						reason: e.reason,
						inclusionFee: e.inclusionFee?.toString(),
						resourceFee: e.resourceFee?.toString(),
						totalFee: e.totalFee?.toString(),
						ceiling: e.ceiling === null ? null : e.ceiling?.toString(),
					});
				}
				throw new ApiError(409, "invalid_state", msg);
			}
			return loadPaymentApi(ctx.db, payment.id, org.id);
		},
	}),
	defineRoute({
		method: "post",
		path: "/v1/payments/{id}/cancel",
		summary: "Cancel before processing",
		auth: "customer",
		// Takes no fields; unknown ones are a 400 like every other POST (test audit, 7 Nov).
		body: z.object({}).strict(),
		success: { status: 200, schema: PaymentSchema },
		handler: async (ctx, { params }) => {
			const org = orgOf(ctx);
			const payment = await ctx.db.payment.findFirst({
				where: { id: params.id, organizationId: org.id },
			});
			if (!payment) throw new ApiError(404, "not_found", "Payment not found");
			try {
				await cancelPayment(ctx.db, payment.id);
			} catch (e) {
				const msg = e instanceof Error ? e.message : "cancel failed";
				throw new ApiError(409, "invalid_state", msg);
			}
			return loadPaymentApi(ctx.db, payment.id, org.id);
		},
	}),
];
