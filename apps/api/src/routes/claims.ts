import {
	ClaimAcceptRequestSchema,
	ClaimAcceptResponseSchema,
	ClaimViewSchema,
	type ClaimView,
} from "@flexipay/domain";
import { ApiError } from "../errors.ts";
import { newId, sha256Hex } from "../ids.ts";
import { isSolanaAddress } from "@flexipay/adapter-solana";
import {
	acceptFiatClaim,
	ClaimNotWaitingError,
	ClaimReleaseRefusedError,
	completeClaimSettle,
	expireClaimIfDue,
	type OrchestratorAdapters,
} from "../orchestrator/index.ts";
import { acceptSolanaClaimDestination } from "../orchestrator/solana-claim.ts";
import { defineRoute, type RouteDef } from "../routes.ts";
import type { ApiRuntime } from "../runtime.ts";
import {
	explorerUrlForSignature,
	getSolanaRuntimeConfig,
} from "../solana/runtime-config.ts";

export async function loadClaimByToken(db: import("../db.ts").Db, token: string) {
	const tokenHash = sha256Hex(token);
	const link = await db.claimLink.findUnique({
		where: { tokenHash },
		include: {
			payment: {
				include: {
					quote: true,
					legs: { orderBy: { position: "asc" } },
				},
			},
		},
	});
	return link;
}

export type LoadedClaim = NonNullable<Awaited<ReturnType<typeof loadClaimByToken>>>;

export function toClaimView(link: LoadedClaim, now: Date): ClaimView {
	const q = link.payment.quote;
	const dest = q.destination as {
		type: string;
		country: string;
		currency: string;
	};
	const source = q.source as { country: string; currency: string };
	let status = link.status as "open" | "accepted" | "expired";
	if (status === "open" && link.expiresAt.getTime() <= now.getTime()) {
		status = "expired";
	}
	const allowed =
		dest.type === "crypto_wallet" || dest.type === "crypto_custodial"
			? (["crypto_wallet"] as const)
			: (["bank_account", "ewallet"] as const);
	const settle = link.payment.legs.find((leg) => leg.kind === "settle");
	const releaseTxRef = settle?.releaseTxRef ?? null;
	let releaseEvidence: ClaimView["releaseEvidence"] = null;
	if (releaseTxRef && link.payment.status === "paid") {
		const fundNetwork = settle?.fundNetwork ?? null;
		const network =
			fundNetwork === "solana" ||
			fundNetwork === "stellar" ||
			fundNetwork === "mock"
				? fundNetwork
				: releaseTxRef.length >= 64
					? "solana"
					: "stellar";
		releaseEvidence = {
			network,
			signature: releaseTxRef,
			...(network === "solana"
				? {
						explorerUrl: explorerUrlForSignature(
							getSolanaRuntimeConfig().explorerTxUrlTemplate,
							releaseTxRef,
						),
					}
				: {}),
		};
	}
	return ClaimViewSchema.parse({
		paymentId: link.paymentId,
		status,
		paymentStatus: link.payment.status,
		expiresAt: link.expiresAt.toISOString(),
		amount: {
			amount: q.expectedReceive,
			currency: q.receiveCurrency,
		},
		corridor: {
			from: { country: source.country, currency: source.currency },
			to: { country: dest.country || "", currency: dest.currency },
		},
		allowedDestinationTypes: [...allowed],
		simulated: true,
		releaseEvidence,
	});
}

export function adaptersOf(runtime: ApiRuntime): OrchestratorAdapters {
	return {
		getProvider: runtime.getProvider,
		settlement: runtime.settlement,
		vaultPayer: runtime.vaultPayer,
		now: runtime.now,
		claimSealKey: runtime.claimSealKey,
		partnerProviderIds: new Set(runtime.liveProviderIds ?? []),
	};
}

