/** Originator and beneficiary data carried with each payment (travel rule). */
import type { TravelRuleData } from "@flexipay/domain"
import type { Db } from "../db.ts"

const clean = <T extends Record<string, unknown>>(o: T): T =>
	Object.fromEntries(
		Object.entries(o).filter(
			([, v]) => v !== undefined && v !== null && v !== "",
		),
	) as T

/**
 * Builds the record from what is known now and stores it; later calls fill in what arrives later
 * (claim destination, sender wallet). Server-side only: holds unmasked account details.
 */
export async function captureTravelRule(
	db: Db,
	paymentId: string,
	endpointId?: string | null,
): Promise<TravelRuleData> {
	const payment = await db.payment.findUniqueOrThrow({
		where: { id: paymentId },
		include: {
			quote: true,
			organization: true,
			recipient: true,
			claimLink: true,
		},
	})
	const profile = await db.originatorProfile.findUnique({
		where: { organizationId: payment.organizationId },
	})
	const linked =
		endpointId ?? payment.claimLink?.acceptedEndpointId ?? payment.endpointId
	const endpoint = linked
		? await db.endpoint.findFirst({
				where: { id: linked, organizationId: payment.organizationId },
			})
		: null
	const source = payment.quote.source as {
		type: string
		country?: string
		currency: string
	}
	const r = payment.recipient
	const senderWallet = payment.solanaPayer ?? payment.blindpaySenderWallet

	const originator = clean({
		name: profile?.name ?? payment.organization.name,
		kind: payment.organization.kind,
		country: profile?.country ?? source.country,
		address: profile
			? {
					line1: profile.addressLine1,
					city: profile.addressCity,
					postalCode: profile.postalCode,
				}
			: undefined,
		account: clean({
			type: source.type,
			currency: source.currency,
			walletAddress: senderWallet,
		}),
	}) as TravelRuleData["originator"]
	const beneficiary = clean({
		name: r.name,
		kind: r.kind,
		country: r.country,
		address: r.addressLine1
			? clean({
					line1: r.addressLine1,
					city: r.addressCity,
					postalCode: r.addressPostalCode,
				})
			: undefined,
		account: endpoint
			? {
					type: endpoint.type,
					currency: endpoint.currency,
					details: endpoint.details as Record<string, string>,
				}
			: undefined,
	}) as TravelRuleData["beneficiary"]
	const missing = [
		...(originator.address ? [] : ["originator.address"]),
		...(originator.country ? [] : ["originator.country"]),
		...(originator.account.walletAddress ? [] : ["originator.account"]),
		...(beneficiary.account ? [] : ["beneficiary.account"]),
		...(beneficiary.country ? [] : ["beneficiary.country"]),
	]
	const data: TravelRuleData = { originator, beneficiary, missing }
	const json = data as unknown as object
	await db.travelRuleRecord.upsert({
		where: { paymentId },
		create: { paymentId, data: json },
		update: { data: json },
	})
	return data
}
