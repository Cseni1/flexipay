import { createHash, randomBytes } from "node:crypto";
import {
	FundDepositUnconfirmedError,
	FundDepositVerifyError,
	ProviderError,
	decideOnFailure,
	isPaid,
	isSolanaSettleRail,
	SENDER_WALLET_BLINDPAY_RAIL,
	nextLegIndex,
	type EndpointRef,
	type FeeMode,
	type LegKind,
	type LegStatus,
	type Money,
	type PaymentStatus,
} from "@flexipay/domain";
import {
	assertPaymentWalletsAllowed,
	assertWalletsAllowed,
	captureTravelRule,
	isPaymentHeld,
	assertNotHeld,
	notePayoutFailure,
} from "../compliance/index.ts";
import type { Db } from "../db.ts";
import { newId } from "../ids.ts";
import {
	claimSealKeyFromEnv,
	sealClaimSecret,
	unsealClaimSecret,
} from "./claim-seal.ts";
import { isClaimWaitRoute } from "./create.ts";
import {
	emitPaymentEvent,
	transitionLeg,
	transitionPayment,
} from "./persist.ts";
import {
	refundSolanaSettleIfOwed,
	resumeSolanaRefund,
	reverseAndCompleteSolanaRefund,
	type SolanaRefundResult,
} from "./solana-refund.ts";
import type { OrchestratorAdapters } from "./types.ts";
import { isPartnerDeposit } from "../solana/partner-deposit.ts";

function moneyOf(value: string, currency: string): Money {
	return { amount: value, currency };
}

export function recipientAddressOf(
	recipient: {
		country: string;
		addressLine1: string | null;
		addressLine2: string | null;
		addressCity: string | null;
		addressState: string | null;
		addressPostalCode: string | null;
	} | null,
): EndpointRef["recipientAddress"] {
	if (
		!recipient?.addressLine1 ||
		!recipient.addressCity ||
		!recipient.addressState ||
		!recipient.addressPostalCode
	) {
		return undefined;
	}
	return {
		line1: recipient.addressLine1,
		...(recipient.addressLine2 ? { line2: recipient.addressLine2 } : {}),
		city: recipient.addressCity,
		state: recipient.addressState,
		postalCode: recipient.addressPostalCode,
		country: recipient.country,
	};
}

function legStates(
	legs: { kind: string; status: string }[],
): { kind: LegKind; status: LegStatus }[] {
	return legs.map((l) => ({
		kind: l.kind as LegKind,
		status: l.status as LegStatus,
	}));
}

function sealKey(adapters: OrchestratorAdapters): Buffer {
	return adapters.claimSealKey ?? claimSealKeyFromEnv();
}

async function loadRuntime(
	db: Db,
	paymentId: string,
	claimEndpointId?: string,
): Promise<{
	payment: {
		id: string;
		organizationId: string;
		status: string;
		lockAttempt: number;
		delivery: string;
		endpointId: string | null;
	};
	legs: Array<{
		id: string;
		position: number;
		kind: string;
		rail: string;
		providerId: string;
		status: string;
		attempt: number;
		externalRef: string | null;
		lockTxRef: string | null;
		releaseTxRef: string | null;
		fundTxRef: string | null;
		fundOpIndex: number | null;
		fundAmountValue: string | null;
		fundAmountCurrency: string | null;
		fundNetwork: string | null;
		fundVaultId: string | null;
		amountInValue: string;
		amountInCurrency: string;
		amountOutValue: string;
		amountOutCurrency: string;
		errorCode: string | null;
		errorMessage: string | null;
	}>;
	feeMode: FeeMode | null;
	/** Frozen vault fee from Quote.fees.flexiPayFee (CCR-13). */
	quotedFlexiPayFee: Money | null;
	claimWaitSettle: boolean;
	/** ClaimLink status, null when the payment has no claim link row. */
	claimStatus: string | null;
	lockExpiresAt: Date;
	payoutEndpoint: EndpointRef | undefined;
}> {
	const payment = await db.payment.findUniqueOrThrow({
		where: { id: paymentId },
		include: {
			legs: { orderBy: { position: "asc" } },
			quote: true,
			claimLink: true,
		},
	});
	const dest = payment.quote.destination as {
		type: string;
		country: string;
		currency: string;
	};
	const feeMode = (payment.quote.feeMode as FeeMode | null) ?? null;
	const claimWaitSettle = isClaimWaitRoute(payment.legs);
	// CCR-32: a claim supplies its accepted endpoint at accept time; a batch stores it at create.
	const linkedEndpointId = claimEndpointId ?? payment.endpointId;
	const senderWalletSettle = payment.legs.some(
		(l) => l.rail === SENDER_WALLET_BLINDPAY_RAIL,
	);
	if (
		payment.legs.some((l) => l.kind === "settle") &&
		feeMode === null &&
		!senderWalletSettle
	) {
		throw new Error("quote.feeMode missing for settle route (CCR-13)");
	}
	const fees = payment.quote.fees as {
		flexiPayFee?: { amount: string; currency: string };
	};
	const quotedFlexiPayFee =
		fees.flexiPayFee?.amount !== undefined
			? moneyOf(fees.flexiPayFee.amount, fees.flexiPayFee.currency)
			: null;
	let payoutEndpoint: EndpointRef | undefined =
		dest.type === "bank_account" || dest.type === "ewallet"
			? {
					endpointId: linkedEndpointId ?? "quote_dest",
					type: dest.type as "bank_account" | "ewallet",
					country: dest.country,
					currency: dest.currency,
				}
			: undefined;
	// CCR-32: the adapter gets the endpoint's unmasked details and recipient identity. They stay
	// server-side; nothing here is serialized into a payment or event snapshot.
	if (linkedEndpointId) {
		const endpoint = await db.endpoint.findFirst({
			where: { id: linkedEndpointId, organizationId: payment.organizationId },
			include: { recipient: true },
		});
		if (endpoint) {
			payoutEndpoint = {
				endpointId: endpoint.id,
				type: endpoint.type as EndpointRef["type"],
				country: endpoint.country ?? dest.country,
				currency: endpoint.currency,
				details: endpoint.details as Record<string, string>,
				recipientName: endpoint.recipient?.name,
				recipientKind: endpoint.recipient?.kind as EndpointRef["recipientKind"],
				recipientAddress: recipientAddressOf(endpoint.recipient),
				partnerRefs:
					(endpoint.partnerRefs as Record<string, string> | null) ?? undefined,
			};
		}
	}
	return {
		payment,
		legs: payment.legs,
		feeMode,
		quotedFlexiPayFee,
		claimWaitSettle,
		claimStatus: payment.claimLink?.status ?? null,
		lockExpiresAt: await releasedLockExpiry(
			db,
			paymentId,
			payment.claimLink?.expiresAt ?? payment.quote.validUntil,
		),
		payoutEndpoint,
	};
}

/** A released hold may be older than the quote: the vault lock still needs time to run. */
async function releasedLockExpiry(
	db: Db,
	paymentId: string,
	expiresAt: Date,
): Promise<Date> {
	const hold = await db.complianceHold.findUnique({ where: { paymentId } });
	if (hold?.status !== "released" || !hold.decidedAt) return expiresAt;
	const min = hold.decidedAt.getTime() + 24 * 60 * 60 * 1000;
	return expiresAt.getTime() >= min ? expiresAt : new Date(min);
}