export const claimRoutes: RouteDef<any, any>[] = [
	defineRoute({
		method: "get",
		path: "/v1/claims/{token}",
		summary: "Public: what is waiting for the recipient",
		auth: "none",
		success: { status: 200, schema: ClaimViewSchema },
		handler: async (ctx, { params }) => {
			let link = await loadClaimByToken(ctx.db, params.token!);
			if (!link) throw new ApiError(404, "not_found", "Claim not found");
			const now = ctx.runtime?.now() ?? new Date();
			// Lazy expiry (ARCHITECTURE §7): an expired open link refunds the lock on first read.
			if (
				ctx.runtime &&
				(await expireClaimIfDue(ctx.db, link.paymentId, adaptersOf(ctx.runtime), now))
			) {
				link = (await loadClaimByToken(ctx.db, params.token!)) ?? link;
			}
			return toClaimView(link, now);
		},
	}),
	defineRoute({
		method: "post",
		path: "/v1/claims/{token}/accept",
		summary: "Public: recipient chooses an endpoint and accepts",
		auth: "none",
		body: ClaimAcceptRequestSchema,
		success: { status: 200, schema: ClaimAcceptResponseSchema },
		handler: async (ctx, { params, body }) => {
			if (!ctx.runtime) {
				throw new ApiError(500, "internal_error", "runtime not configured");
			}
			const runtime = ctx.runtime;
			const now = runtime.now();
			const link = await loadClaimByToken(ctx.db, params.token!);
			if (!link) throw new ApiError(404, "not_found", "Claim not found");

			// Idempotent replay: accepted ≠ automatically paid, but both fields are returned.
			if (link.status === "accepted") {
				return {
					claim: toClaimView(link, now),
					paymentId: link.paymentId,
					paymentStatus: link.payment.status,
				};
			}
			if (link.status !== "open") {
				throw new ApiError(409, "invalid_state", `claim is ${link.status}`);
			}
			if (await expireClaimIfDue(ctx.db, link.paymentId, adaptersOf(runtime), now)) {
				throw new ApiError(409, "expired", "claim link expired");
			}

			const ep = body.endpoint;
			const crypto = ep.type === "crypto_wallet" || ep.type === "crypto_custodial";
			const dest = link.payment.quote.destination as {
				type: string;
				country: string;
				currency: string;
			};
			const destIsCrypto =
				dest.type === "crypto_wallet" || dest.type === "crypto_custodial";
			if (crypto !== destIsCrypto) {
				throw new ApiError(
					422,
					"endpoint_mismatch",
					"the chosen endpoint type does not match what this payment was quoted for",
				);
			}

			if (crypto) {
				// Validation (CCR-17) already guarantees details = { address }.
				const address = ep.details.address!;
				const settle = link.payment.legs.find((l) => l.kind === "settle");
				// CCR-15: a failed / drift-failed settle leg is never released.
				if (settle && (settle.status === "failed" || settle.errorCode === "fee_drift")) {
					throw new ApiError(
						409,
						"settle_failed",
						"the funds for this payment were returned; the claim cannot be accepted",
					);
				}
				if (!settle || settle.status !== "processing") {
					throw new ApiError(
						409,
						"invalid_state",
						"settle leg is not waiting for claim release (fund payment first)",
					);
				}

				// CCR-26: a tGBP payment settles on Solana only, in tGBP.
				const quotedAsset = link.payment.quote.receiveCurrency;
				if (quotedAsset === "TGBP" && (ep.network !== "solana" || ep.currency !== "TGBP")) {
					throw new ApiError(
						422,
						"endpoint_mismatch",
						"this payment settles in TGBP on Solana; choose a Solana wallet with currency TGBP",
					);
				}
				// CCR-24: Solana destination — accept claim only; sender pays on-chain next.
				if (ep.network === "solana") {
					if (!isSolanaAddress(address)) {
						throw new ApiError(
							422,
							"invalid_address",
							"Solana destination must be a valid wallet address",
						);
					}
					let result: { status: string };
					try {
						result = await acceptSolanaClaimDestination(ctx.db, link.paymentId, {
							address,
							currency: ep.currency,
							adapters: adaptersOf(runtime),
						});
					} catch (e) {
						if (e instanceof ApiError) throw e;
						const msg = e instanceof Error ? e.message : "solana accept failed";
						throw new ApiError(409, "invalid_state", msg);
					}
					const refreshed = await loadClaimByToken(ctx.db, params.token!);
					if (!refreshed) throw new ApiError(404, "not_found", "Claim not found");
					return {
						claim: toClaimView(refreshed, now),
						paymentId: link.paymentId,
						paymentStatus: result.status,
					};
				}

				let result: { status: string };
				try {
					result = await completeClaimSettle(ctx.db, link.paymentId, adaptersOf(runtime), {
						destination: address,
					});
				} catch (e) {
					if (e instanceof ClaimReleaseRefusedError) {
						throw new ApiError(409, "settle_failed", e.message);
					}
					if (e instanceof ApiError) throw e;
					// Release failed: claim stays `open`; payment stays `processing` (accepted ≠ paid).
					const msg = e instanceof Error ? e.message : "release failed";
					throw new ApiError(502, "release_failed", msg);
				}
				const refreshed = await loadClaimByToken(ctx.db, params.token!);
				if (!refreshed) throw new ApiError(404, "not_found", "Claim not found");
				// ClaimLink.status and Payment.status are independent fields in the response.
				return {
					claim: toClaimView(refreshed, now),
					paymentId: link.paymentId,
					paymentStatus: result.status,
				};
			}

			// Fiat (CCR-17): the endpoint must be the type/country/currency the quote priced.
			if (
				ep.type !== dest.type ||
				ep.currency !== dest.currency ||
				ep.country !== dest.country
			) {
				throw new ApiError(
					422,
					"endpoint_mismatch",
					"the chosen endpoint does not match the quoted destination",
				);
			}
			const settleLeg = link.payment.legs.find((l) => l.kind === "settle");
			if (settleLeg && (settleLeg.status === "failed" || settleLeg.errorCode === "fee_drift")) {
				throw new ApiError(
					409,
					"settle_failed",
					"the funds for this payment were returned; the claim cannot be accepted",
				);
			}
			if (link.payment.status !== "processing" || settleLeg?.status !== "succeeded") {
				throw new ApiError(
					409,
					"invalid_state",
					"payout is not waiting for this claim (fund payment first)",
				);
			}
			const endpointId = newId("end");
			await ctx.db.endpoint.create({
				data: {
					id: endpointId,
					organizationId: link.payment.organizationId,
					recipientId: link.payment.recipientId,
					type: ep.type,
					country: ep.country,
					currency: ep.currency,
					network: ep.network,
					details: ep.details,
					simulated: true,
				},
			});
			let status: string;
			try {
				status = (
					await acceptFiatClaim(ctx.db, link.paymentId, adaptersOf(runtime), {
						endpointId,
					})
				).status;
			} catch (e) {
				if (e instanceof ClaimReleaseRefusedError) {
					throw new ApiError(409, "settle_failed", e.message);
				}
				if (e instanceof ClaimNotWaitingError) {
					throw new ApiError(
						409,
						"invalid_state",
						"payout is not waiting for this claim (fund payment first)",
					);
				}
				const msg = e instanceof Error ? e.message : "payout failed";
				throw new ApiError(502, "payout_failed", msg);
			}
			const refreshed = await loadClaimByToken(ctx.db, params.token!);
			if (!refreshed) throw new ApiError(404, "not_found", "Claim not found");
			return {
				claim: toClaimView(refreshed, now),
				paymentId: link.paymentId,
				paymentStatus: status,
			};
		},
	}),
];
