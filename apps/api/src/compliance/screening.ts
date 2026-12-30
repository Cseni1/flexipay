/**
 * Wallet screening. Call assertWalletsAllowed() when a wallet is linked to a customer and before
 * any transfer (any chain: Solana, Base and other EVM addresses). It throws on a hit, and in
 * production mode also when the cached list is missing or older than 7 days (fail closed).
 */
import type { Db } from "../db.ts"
import { ApiError } from "../errors.ts"
import { recordComplianceEvent } from "./audit.ts"
import { noteWalletsSeen } from "./holds.ts"
import { normaliseAddress, SANCTIONS_SOURCES } from "./sanctions-list.ts"

export const MAX_LIST_AGE_MS = 7 * 24 * 60 * 60 * 1000

export function screeningIsStrict(
	env: Record<string, string | undefined> = process.env,
): boolean {
	return env.FP_LIVE_MONEY === "1" || env.FP_SCREENING_STRICT === "1"
}

export interface ScreeningContext {
	/** Where the check happened, e.g. "endpoint_link" or "solana_refund". */
	context: string
	organizationId?: string | null
	paymentId?: string | null
}

export interface ScreeningDeps {
	env?: Record<string, string | undefined>
	fetchImpl?: typeof fetch
	now?: Date
}

/** Sources that are missing or stale. Uses wall-clock time, not the sandbox API clock. */
export async function staleSources(
	db: Db,
	now: Date = new Date(),
): Promise<string[]> {
	const states = await db.sanctionsListState.findMany()
	return SANCTIONS_SOURCES.map((s) => s.id).filter((id) => {
		const state = states.find((x) => x.source === id)
		return !state || now.getTime() - state.fetchedAt.getTime() > MAX_LIST_AGE_MS
	})
}

/** Chainalysis free sanctions API: true on a hit, null when it could not answer. */
async function chainalysisHit(
	address: string,
	apiKey: string,
	fetchImpl: typeof fetch,
): Promise<boolean | null> {
	try {
		const res = await fetchImpl(
			`https://public.chainalysis.com/api/v1/address/${encodeURIComponent(address)}`,
			{
				headers: { "X-API-Key": apiKey, accept: "application/json" },
				signal: AbortSignal.timeout(5_000),
			},
		)
		if (!res.ok) return null
		const body = (await res.json()) as { identifications?: unknown }
		return Array.isArray(body.identifications)
			? body.identifications.length > 0
			: null
	} catch {
		return null
	}
}

export async function assertWalletsAllowed(
	db: Db,
	addresses: ReadonlyArray<string | null | undefined>,
	ctx: ScreeningContext,
	deps: ScreeningDeps = {},
): Promise<void> {
	const env = deps.env ?? process.env
	const wallets = [
		...new Set(
			addresses.filter((a): a is string => !!a?.trim()).map(normaliseAddress),
		),
	]
	if (wallets.length === 0) return
	await noteWalletsSeen(db, wallets)
	const base = {
		organizationId: ctx.organizationId,
		paymentId: ctx.paymentId,
	}

	const hits = await db.sanctionedAddress.findMany({
		where: { address: { in: wallets } },
	})
	const sources = new Set<string>(hits.map((h) => h.source))
	const hitAddresses = new Set<string>(hits.map((h) => h.address))
	const apiKey = env.CHAINALYSIS_SANCTIONS_API_KEY?.trim()
	let chainalysisFailed = false
	if (apiKey && hits.length === 0) {
		for (const address of wallets) {
			const hit = await chainalysisHit(address, apiKey, deps.fetchImpl ?? fetch)
			if (hit === null) chainalysisFailed = true
			if (hit) {
				sources.add("chainalysis")
				hitAddresses.add(address)
			}
		}
	}

	if (hitAddresses.size > 0) {
		await recordComplianceEvent(
			db,
			{
				...base,
				kind: "sanctions_hit",
				severity: "alert",
				details: {
					context: ctx.context,
					addresses: [...hitAddresses],
					sources: [...sources],
				},
			},
			env,
		)
		throw new ApiError(
			422,
			"sanctions_blocked",
			"This wallet address is on a sanctions list, so the request is blocked",
		)
	}

	const stale = await staleSources(db, deps.now)
	const blocked = stale.length > 0 && screeningIsStrict(env)
	await recordComplianceEvent(
		db,
		{
			...base,
			kind: blocked ? "screening_unavailable" : "screening_passed",
			severity: blocked ? "alert" : "info",
			details: {
				context: ctx.context,
				addresses: wallets,
				staleSources: stale,
				chainalysisFailed,
			},
		},
		env,
	)
	if (blocked) {
		throw new ApiError(
			503,
			"screening_unavailable",
			"Sanctions screening is unavailable, so transfers are paused. Try again later.",
		)
	}
}