export interface FundResult {
	paymentId: string;
	status: PaymentStatus;
}

/**
 * Marks funded and runs legs in order (ARCHITECTURE §1a / §7).
 * Amounts and feeMode come from persisted Quote/Leg rows (CCR-13) — no re-price.
 * Replay-safe: succeeded refs are not re-executed.
 */
export async function fundAndRun(
	db: Db,
	paymentId: string,
	adapters: OrchestratorAdapters,
): Promise<FundResult> {
	const payment = await db.payment.findUniqueOrThrow({
		where: { id: paymentId },
	});
	if (payment.status === "paid" || payment.status === "refunded") {
		return { paymentId, status: payment.status as PaymentStatus };
	}
	// CCR-37: the provider poller resumes a Solana refund left in `refunding` (RPC failure,
	// restart or confirmation still in flight). This never transitions through `failed`.
	if (payment.status === "refunding") {
		const resumed = await resumeSolanaRefund(db, paymentId, adapters);
		return { paymentId, status: resumed.status };
	}
	if (
		payment.status !== "awaiting_funding" &&
		payment.status !== "funded" &&
		payment.status !== "processing"
	) {
		throw new Error(`cannot fund payment in status ${payment.status}`);
	}

	// A held payment waits where it is: nothing is collected, locked or paid out.
	if (await isPaymentHeld(db, paymentId)) {
		return { paymentId, status: payment.status as PaymentStatus };
	}

	if (payment.status === "awaiting_funding") {
		await transitionPayment(
			db,
			paymentId,
			payment.organizationId,
			"awaiting_funding",
			"funded",
		);
		await transitionPayment(
			db,
			paymentId,
			payment.organizationId,
			"funded",
			"processing",
		);
	} else if (payment.status === "funded") {
		await transitionPayment(
			db,
			paymentId,
			payment.organizationId,
			"funded",
			"processing",
		);
	}

	await runPendingLegs(db, paymentId, adapters);

	const after = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
	return { paymentId, status: after.status as PaymentStatus };
}

/**
 * Fiat claim link (ARCHITECTURE §7): collect, convert and settle run at funding; the payout leg
 * stays `pending` until the recipient accepts and picks the endpoint.
 */
export async function continueAfterClaimAccept(
	db: Db,
	paymentId: string,
	adapters: OrchestratorAdapters,
	claimEndpointId: string,
): Promise<{ status: PaymentStatus }> {
	await runPendingLegs(db, paymentId, adapters, claimEndpointId);
	const after = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
	return { status: after.status as PaymentStatus };
}

async function runPendingLegs(
	db: Db,
	paymentId: string,
	adapters: OrchestratorAdapters,
	claimEndpointId?: string,
): Promise<void> {
	for (;;) {
		const rt = await loadRuntime(db, paymentId, claimEndpointId);
		if (rt.payment.status !== "processing") return;
		if (await isPaymentHeld(db, paymentId)) return;

		const states = legStates(rt.legs);
		if (isPaid(states)) {
			await releasePendingSettle(db, paymentId, adapters, rt);
			await transitionPayment(
				db,
				paymentId,
				rt.payment.organizationId,
				"processing",
				"paid",
			);
			return;
		}

		let idx = nextLegIndex(states);
		if (idx === undefined) {
			const processing = rt.legs.find((l) => l.status === "processing");
			const failed = rt.legs.find((l) => l.status === "failed");
			if (processing?.kind === "settle") {
				// CCR-45: the sender's wallet funds BlindPay. Nothing is locked here.
				if (processing.rail === SENDER_WALLET_BLINDPAY_RAIL) {
					return;
				}
				// Lane B / F9 / CCR-39: solana_* waits for verified transfer (claim or direct treasury).
				if (
					isSolanaSettleRail(processing.rail) ||
					processing.fundNetwork === "solana"
				) {
					return;
				}
				// Claim-wait vault lock: settle stays processing until claim release.
				if (rt.claimWaitSettle && processing.externalRef) {
					return;
				}
			}
			if (processing) {
				idx = processing.position;
			} else if (failed) {
				await handleLegFailure(db, paymentId, failed.id, adapters);
				continue;
			} else {
				return;
			}
		}

		const leg = rt.legs[idx]!;
		// Fiat claim link: the payout waits for the recipient (ARCHITECTURE §7). The payment stays
		// `processing` and the payout `pending` until accept supplies the endpoint.
		if (
			leg.kind === "payout" &&
			leg.status === "pending" &&
			rt.payment.delivery === "claim_link" &&
			rt.claimStatus !== "accepted"
		) {
			return;
		}
		// CCR-45: the payout is created by POST .../blindpay/confirm, not by a custodial execute.
		if (
			leg.kind === "payout" &&
			!leg.externalRef &&
			rt.legs.some((l) => l.rail === SENDER_WALLET_BLINDPAY_RAIL)
		) {
			return;
		}
		// CCR-33: release the vault lock before a partner leg runs. The lock expires with the quote
		// (minutes) while a partner payout can take days, and a partner payout is not reversible.
		if (
			leg.kind !== "settle" &&
			leg.status === "pending" &&
			!rt.claimWaitSettle &&
			adapters.partnerProviderIds?.has(leg.providerId)
		) {
			await releasePendingSettle(db, paymentId, adapters, rt);
		}
		await executeLeg(db, rt, leg, adapters);

		const refreshed = await db.leg.findUniqueOrThrow({ where: { id: leg.id } });
		if (refreshed.status === "failed") {
			await handleLegFailure(db, paymentId, leg.id, adapters);
		}
		// CCR-29: a partner leg can stay processing for minutes or days. When it is waiting on the
		// partner (it holds a reference), stop instead of re-polling in a tight loop; the provider
		// poller resumes the payment later. A retry (CCR-14) clears the reference and runs on.
		if (refreshed.status === "processing" && refreshed.externalRef && refreshed.kind !== "settle") return;
	}
}

