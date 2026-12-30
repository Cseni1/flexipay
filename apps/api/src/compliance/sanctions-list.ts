/**
 * Free sanctions sources of crypto addresses, cached in Postgres:
 * - OFAC SDN XML, "Digital Currency Address - *" ids (US Treasury).
 * - UK Sanctions List CSV (FCDO; replaced the OFSI consolidated list in 2026). Addresses appear
 *   only in free text, so EVM addresses and labelled Solana addresses are picked out of it.
 */
import type { Db } from "../db.ts"

const BASE58 = "[1-9A-HJ-NP-Za-km-z]{32,44}"

export interface SanctionsSource {
	id: "ofac_sdn" | "uk_sanctions_list"
	url: string
	patterns: RegExp[]
	/** Fewer addresses than this means the download or format is broken: keep the old list. */
	minCount: number
}

export const SANCTIONS_SOURCES: readonly SanctionsSource[] = [
	{
		id: "ofac_sdn",
		url: "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML",
		patterns: [
			/<idType>Digital Currency Address - [A-Z0-9]+<\/idType>\s*<idNumber>\s*([^<\s]+)\s*<\/idNumber>/g,
		],
		minCount: 100,
	},
	{
		id: "uk_sanctions_list",
		url: "https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv",
		patterns: [
			// Not followed by many more hex characters, which would be a transaction hash.
			/(0x[0-9a-fA-F]{40})(?![0-9a-fA-F]{20})/g,
			new RegExp(
				`\\bSOL(?:ANA)?\\s*:\\s*(${BASE58})(?![1-9A-HJ-NP-Za-km-z])`,
				"g",
			),
		],
		minCount: 1,
	},
]

export function normaliseAddress(address: string): string {
	const a = address.trim()
	return /^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() : a
}

/** Longer than any single match, so one split across two chunks is seen whole. */
const OVERLAP = 512

export async function extractAddresses(
	chunks: AsyncIterable<string> | Iterable<string>,
	patterns: readonly RegExp[],
): Promise<Set<string>> {
	const found = new Set<string>()
	let tail = ""
	const scan = (text: string, final: boolean) => {
		for (const pattern of patterns) {
			for (const m of text.matchAll(pattern)) {
				// A match touching the end of a chunk may be cut short: leave it for the next pass.
				if (!final && m.index + m[0].length > text.length - 64) continue
				found.add(normaliseAddress(m[1]!))
			}
		}
	}
	for await (const chunk of chunks) {
		const text = tail + chunk
		scan(text, false)
		tail = text.slice(-OVERLAP)
	}
	scan(tail, true)
	return found
}

async function* textOf(res: Response): AsyncIterable<string> {
	const decoder = new TextDecoder()
	for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
		yield decoder.decode(bytes, { stream: true })
	}
	yield decoder.decode()
}

export interface RefreshResult {
	source: string
	ok: boolean
	count?: number
	error?: string
}

/** Downloads every source; a failed source keeps its previous list (and goes stale). */
export async function refreshSanctionsLists(
	db: Db,
	opts: {
		fetchImpl?: typeof fetch
		now?: Date
		sources?: readonly SanctionsSource[]
	} = {},
): Promise<RefreshResult[]> {
	const results: RefreshResult[] = []
	for (const source of opts.sources ?? SANCTIONS_SOURCES) {
		try {
			const res = await (opts.fetchImpl ?? fetch)(source.url, {
				signal: AbortSignal.timeout(5 * 60_000),
			})
			if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
			const addresses = await extractAddresses(textOf(res), source.patterns)
			if (addresses.size < source.minCount) {
				throw new Error(
					`only ${addresses.size} addresses found, expected ${source.minCount}+`,
				)
			}
			const fetchedAt = opts.now ?? new Date()
			const count = addresses.size
			await db.$transaction([
				db.sanctionedAddress.deleteMany({ where: { source: source.id } }),
				db.sanctionedAddress.createMany({
					data: [...addresses].map((address) => ({
						source: source.id,
						address,
					})),
				}),
				db.sanctionsListState.upsert({
					where: { source: source.id },
					create: { source: source.id, fetchedAt, count },
					update: { fetchedAt, count },
				}),
			])
			results.push({ source: source.id, ok: true, count })
		} catch (e) {
			results.push({
				source: source.id,
				ok: false,
				error: e instanceof Error ? e.message : "download failed",
			})
		}
	}
	return results
}

const DAY = 24 * 60 * 60 * 1000

/** In-process daily refresh (no paid cron): checks hourly, downloads when a list is a day old. */
export function startSanctionsRefresher(
	db: Db,
	intervalMs = 60 * 60 * 1000,
): () => void {
	let running = false
	const tick = async () => {
		if (running) return
		running = true
		try {
			const states = await db.sanctionsListState.findMany()
			const due = SANCTIONS_SOURCES.filter((s) => {
				const state = states.find((x) => x.source === s.id)
				return !state || Date.now() - state.fetchedAt.getTime() >= DAY
			})
			for (const r of await refreshSanctionsLists(db, { sources: due })) {
				console.log(
					`sanctions list ${r.source}: ${r.ok ? `${r.count} addresses` : `FAILED ${r.error}`}`,
				)
			}
		} catch (e) {
			console.error(
				`sanctions refresh: ${e instanceof Error ? e.message : "failed"}`,
			)
		} finally {
			running = false
		}
	}
	void tick()
	const timer = setInterval(tick, intervalMs)
	timer.unref?.()
	return () => clearInterval(timer)
}
