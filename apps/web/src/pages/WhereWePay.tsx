import { useEffect, useMemo, useState } from "react"
import { describeApiError, listCorridors, ApiError } from "../api/client"
import {
	sandboxPayoutsWorld,
	summarizeCorridor,
	type CorridorSummary,
	type WorldPayoutRow,
} from "../api/corridors"
import { ProviderBadge } from "../components/payments/ProviderBadge"
import { Notice, Page, PageHeader, Panel } from "../components/ui"
import { useLiveMoney } from "../live/LiveMoney"

const CURRENCY_SIGN: Record<string, string> = {
	GBP: "£ pounds",
	USD: "$ dollars",
}

function WorldList({ rows }: { rows: WorldPayoutRow[] }) {
	return (
		<ul className="coverage-list" data-testid="sandbox-world">
			{rows.map((row) => (
				<li
					key={row.code}
					className="coverage-list__row"
					data-testid={`sandbox-country-${row.code}`}
				>
					<span className="coverage-list__name">
						<span className="coverage-list__code">{row.code}</span> {row.name}
						<span className="sandbox-priced__from" data-testid="sandbox-from">
							{" "}
							· from {row.from.map((c) => CURRENCY_SIGN[c] ?? c).join(" or ")}
						</span>
					</span>
					<span className="sandbox-priced__partner">
						{row.partners.map((partner) => (
							<span key={partner.id} className="sandbox-priced__partner-name">
								{partner.name}{" "}
								<ProviderBadge simulated providerId={partner.id} />
							</span>
						))}
					</span>
				</li>
			))}
		</ul>
	)
}

export default function WhereWePay() {
	const [corridors, setCorridors] = useState<CorridorSummary[] | null>(null)
	const [corridorsError, setCorridorsError] = useState<string | null>(null)

	useEffect(() => {
		const controller = new AbortController()
		let active = true
		listCorridors(controller.signal)
			.then((response) => {
				if (!active) return
				setCorridors(response.corridors.map(summarizeCorridor))
				setCorridorsError(null)
			})
			.catch((cause: unknown) => {
				if (!active || controller.signal.aborted) return
				setCorridors(null)
				setCorridorsError(
					cause instanceof ApiError
						? describeApiError(cause)
						: "Corridors could not be loaded from the API.",
				)
			})
		return () => {
			active = false
			controller.abort()
		}
	}, [])

	const world = useMemo(
		() => (corridors ? sandboxPayoutsWorld(corridors) : null),
		[corridors],
	)
	const live = useLiveMoney()

	return (
		<Page>
			<PageHeader
				eyebrow="Countries"
				title="Where we pay"
				description={
					live
						? "Live money. Simulated partners and sandbox coverage are hidden."
						: "Countries our partner sandboxes price today."
				}
			/>
			<Notice data-testid="coverage-disclaimer">
				Sandbox coverage, not live payments.
			</Notice>

			{live ? (
				<Notice data-testid="live-coverage">
					Simulated and sandbox partners are hidden while this build is on
					Solana mainnet.
				</Notice>
			) : null}

			{live ? null : (
				<Panel
					title="Priced live in sandbox"
					description={
						world && world.length > 0
							? `Pay from pounds or dollars into ${world.length} countries. Partners compete on each payment; FlexiPay picks the route that delivers the most.`
							: "Countries a partner sandbox prices today, from GET /v1/corridors."
					}
				>
					{corridorsError ? (
						<Notice tone="warning" data-testid="sandbox-corridors-unavailable">
							Corridors unavailable: {corridorsError}
						</Notice>
					) : null}
					{world ? (
						<div className="sandbox-priced" data-testid="sandbox-priced">
							{world.length > 0 ? (
								<WorldList rows={world} />
							) : (
								<p className="form-note">
									No partner sandbox payout corridors were returned.
								</p>
							)}
						</div>
					) : corridorsError ? null : (
						<p className="form-note" data-testid="sandbox-priced-loading">
							Loading sandbox corridors…
						</p>
					)}
				</Panel>
			)}
		</Page>
	)
}