async function executeLeg(
	db: Db,
	rt: Awaited<ReturnType<typeof loadRuntime>>,
	leg: Awaited<ReturnType<typeof loadRuntime>>["legs"][number],
	adapters: OrchestratorAdapters,
): Promise<void> {
	const payment = rt.payment;
	// Before any state change: a sanctions hit leaves the payout pending.
	if (leg.kind === "payout" && !leg.externalRef) {
		await assertPaymentWalletsAllowed(db, payment.id, "partner_payout");
	}
	if (leg.status === "pending") {
		await transitionLeg(db, payment.id, leg.id, "pending", "processing");
	}

	if (leg.kind === "settle") {
		await executeSettle(db, rt, leg, adapters);
		return;
	}

	const provider = adapters.getProvider(leg.providerId);
	if (!provider) {
		// A provider that is not registered (keys removed, partner switched off) is a refusal before
		// anything moved: the CCR-14 retry/refund path handles it like any other leg failure. Failing
		// the leg directly left a payout after settle stuck in processing (test audit, 7 Nov).
		await onProviderLegFailed(
			db,
			payment,
			leg,
			"unsupported",
			`provider ${leg.providerId} not registered`,
			"",
		);
		return;
	}

	if (leg.externalRef) {
		const state = await provider.status(leg.externalRef);
		if (state.status === "succeeded") {
			await transitionLeg(db, payment.id, leg.id, "processing", "succeeded", "replay");
			await emitPaymentEvent(db, payment.organizationId, payment.id, "leg.succeeded", {
				legId: leg.id,
			});
			return;
		}
		if (state.status === "failed") {
			await onProviderLegFailed(
				db,
				payment,
				leg,
				state.error?.code ?? "provider_down",
				state.error?.message ?? "failed",
				leg.externalRef,
			);
			return;
		}
		return;
	}

	const amountIn = moneyOf(leg.amountInValue, leg.amountInCurrency);
	let started: Awaited<ReturnType<typeof provider.execute>>;
	const travelRule =
		leg.kind === "payout"
			? await captureTravelRule(db, payment.id, payment.endpointId ?? rt.payoutEndpoint?.endpointId)
			: undefined;
	try {
		started = await provider.execute({
			...(travelRule ? { travelRule } : {}),
			kind: leg.kind as LegKind,
			amountIn,
			outCurrency: leg.amountOutCurrency,
			endpoint:
				leg.kind === "payout" && rt.payoutEndpoint
					? rt.payoutEndpoint
					: undefined,
			paymentId: payment.id,
			legId: leg.id,
			attempt: leg.attempt,
		});
	} catch (e) {
		// A partner that refuses before creating anything (ProviderError: missing bank fields, invalid
		// beneficiary name, balance too low) moved no money: fail the leg so the CCR-14 retry/refund
		// rules run. Other errors (timeouts) may have moved money, so they still propagate.
		if (e instanceof ProviderError) {
			await onProviderLegFailed(db, payment, leg, e.code, e.message, "");
			return;
		}
		throw e;
	}
	const { externalRef } = started;

	await db.leg.update({
		where: { id: leg.id },
		data: { externalRef },
	});

	// CCR-32: persist a partner-created id (e.g. a bank account) on the endpoint for reuse.
	if (
		started.partnerRefs &&
		leg.kind === "payout" &&
		rt.payoutEndpoint &&
		rt.payoutEndpoint.endpointId !== "quote_dest"
	) {
		const endpointId = rt.payoutEndpoint.endpointId;
		const current = await db.endpoint.findUnique({
			where: { id: endpointId },
			select: { partnerRefs: true },
		});
		await db.endpoint.update({
			where: { id: endpointId },
			data: {
				partnerRefs: {
					...((current?.partnerRefs as Record<string, string> | null) ?? {}),
					...started.partnerRefs,
				},
			},
		});
	}

	const state = await provider.status(externalRef);
	if (state.status === "succeeded") {
		await transitionLeg(db, payment.id, leg.id, "processing", "succeeded");
		await emitPaymentEvent(db, payment.organizationId, payment.id, "leg.succeeded", {
			legId: leg.id,
			externalRef,
		});
		return;
	}
	if (state.status === "failed") {
		await onProviderLegFailed(
			db,
			payment,
			leg,
			state.error?.code ?? "provider_down",
			state.error?.message ?? "failed",
			externalRef,
		);
	}
}

/** CCR-14: keep `processing`, bump attempt, clear refs; audit attempt before/after. */
async function onProviderLegFailed(
	db: Db,
	payment: { id: string; organizationId: string },
	leg: { id: string; kind: string; attempt: number; status: string },
	errorCode: string,
	errorMessage: string,
	externalRef: string,
): Promise<void> {
	const rows = await db.leg.findMany({
		where: { paymentId: payment.id },
		orderBy: { position: "asc" },
	});
	// Both kinds were funded by the sender's own wallet: the partner returns the money there.
	const senderWallet = rows.some(
		(l) => l.rail === SENDER_WALLET_BLINDPAY_RAIL || isPartnerDeposit(l),
	);
	// A failed sender-wallet payout already returns the stablecoins. Do not retry execute(),
	// which would pull from a BlindPay-managed wallet.
	const action =
		senderWallet && leg.kind === "payout"
			? ({ action: "refund_vault" } as const)
			: decideOnFailure({
					failedKind: leg.kind as LegKind,
					legs: legStates(
						rows.map((l) => (l.id === leg.id ? { ...l, status: "failed" } : l)),
					),
					attemptsOnProvider: leg.attempt,
					untriedProviders: [],
				});

	if (leg.kind === "payout") {
		await notePayoutFailure(db, payment.organizationId, payment.id, errorCode);
	}

	const attemptBefore = leg.attempt;
	await emitPaymentEvent(db, payment.organizationId, payment.id, "leg.failed", {
		legId: leg.id,
		...(externalRef ? { externalRef } : {}),
		errorCode,
		errorMessage,
		retry: action.action === "retry",
		attemptBefore,
		attemptAfter: action.action === "retry" ? attemptBefore + 1 : attemptBefore,
	});

	if (action.action === "retry") {
		const attemptAfter = attemptBefore + 1;
		await db.leg.update({
			where: { id: leg.id },
			data: {
				attempt: attemptAfter,
				externalRef: null,
				lockTxRef: null,
				releaseTxRef: null,
				errorCode,
				errorMessage,
			},
		});
		await db.auditRow.create({
			data: {
				id: newId("aud"),
				paymentId: payment.id,
				entity: "leg",
				entityId: leg.id,
				fromStatus: "processing",
				toStatus: "processing",
				reason: `CCR-14 retry attempt ${attemptBefore} -> ${attemptAfter}`,
			},
		});
		return;
	}

	await transitionLeg(db, payment.id, leg.id, "processing", "failed", "provider", {
		errorCode,
		errorMessage,
		// CCR-36: a partner that refused before creating anything has no reference; store null,
		// never "" (the API schema requires a non-empty externalRef or null).
		externalRef: externalRef || null,
	});
}

async function ensureClaimSeal(
	db: Db,
	paymentId: string,
	organizationId: string,
	delivery: string,
	lockExpiresAt: Date,
	adapters: OrchestratorAdapters,
): Promise<string> {
	const key = sealKey(adapters);
	let link = await db.claimLink.findUnique({ where: { paymentId } });
	if (link?.vaultClaimHashHex && link.secretSealed && link.secretSealedNonce) {
		return link.vaultClaimHashHex;
	}

	const secretHex = randomBytes(32).toString("hex");
	const claimHashHex = createHash("sha256")
		.update(Buffer.from(secretHex, "hex"))
		.digest("hex");
	const { sealed, nonce } = sealClaimSecret(secretHex, key);

	const sealedBytes = Uint8Array.from(sealed);
	const nonceBytes = Uint8Array.from(nonce);
	if (!link) {
		// Direct delivery still needs durable seal for release after restart (CCR-11).
		await db.claimLink.create({
			data: {
				paymentId,
				tokenHash: sha256HexOpaque(paymentId),
				vaultClaimHashHex: claimHashHex,
				secretSealed: sealedBytes,
				secretSealedNonce: nonceBytes,
				expiresAt: lockExpiresAt,
				status: delivery === "claim_link" ? "open" : "accepted",
			},
		});
	} else {
		await db.claimLink.update({
			where: { paymentId },
			data: {
				vaultClaimHashHex: claimHashHex,
				secretSealed: sealedBytes,
				secretSealedNonce: nonceBytes,
			},
		});
	}
	void organizationId;
	return claimHashHex;
}

