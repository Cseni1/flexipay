// Cron entry point: `npm run sanctions:refresh --workspace @flexipay/api` (needs DATABASE_URL).
// The API also refreshes itself daily; use this for the first load or from an external scheduler.
import { refreshSanctionsLists } from "../src/compliance/sanctions-list.ts"
import { createDb } from "../src/db.ts"

const url = process.env.DATABASE_URL
if (!url) throw new Error("DATABASE_URL is required")
const db = createDb(url)
const results = await refreshSanctionsLists(db)
for (const r of results) {
	console.log(
		`${r.source}: ${r.ok ? `${r.count} addresses` : `FAILED ${r.error}`}`,
	)
}
await db.$disconnect()
process.exit(results.every((r) => r.ok) ? 0 : 1)
