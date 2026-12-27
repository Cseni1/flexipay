// Non-custodial settlement (docs/NON_CUSTODIAL.md): the sender's wallet pays the recipient or the
// partner's deposit address, and FlexiPay's fee goes to a public fee wallet in the same
// transaction. FlexiPay holds no key for any of these accounts.
import {
	buildUsdcTransferTransaction,
	flexipayUsdcToSolanaMinor,
	isSolanaAddress,
	solanaClusterFromEnv,
	type SolanaAssetConfig,
} from "@flexipay/adapter-solana";
import { floorMinorForSolanaMint } from "@flexipay/domain";
import { Connection } from "@solana/web3.js";
import { ApiError } from "../errors.ts";
import { getSolanaRuntimeConfig } from "./runtime-config.ts";

type Env = Record<string, string | undefined>;

/** Public address that receives FlexiPay's fee, or null when not configured. */
export function solanaFeeWallet(env: Env = process.env): string | null {
	const raw = env.FP_FEE_WALLET?.trim();
	if (!raw) return null;
	// Never echo the value: someone could paste a secret here by mistake.
	if (!isSolanaAddress(raw)) {
		throw new Error("FP_FEE_WALLET must be a Solana public address");
	}
	return raw;
}

export function isSolanaMainnet(env: Env = process.env): boolean {
	return solanaClusterFromEnv(env) === "mainnet-beta";
}

/** True when the FlexiPay treasury must not be used (always on mainnet). */
export function isSplitSettlement(env: Env = process.env): boolean {
	return isSolanaMainnet(env) || solanaFeeWallet(env) !== null;
}

/**
 * The fee transfer of one transaction, in mint minor units, from the quote's frozen
 * `flexiPayFee`. Undefined when no fee wallet is configured or the fee floors to zero.
 */
export function feeTransfer(
	fee: { amount: string; currency: string },
	asset: SolanaAssetConfig,
): { owner: string; amountMinor: bigint } | undefined {
	const owner = solanaFeeWallet();
	if (!owner) {
		if (isSolanaMainnet()) {
			throw new ApiError(409, "invalid_state", "FlexiPay fee wallet not configured");
		}
		return undefined;
	}
	if (BigInt(fee.amount) === 0n) return undefined;
	if (fee.currency !== asset.asset) {
		throw new ApiError(
			409,
			"invalid_state",
			"The quoted FlexiPay fee is not in the settlement asset",
		);
	}
	const floored = floorMinorForSolanaMint(BigInt(fee.amount), asset.asset, asset.decimals);
	const amountMinor = flexipayUsdcToSolanaMinor(floored, asset.decimals);
	return amountMinor > 0n ? { owner, amountMinor } : undefined;
}

type Blockhash = { blockhash: string; lastValidBlockHeight: number };
let testBlockhash: (() => Promise<Blockhash>) | null = null;

export function setSolanaBlockhashForTests(fn: (() => Promise<Blockhash>) | null): void {
	testBlockhash = fn;
}

/** Unsigned transaction for the sender's wallet to sign and send; fee payer is the sender. */
export async function buildUnsignedTransfer(input: {
	payer: string;
	recipientOwner: string;
	mint: string;
	decimals: number;
	amountMinor: bigint;
	reference: string;
	fee?: { owner: string; amountMinor: bigint };
}): Promise<{ transaction: string; lastValidBlockHeight: number }> {
	const connection = testBlockhash
		? ({ getLatestBlockhash: testBlockhash } as unknown as Connection)
		: new Connection(getSolanaRuntimeConfig().rpcUrl, "confirmed");
	const built = await buildUsdcTransferTransaction({ connection, ...input });
	return {
		transaction: built.transaction
			.serialize({ requireAllSignatures: false, verifySignatures: false })
			.toString("base64"),
		lastValidBlockHeight: built.transaction.lastValidBlockHeight!,
	};
}