function sha256HexOpaque(s: string): string {
	return createHash("sha256").update(s).digest("hex");
}

async function loadUnsealedSecret(
	db: Db,
	paymentId: string,
	adapters: OrchestratorAdapters,
): Promise<string> {
	const link = await db.claimLink.findUniqueOrThrow({ where: { paymentId } });
	if (!link.secretSealed || !link.secretSealedNonce) {
		throw new Error("claim secret seal missing (CCR-11)");
	}
	return unsealClaimSecret(
		Buffer.from(link.secretSealed),
		Buffer.from(link.secretSealedNonce),
		sealKey(adapters),
	);
}

/** CCR-23: settle fund requirement from payment principal + quoted fee / feeMode. */
export function settleFundAmount(
	leg: { amountInValue: string; amountInCurrency: string },
	quotedFee: Money,
	feeMode: FeeMode,
): Money {
	const amount = moneyOf(leg.amountInValue, leg.amountInCurrency);
	if (quotedFee.currency !== amount.currency) {
		throw new Error(
			"quote.fees.flexiPayFee missing or currency mismatch for settle lock (CCR-13)",
		);
	}
	// RecipientPays: vault locks P (fee from principal). PayerPays: locks P+f(P).
	return feeMode === "PayerPays"
		? {
				amount: (BigInt(amount.amount) + BigInt(quotedFee.amount)).toString(),
				currency: amount.currency,
			}
		: amount;
}

/** Full deposit identity (hash + opIndex) — pending fundTxRef alone is not confirmed/bound. */
export function isFundDepositConfirmed(leg: {
	fundTxRef: string | null;
	fundOpIndex: number | null;
}): boolean {
	return leg.fundTxRef != null && leg.fundOpIndex != null;
}

const FUND_VERIFY_MAX_ATTEMPTS = 3;
const FUND_VERIFY_RETRY_MS = 25;

