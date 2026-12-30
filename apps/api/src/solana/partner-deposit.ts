/**
 * Marks a direct Solana settle that went straight to a partner's deposit address (no FlexiPay
 * treasury). Kept on the settle leg's otherwise unused `fundVaultId`, so no migration is needed:
 * `partner_deposit:<order expiry ms>`.
 */
const PREFIX = "partner_deposit:";

export const partnerDepositMarker = (expiresAtMs: number) => `${PREFIX}${expiresAtMs}`;

export function isPartnerDeposit(leg: { kind: string; fundVaultId: string | null }): boolean {
	return leg.kind === "settle" && !!leg.fundVaultId?.startsWith(PREFIX);
}

export function partnerDepositExpiresAt(leg: { fundVaultId: string | null }): number {
	return Number(leg.fundVaultId?.slice(PREFIX.length));
}