function sleepMs(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableFundVerifyFailure(err: unknown): boolean {
	if (err instanceof FundDepositVerifyError) {
		// FAILED / ambiguous are durable; not_found may be RPC lag after submit.
		return err.code === "not_found";
	}
	return true;
}

/**
 * CCR-23: persist fundTxRef only (pending). fundOpIndex / amount / network / vault stay null.
 * Does not mark the deposit confirmed or bound.
 */
export async function persistPendingFundTxRef(
	db: Db,
	legId: string,
	fundTxRef: string,
): Promise<"written" | "already_same"> {
	const updated = await db.leg.updateMany({
		where: { id: legId, fundTxRef: null },
		data: {
			fundTxRef,
			fundOpIndex: null,
			fundAmountValue: null,
			fundAmountCurrency: null,
			fundNetwork: null,
			fundVaultId: null,
		},
	});
	if (updated.count === 1) return "written";
	const current = await db.leg.findUniqueOrThrow({ where: { id: legId } });
	if (current.fundTxRef === fundTxRef) return "already_same";
	throw new Error(
		"settle leg already has a different fundTxRef (CCR-23 pending CAS)",
	);
}

/** CCR-23: CAS-write confirmed deposit identity; rejects if already bound to another identity. */
export async function persistConfirmedFundDeposit(
	db: Db,
	legId: string,
	deposit: {
		fundTxRef: string;
		fundOpIndex: number;
		fundAmountValue: string;
		fundAmountCurrency: string;
		fundNetwork: string;
		fundVaultId: string;
	},
): Promise<"written" | "already_same"> {
	const current = await db.leg.findUniqueOrThrow({ where: { id: legId } });
	if (
		current.fundTxRef === deposit.fundTxRef &&
		current.fundOpIndex === deposit.fundOpIndex &&
		current.fundNetwork === deposit.fundNetwork &&
		current.fundVaultId === deposit.fundVaultId &&
		current.fundAmountValue === deposit.fundAmountValue &&
		current.fundAmountCurrency === deposit.fundAmountCurrency
	) {
		return "already_same";
	}

	// Complete pending hash → full identity (fundTxRef already set, opIndex still null).
	if (current.fundTxRef === deposit.fundTxRef && current.fundOpIndex === null) {
		const completed = await db.leg.updateMany({
			where: {
				id: legId,
				fundTxRef: deposit.fundTxRef,
				fundOpIndex: null,
			},
			data: {
				fundOpIndex: deposit.fundOpIndex,
				fundAmountValue: deposit.fundAmountValue,
				fundAmountCurrency: deposit.fundAmountCurrency,
				fundNetwork: deposit.fundNetwork,
				fundVaultId: deposit.fundVaultId,
			},
		});
		if (completed.count === 1) return "written";
		const again = await db.leg.findUniqueOrThrow({ where: { id: legId } });
		if (
			again.fundTxRef === deposit.fundTxRef &&
			again.fundOpIndex === deposit.fundOpIndex &&
			again.fundNetwork === deposit.fundNetwork &&
			again.fundVaultId === deposit.fundVaultId
		) {
			return "already_same";
		}
		throw new Error(
			"settle leg already has a different confirmed deposit (CCR-23 CAS)",
		);
	}

	const updated = await db.leg.updateMany({
		where: { id: legId, fundTxRef: null },
		data: {
			fundTxRef: deposit.fundTxRef,
			fundOpIndex: deposit.fundOpIndex,
			fundAmountValue: deposit.fundAmountValue,
			fundAmountCurrency: deposit.fundAmountCurrency,
			fundNetwork: deposit.fundNetwork,
			fundVaultId: deposit.fundVaultId,
		},
	});
	if (updated.count === 1) return "written";
	const after = await db.leg.findUniqueOrThrow({ where: { id: legId } });
	if (
		after.fundTxRef === deposit.fundTxRef &&
		after.fundOpIndex === deposit.fundOpIndex &&
		after.fundNetwork === deposit.fundNetwork &&
		after.fundVaultId === deposit.fundVaultId
	) {
		return "already_same";
	}
	throw new Error(
		"settle leg already has a different confirmed deposit (CCR-23 CAS)",
	);
}

async function verifyAndCompleteFundIdentity(
	db: Db,
	payment: { id: string; organizationId: string },
	legId: string,
	fundTxRef: string,
	payer: string,
	fundAmount: Money,
	adapters: OrchestratorAdapters,
): Promise<void> {
	let lastErr: unknown;
	for (let attempt = 1; attempt <= FUND_VERIFY_MAX_ATTEMPTS; attempt++) {
		try {
			const confirmed = await adapters.settlement.verifyFundDeposit({
				txRef: fundTxRef,
				payer,
				amount: fundAmount,
			});
			const write = await persistConfirmedFundDeposit(db, legId, confirmed);
			if (write === "written") {
				await emitPaymentEvent(
					db,
					payment.organizationId,
					payment.id,
					"payment.onchain",
					{
						phase: "fund",
						fundTxRef: confirmed.fundTxRef,
						fundOpIndex: confirmed.fundOpIndex,
						legId,
					},
				);
			}
			return;
		} catch (err) {
			lastErr = err;
			if (
				attempt < FUND_VERIFY_MAX_ATTEMPTS &&
				isRetryableFundVerifyFailure(err)
			) {
				await sleepMs(FUND_VERIFY_RETRY_MS);
				continue;
			}
			break;
		}
	}

	const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
	await db.auditRow.create({
		data: {
			id: newId("aud"),
			paymentId: payment.id,
			entity: "leg",
			entityId: legId,
			fromStatus: "fund_pending",
			toStatus: "fund_unconfirmed",
			reason: `fund_verify_durable_failure:${fundTxRef}`,
		},
	});
	await emitPaymentEvent(db, payment.organizationId, payment.id, "payment.onchain", {
		phase: "fund_unconfirmed",
		fundTxRef,
		legId,
		detail,
	});
	throw new FundDepositUnconfirmedError(
		fundTxRef,
		`fund deposit ${fundTxRef} not confirmed after verification: ${detail}`,
	);
}

/**
 * CCR-23 §5: bump lockAttempt only after on-chain refunded/cancelled proof, under CAS + audit.
 * Test/helper only today — no operator CLI; acceptance does not require a bump CLI.
 */
export async function advanceLockAttemptAfterTerminalPayout(
	db: Db,
	paymentId: string,
	adapters: OrchestratorAdapters,
): Promise<{ previousAttempt: number; nextAttempt: number }> {
	const payment = await db.payment.findUniqueOrThrow({
		where: { id: paymentId },
		include: { legs: { where: { kind: "settle" }, take: 1 } },
	});
	const settle = payment.legs[0];
	if (!settle || !isFundDepositConfirmed(settle)) {
		throw new Error("cannot advance lockAttempt without confirmed deposit (CCR-23)");
	}
	const previousAttempt = payment.lockAttempt;
	if (previousAttempt < 1) {
		throw new Error("cannot advance lockAttempt: no prior attempt (CCR-23)");
	}
	const payoutId =
		settle.externalRef ??
		(await adapters.settlement.findLock(
			adapters.vaultPayer,
			paymentId,
			previousAttempt,
		));
	if (!payoutId) {
		throw new Error(
			"cannot advance lockAttempt: current attempt payout not found (CCR-23)",
		);
	}
	const st = await adapters.settlement.status(payoutId);
	if (st.state !== "refunded") {
		throw new Error(
			`cannot advance lockAttempt: payout state is ${st.state}, need refunded/cancelled (CCR-23)`,
		);
	}
	const nextAttempt = previousAttempt + 1;
	const priorExternalRef = settle.externalRef;
	const priorLockTxRef = settle.lockTxRef;
	const priorReleaseTxRef = settle.releaseTxRef;
	const bumped = await db.payment.updateMany({
		where: { id: paymentId, lockAttempt: previousAttempt },
		data: { lockAttempt: nextAttempt },
	});
	if (bumped.count !== 1) {
		throw new Error("lockAttempt CAS failed (CCR-23)");
	}
	// Clear settle lock refs for the new attempt; keep confirmed fund identity.
	await db.leg.update({
		where: { id: settle.id },
		data: { externalRef: null, lockTxRef: null, releaseTxRef: null },
	});
	await db.auditRow.create({
		data: {
			id: newId("aud"),
			paymentId,
			entity: "payment",
			entityId: paymentId,
			fromStatus: String(previousAttempt),
			toStatus: String(nextAttempt),
			reason: "lock_attempt_advanced_after_refund",
		},
	});
	await emitPaymentEvent(db, payment.organizationId, paymentId, "payment.onchain", {
		phase: "lock_attempt_advanced",
		previousAttempt,
		nextAttempt,
		payoutId,
		reason: "lock_attempt_advanced_after_refund",
		priorExternalRef,
		priorLockTxRef,
		priorReleaseTxRef,
	});
	return { previousAttempt, nextAttempt };
}

async function executeSettle(
	db: Db,
	rt: Awaited<ReturnType<typeof loadRuntime>>,
	leg: Awaited<ReturnType<typeof loadRuntime>>["legs"][number],
	adapters: OrchestratorAdapters,
): Promise<void> {
	const payment = rt.payment;
	const feeMode = rt.feeMode as FeeMode;

	// CCR-45: no treasury and no vault. Settle stays processing until BlindPay accepts the payout.
	if (leg.rail === SENDER_WALLET_BLINDPAY_RAIL) {
		await emitPaymentEvent(db, payment.organizationId, payment.id, "payment.onchain", {
			phase: "blindpay_sender_wallet_wait",
			legId: leg.id,
			detail: "awaiting_sender_wallet_delegation",
		});
		return;
	}

	// Lane B / F9: solana_usdc / solana_tgbp never fund or locks a Stellar/mock vault.
	// Settle stays processing until POST /v1/payments/{id}/solana/confirm.
	if (isSolanaSettleRail(leg.rail)) {
		if (leg.releaseTxRef) {
			await transitionLeg(db, payment.id, leg.id, "processing", "succeeded", "replay");
			await emitPaymentEvent(db, payment.organizationId, payment.id, "leg.succeeded", {
				legId: leg.id,
			});
			return;
		}
		await db.leg.update({
			where: { id: leg.id },
			data: {
				fundNetwork: "solana",
				externalRef: null,
				lockTxRef: null,
			},
		});
		await emitPaymentEvent(db, payment.organizationId, payment.id, "payment.onchain", {
			phase: "solana_settle_wait",
			legId: leg.id,
			detail: "awaiting_verified_solana_transfer",
		});
		return;
	}

	// Replay: externalRef is vault payoutId (CCR-12) — never re-lock / re-fund.
	if (leg.externalRef) {
		await resumeAfterSettleLock(db, rt, leg, adapters, leg.externalRef);
		return;
	}

	const amount = moneyOf(leg.amountInValue, leg.amountInCurrency);
	const quotedFee = rt.quotedFlexiPayFee;
	if (!quotedFee || quotedFee.currency !== amount.currency) {
		throw new Error(
			"quote.fees.flexiPayFee missing or currency mismatch for settle lock (CCR-13)",
		);
	}
	const fundAmount = settleFundAmount(leg, quotedFee, feeMode);

	// CCR-23: any existing fundTxRef — never fundVault again (replay-safe).
	if (leg.fundTxRef) {
		if (!isFundDepositConfirmed(leg)) {
			await verifyAndCompleteFundIdentity(
				db,
				payment,
				leg.id,
				leg.fundTxRef,
				adapters.vaultPayer,
				fundAmount,
				adapters,
			);
		}
		const attempt = payment.lockAttempt;
		if (attempt < 1) {
			throw new Error(
				"fundTxRef present but lockAttempt < 1 (CCR-23 invariant)",
			);
		}
		const recovered = await adapters.settlement.findLock(
			adapters.vaultPayer,
			payment.id,
			attempt,
		);
		if (recovered) {
			await db.leg.update({
				where: { id: leg.id },
				data: { externalRef: recovered },
			});
			await resumeAfterSettleLock(db, rt, leg, adapters, recovered);
			return;
		}
		// NOT_FOUND / miss: retry lock with the same attempt — never bump, never re-fund.
		await lockSettleAfterFund(db, rt, leg, adapters, attempt, amount, quotedFee, feeMode);
		return;
	}

	// First ceremony: assign lockAttempt 0→1 once (do not bump on later replays).
	let attempt = payment.lockAttempt;
	if (attempt < 1) {
		const assigned = await db.payment.updateMany({
			where: { id: payment.id, lockAttempt: 0 },
			data: { lockAttempt: 1 },
		});
		if (assigned.count !== 1) {
			const refreshed = await db.payment.findUniqueOrThrow({
				where: { id: payment.id },
			});
			attempt = refreshed.lockAttempt;
		} else {
			attempt = 1;
		}
	}

	// Lost lock response for the current attempt (RULES payout_by_external).
	{
		const recovered = await adapters.settlement.findLock(
			adapters.vaultPayer,
			payment.id,
			attempt,
		);
		if (recovered) {
			await db.leg.update({
				where: { id: leg.id },
				data: { externalRef: recovered },
			});
			await resumeAfterSettleLock(db, rt, leg, adapters, recovered);
			return;
		}
	}

	const funded = await adapters.settlement.fundVault(
		adapters.vaultPayer,
		fundAmount,
	);
	// Persist hash immediately after successful fundVault — before verify/decode.
	// Remaining crash window: if this persist fails, the on-chain hash may be stranded.
	try {
		await persistPendingFundTxRef(db, leg.id, funded.txRef);
	} catch (persistErr) {
		const detail =
			persistErr instanceof Error ? persistErr.message : String(persistErr);
		throw new Error(
			`fund tx ${funded.txRef} submitted but fundTxRef persist failed; crash-window for this hash remains: ${detail}`,
		);
	}
	await emitPaymentEvent(db, payment.organizationId, payment.id, "payment.onchain", {
		phase: "fund_pending",
		fundTxRef: funded.txRef,
		legId: leg.id,
	});
	await verifyAndCompleteFundIdentity(
		db,
		payment,
		leg.id,
		funded.txRef,
		adapters.vaultPayer,
		fundAmount,
		adapters,
	);

	await lockSettleAfterFund(db, rt, leg, adapters, attempt, amount, quotedFee, feeMode);
}

async function lockSettleAfterFund(
	db: Db,
	rt: Awaited<ReturnType<typeof loadRuntime>>,
	leg: Awaited<ReturnType<typeof loadRuntime>>["legs"][number],
	adapters: OrchestratorAdapters,
	attempt: number,
	amount: Money,
	quotedFee: Money,
	feeMode: FeeMode,
): Promise<void> {
	const payment = rt.payment;
	const claimHashHex = await ensureClaimSeal(
		db,
		payment.id,
		payment.organizationId,
		payment.delivery,
		rt.lockExpiresAt,
		adapters,
	);

	const locked = await adapters.settlement.lock({
		paymentId: payment.id,
		attempt,
		payer: adapters.vaultPayer,
		amount,
		feeMode,
		expiresAt: rt.lockExpiresAt,
		claimHashHex,
	});

	// CCR-12: persist payoutId + lockTxRef immediately so a fee-drift throw cannot orphan the lock.
	await db.leg.update({
		where: { id: leg.id },
		data: {
			externalRef: locked.payoutId,
			lockTxRef: locked.txRef,
		},
	});

	await emitPaymentEvent(db, payment.organizationId, payment.id, "payment.onchain", {
		phase: "lock",
		payoutId: locked.payoutId,
		lockTxRef: locked.txRef,
		legId: leg.id,
	});

	if (
		locked.fee.amount !== quotedFee.amount ||
		locked.fee.currency !== quotedFee.currency
	) {
		const message = `lock fee drift: locked.fee=${locked.fee.amount} ${locked.fee.currency} != quoted flexiPayFee=${quotedFee.amount} ${quotedFee.currency} (CCR-13)`;
		await failSettleForDrift(db, payment, leg, adapters, message);
		throw new FeeDriftError(message);
	}

	if (rt.claimWaitSettle) return;

	await transitionLeg(db, payment.id, leg.id, "processing", "succeeded");
	await emitPaymentEvent(db, payment.organizationId, payment.id, "leg.succeeded", {
		legId: leg.id,
	});
}

/** Claim release refused because the settle leg failed (CCR-15 step 3). Maps to 409. */
export class ClaimReleaseRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ClaimReleaseRefusedError";
	}
}

/** Thrown to the caller (fund → 409) after a drifted lock was failed and refunded (CCR-15). */
export class FeeDriftError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FeeDriftError";
	}
}

/**
 * CCR-15 steps 2 and 4: keep the refs, fail the settle leg with a durable error, then run the
 * vault refund path. A refund failure leaves the payment `failed` (never `refunded`) and the
 * leg error records both the drift and the refund failure.
 */
async function failSettleForDrift(
	db: Db,
	payment: { id: string; organizationId: string },
	leg: { id: string; externalRef: string | null },
	adapters: OrchestratorAdapters,
	message: string,
): Promise<void> {
	await transitionLeg(db, payment.id, leg.id, "processing", "failed", "fee_drift", {
		errorCode: "fee_drift",
		errorMessage: message,
	});
	await emitPaymentEvent(db, payment.organizationId, payment.id, "leg.failed", {
		legId: leg.id,
		payoutId: leg.externalRef,
		errorCode: "fee_drift",
		errorMessage: message,
	});
	await handleLegFailure(db, payment.id, leg.id, adapters);
}

/** After a durable settle lock ref exists: never re-lock; succeed only if already claimed. */
async function resumeAfterSettleLock(
	db: Db,
	rt: Awaited<ReturnType<typeof loadRuntime>>,
	leg: Awaited<ReturnType<typeof loadRuntime>>["legs"][number],
	adapters: OrchestratorAdapters,
	payoutId: string,
): Promise<void> {
	// Crash window between persisting the refs and the fee check: compare the vault's net with
	// the frozen settle amountOut before anything can be released (CCR-15 step 5).
	const st = await adapters.settlement.status(payoutId);
	if (
		st.state === "pending" &&
		(st.net.amount !== leg.amountOutValue || st.net.currency !== leg.amountOutCurrency)
	) {
		const message = `lock fee drift on replay: vault net=${st.net.amount} ${st.net.currency} != quoted settle amountOut=${leg.amountOutValue} ${leg.amountOutCurrency} (CCR-13)`;
		await failSettleForDrift(db, rt.payment, leg, adapters, message);
		throw new FeeDriftError(message);
	}
	if (rt.claimWaitSettle) return;
	if (st.state === "claimed") {
		await transitionLeg(
			db,
			rt.payment.id,
			leg.id,
			"processing",
			"succeeded",
			"replay",
		);
		await emitPaymentEvent(
			db,
			rt.payment.organizationId,
			rt.payment.id,
			"leg.succeeded",
			{ legId: leg.id },
		);
	}
}

async function releasePendingSettle(
	db: Db,
	paymentId: string,
	adapters: OrchestratorAdapters,
	rt: Awaited<ReturnType<typeof loadRuntime>>,
): Promise<void> {
	if (rt.claimWaitSettle) return;
	const settle = await db.leg.findFirst({
		where: { paymentId, kind: "settle", status: "succeeded" },
	});
	if (!settle?.externalRef) return;
	const st = await adapters.settlement.status(settle.externalRef);
	if (st.state !== "pending") return;

	// CCR-33: a lock that expired before release can only go back to the payer (FlexiPay's vault
	// payer). The recipient was already paid by the later legs, so refund instead of failing forever.
	if (st.expiresAt.getTime() <= adapters.now().getTime()) {
		const refunded = await adapters.settlement.refund(settle.externalRef);
		const payment = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
		await emitPaymentEvent(db, payment.organizationId, paymentId, "payment.onchain", {
			phase: "refund_after_expiry",
			payoutId: settle.externalRef,
			refundTxRef: refunded.txRef,
			legId: settle.id,
		});
		return;
	}

	const secretHex = await loadUnsealedSecret(db, paymentId, adapters);
	const destination =
		adapters.defaultClaimDestination ?? adapters.vaultPayer;
	await assertWalletsAllowed(db, [destination], { context: "vault_release", paymentId });
	const released = await adapters.settlement.release({
		payoutId: settle.externalRef,
		secretHex,
		destination,
	});

	await db.leg.update({
		where: { id: settle.id },
		data: { releaseTxRef: released.txRef },
	});

	const payment = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
	await emitPaymentEvent(db, payment.organizationId, paymentId, "payment.onchain", {
		phase: "release",
		payoutId: settle.externalRef,
		releaseTxRef: released.txRef,
		legId: settle.id,
	});
}

/**
 * Claim-wait settle: release using durable sealed secret (CCR-11).
 * Restart-safe: does not require an in-process Map.
 */
export async function completeClaimSettle(
	db: Db,
	paymentId: string,
	adapters: OrchestratorAdapters,
	opts: { destination: string; secretHex?: string },
): Promise<{ status: PaymentStatus }> {
	const payment = await db.payment.findUniqueOrThrow({
		where: { id: paymentId },
		include: { legs: { orderBy: { position: "asc" } }, claimLink: true },
	});
	const settle = payment.legs.find((l) => l.kind === "settle");
	// CCR-15 step 3: a failed / drift-failed settle leg is never released, whatever the payment
	// status reads. Checked first so the refusal names the real reason.
	if (settle && (settle.status === "failed" || settle.errorCode === "fee_drift")) {
		throw new ClaimReleaseRefusedError(
			`settle leg failed (${settle.errorCode ?? "failed"}); claim release refused (CCR-15)`,
		);
	}
	if (payment.status !== "processing") {
		throw new Error(`completeClaimSettle requires processing, got ${payment.status}`);
	}
	if (!settle || settle.status !== "processing" || !settle.externalRef) {
		throw new Error("settle leg is not waiting for release");
	}
	if (settle.releaseTxRef) {
		// Idempotent: already released.
		const after = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
		return { status: after.status as PaymentStatus };
	}

	const sealedSecret = await loadUnsealedSecret(db, paymentId, adapters);
	if (opts.secretHex && opts.secretHex !== sealedSecret) {
		throw new Error("claim secret mismatch");
	}

	await assertNotHeld(db, paymentId);
	await assertWalletsAllowed(db, [opts.destination], {
		context: "claim_release",
		organizationId: payment.organizationId,
		paymentId,
	});
	await captureTravelRule(db, paymentId);
	const released = await adapters.settlement.release({
		payoutId: settle.externalRef,
		secretHex: sealedSecret,
		destination: opts.destination,
	});

	await db.leg.update({
		where: { id: settle.id },
		data: { releaseTxRef: released.txRef },
	});

	await emitPaymentEvent(db, payment.organizationId, paymentId, "payment.onchain", {
		phase: "release",
		payoutId: settle.externalRef,
		releaseTxRef: released.txRef,
		legId: settle.id,
		destination: opts.destination,
	});
	await transitionLeg(db, paymentId, settle.id, "processing", "succeeded");
	await emitPaymentEvent(db, payment.organizationId, paymentId, "leg.succeeded", {
		legId: settle.id,
	});

	if (payment.claimLink && payment.claimLink.status === "open") {
		// CCR-22: bind classic G… for SEP-10 withdraw auth (C… passkey stays null here).
		const classic =
			/^G[A-Z0-9]{55}$/.test(opts.destination) ? opts.destination : undefined;
		await db.claimLink.update({
			where: { paymentId },
			data: {
				status: "accepted",
				...(classic ? { recipientClassicAddress: classic } : {}),
			},
		});
		await emitPaymentEvent(db, payment.organizationId, paymentId, "claim.accepted");
	}

	const legs = await db.leg.findMany({
		where: { paymentId },
		orderBy: { position: "asc" },
	});
	if (isPaid(legStates(legs))) {
		await transitionPayment(
			db,
			paymentId,
			payment.organizationId,
			"processing",
			"paid",
		);
	}

	const after = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
	return { status: after.status as PaymentStatus };
}

/**
 * CCR-21 passkey submit: after RPC SUCCESS for the passkey-authorized vault claim,
 * persist Leg.releaseTxRef and finish claim/payment the same way as custodial release.
 * Does not call SettlementAdapter.release (auth was already submitted on-chain).
 */
export async function recordPasskeyClaimRelease(
	db: Db,
	paymentId: string,
	adapters: OrchestratorAdapters,
	releaseTxRef: string,
): Promise<{ status: PaymentStatus }> {
	const payment = await db.payment.findUniqueOrThrow({
		where: { id: paymentId },
		include: { legs: { orderBy: { position: "asc" } }, claimLink: true },
	});
	const settle = payment.legs.find((l) => l.kind === "settle");
	if (settle && (settle.status === "failed" || settle.errorCode === "fee_drift")) {
		throw new ClaimReleaseRefusedError(
			`settle leg failed (${settle.errorCode ?? "failed"}); claim release refused (CCR-15)`,
		);
	}
	if (payment.status !== "processing") {
		throw new Error(`recordPasskeyClaimRelease requires processing, got ${payment.status}`);
	}
	if (!settle || settle.status !== "processing" || !settle.externalRef) {
		throw new Error("settle leg is not waiting for release");
	}
	if (settle.releaseTxRef) {
		if (settle.releaseTxRef !== releaseTxRef) {
			throw new Error("settle leg already released with a different tx ref");
		}
		const after = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
		return { status: after.status as PaymentStatus };
	}

	await db.leg.update({
		where: { id: settle.id },
		data: { releaseTxRef },
	});

	await emitPaymentEvent(db, payment.organizationId, paymentId, "payment.onchain", {
		phase: "release",
		payoutId: settle.externalRef,
		releaseTxRef,
		legId: settle.id,
	});
	await transitionLeg(db, paymentId, settle.id, "processing", "succeeded");
	await emitPaymentEvent(db, payment.organizationId, paymentId, "leg.succeeded", {
		legId: settle.id,
	});

	if (payment.claimLink && payment.claimLink.status === "open") {
		await db.claimLink.update({
			where: { paymentId },
			data: { status: "accepted" },
		});
		await emitPaymentEvent(db, payment.organizationId, paymentId, "claim.accepted");
	}

	const legs = await db.leg.findMany({
		where: { paymentId },
		orderBy: { position: "asc" },
	});
	if (isPaid(legStates(legs))) {
		await transitionPayment(
			db,
			paymentId,
			payment.organizationId,
			"processing",
			"paid",
		);
	}

	const after = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
	return { status: after.status as PaymentStatus };
}

async function handleLegFailure(
	db: Db,
	paymentId: string,
	failedLegId: string,
	adapters: OrchestratorAdapters,
): Promise<void> {
	const payment = await db.payment.findUniqueOrThrow({
		where: { id: paymentId },
		include: { legs: { orderBy: { position: "asc" } } },
	});
	const failed = payment.legs.find((l) => l.id === failedLegId)!;
	const senderWallet = payment.legs.some(
		(l) => l.rail === SENDER_WALLET_BLINDPAY_RAIL || isPartnerDeposit(l),
	);
	// A settle leg that failed after the lock exists (fee drift, CCR-15) must be refunded through
	// the vault: decideOnFailure only sees `settle` as settled once it succeeded.
	// CCR-45: a sender-wallet payout failure returns the stablecoins. Do not retry execute().
	const action =
		(failed.kind === "settle" && failed.externalRef) ||
		(senderWallet && failed.kind === "payout")
			? ({ action: "refund_vault" } as const)
			: decideOnFailure({
					failedKind: failed.kind as LegKind,
					legs: legStates(payment.legs),
					attemptsOnProvider: failed.attempt,
					untriedProviders: [],
				});

	// CCR-14 retry is applied in onProviderLegFailed while status stays `processing`.
	// Never failed→processing here (no SM edge / no undocumented bypass).
	if (action.action === "retry") {
		throw new Error(
			"CCR-14 retry must be handled while leg is still processing (attempt bump)",
		);
	}

	await transitionPayment(
		db,
		paymentId,
		payment.organizationId,
		"processing",
		"refunding",
		action.action,
	);

	if (action.action === "refund_vault") {
		const settle = payment.legs.find(
			(l) => l.kind === "settle" && l.externalRef,
		);
		if (settle?.externalRef) {
			try {
				const refunded = await adapters.settlement.refund(settle.externalRef);
				await db.leg.update({
					where: { id: settle.id },
					data: { releaseTxRef: refunded.txRef },
				});
				await emitPaymentEvent(
					db,
					payment.organizationId,
					paymentId,
					"payment.onchain",
					{
						phase: "refund",
						payoutId: settle.externalRef,
						releaseTxRef: refunded.txRef,
					},
				);
			} catch (e) {
				const reason = e instanceof Error ? e.message : "refund failed";
				// CCR-15 step 4: refs stay; the leg error records the original failure and the
				// refund failure. Never `refunded`, never re-lock on replay.
				await db.leg.update({
					where: { id: settle.id },
					data: {
						errorCode: settle.errorCode ?? "refund_failed",
						errorMessage: [settle.errorMessage, `refund failed: ${reason}`]
							.filter(Boolean)
							.join("; "),
					},
				});
				await transitionPayment(
					db,
					paymentId,
					payment.organizationId,
					"refunding",
					"failed",
					reason,
				);
				return;
			}
		}
	}

	// CCR-37: a direct Solana settle landed in the treasury. Return the exact mint/amount to the
	// original payer; only a confirmed refund may continue to `refunded`.
	let solanaRefund: SolanaRefundResult;
	try {
		solanaRefund = await refundSolanaSettleIfOwed(db, paymentId, adapters);
	} catch (cause) {
		const reason =
			cause instanceof Error ? cause.message : "Solana refund failed";
		const settle = payment.legs.find((leg) => leg.kind === "settle");
		if (settle) {
			await db.leg.update({
				where: { id: settle.id },
				data: {
					errorCode: settle.errorCode ?? "refund_failed",
					errorMessage: [settle.errorMessage, `refund failed: ${reason}`]
						.filter(Boolean)
						.join("; "),
				},
			});
		}
		await emitPaymentEvent(
			db,
			payment.organizationId,
			paymentId,
			"payment.onchain",
			{
				phase: "refund_pending",
				detail: reason,
				legId: settle?.id,
			},
		).catch(() => undefined);
		return;
	}
	if (solanaRefund.required) {
		if (solanaRefund.status !== "confirmed") return;
		await reverseAndCompleteSolanaRefund(db, paymentId, adapters);
		return;
	}

	const reversible = [...payment.legs]
		.filter(
			(l) =>
				(l.kind === "collect" || l.kind === "convert") &&
				l.status === "succeeded" &&
				l.externalRef,
		)
		.reverse();

	for (const leg of reversible) {
		const provider = adapters.getProvider(leg.providerId);
		if (!provider || !leg.externalRef) continue;
		try {
			await transitionLeg(db, paymentId, leg.id, "succeeded", "reversing");
			await provider.reverse(leg.externalRef);
			await transitionLeg(db, paymentId, leg.id, "reversing", "reversed");
		} catch (e) {
			await transitionPayment(
				db,
				paymentId,
				payment.organizationId,
				"refunding",
				"failed",
				e instanceof Error ? e.message : "reverse failed",
			);
			return;
		}
	}

	await transitionPayment(
		db,
		paymentId,
		payment.organizationId,
		"refunding",
		"refunded",
	);
}

export class RefuseNotPossibleError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RefuseNotPossibleError";
	}
}

/**
 * Ends a payment the owner refused: cancelled if nothing was funded, refunded if FlexiPay's
 * flow holds the money (vault lock or settle treasury), failed if nothing moved.
 */
export async function refuseHeldPayment(
	db: Db,
	paymentId: string,
	adapters: OrchestratorAdapters,
): Promise<{ status: PaymentStatus }> {
	const payment = await db.payment.findUniqueOrThrow({
		where: { id: paymentId },
		include: { legs: true },
	});
	if (payment.status === "awaiting_funding" || payment.status === "funded") {
		return cancelPayment(db, paymentId);
	}
	if (payment.status !== "processing") {
		throw new RefuseNotPossibleError(`payment is already ${payment.status}`);
	}
	if (payment.legs.some((l) => l.kind === "payout" && l.externalRef)) {
		throw new RefuseNotPossibleError("the payout is already with the partner");
	}
	const settle = payment.legs.find((l) => l.kind === "settle");
	const move = (from: PaymentStatus, to: PaymentStatus) =>
		transitionPayment(db, paymentId, payment.organizationId, from, to, "compliance_refused");

	const inTreasury =
		settle &&
		isSolanaSettleRail(settle.rail) &&
		settle.status === "succeeded" &&
		payment.delivery === "direct";
	if (inTreasury) {
		await move("processing", "refunding");
		// The provider poller retries until the refund is confirmed on-chain.
		await resumeSolanaRefund(db, paymentId, adapters);
	} else if (settle?.externalRef && !settle.releaseTxRef) {
		const refunded = await adapters.settlement.refund(settle.externalRef);
		await db.leg.update({
			where: { id: settle.id },
			data: { releaseTxRef: refunded.txRef },
		});
		await move("processing", "refunding");
		await move("refunding", "refunded");
	} else if (!settle?.releaseTxRef) {
		await move("processing", "failed");
	} else {
		throw new RefuseNotPossibleError("the money has already been sent");
	}
	const after = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
	return { status: after.status as PaymentStatus };
}

export async function cancelPayment(
	db: Db,
	paymentId: string,
): Promise<{ status: PaymentStatus }> {
	const payment = await db.payment.findUniqueOrThrow({
		where: { id: paymentId },
	});
	if (payment.status !== "awaiting_funding" && payment.status !== "funded") {
		throw new Error(`cannot cancel payment in status ${payment.status}`);
	}
	const from = payment.status as PaymentStatus;
	await transitionPayment(
		db,
		paymentId,
		payment.organizationId,
		from,
		"cancelled",
	);
	return { status: "cancelled" };
}

export { getPaymentView } from "./persist.ts";
