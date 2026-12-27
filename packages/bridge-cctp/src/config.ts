/** Circle CCTP V2 addresses and endpoints (developers.circle.com, read 27 Dec 2026). */
export type BridgeNetwork = "testnet" | "mainnet"

export const SOLANA_DOMAIN = 5
export const BASE_DOMAIN = 6
/** Same on Solana devnet and mainnet. */
export const TOKEN_MESSENGER_MINTER_PROGRAM =
	"CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe"
export const MESSAGE_TRANSMITTER_PROGRAM =
	"CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC"

export interface BridgeConfig {
	network: BridgeNetwork
	solanaRpcUrl: string
	solanaUsdcMint: string
	irisUrl: string
	baseRpcUrl: string
	baseChainId: number
	baseUsdc: string
	baseMessageTransmitter: string
}

const NETWORKS: Record<BridgeNetwork, BridgeConfig> = {
	testnet: {
		network: "testnet",
		solanaRpcUrl: "https://api.devnet.solana.com",
		solanaUsdcMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
		irisUrl: "https://iris-api-sandbox.circle.com",
		baseRpcUrl: "https://sepolia.base.org",
		baseChainId: 84532,
		baseUsdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
		baseMessageTransmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275",
	},
	mainnet: {
		network: "mainnet",
		solanaRpcUrl: "https://api.mainnet-beta.solana.com",
		solanaUsdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
		irisUrl: "https://iris-api.circle.com",
		baseRpcUrl: "https://mainnet.base.org",
		baseChainId: 8453,
		baseUsdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
		baseMessageTransmitter: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64",
	},
}

/** Mainnet needs FP_LIVE_MONEY=1, like the Solana adapter. RPC URLs: FP_SOLANA_RPC_URL, FP_BASE_RPC_URL. */
export function loadBridgeConfig(
	network: BridgeNetwork,
	env: Record<string, string | undefined> = process.env,
): BridgeConfig {
	if (network === "mainnet" && env.FP_LIVE_MONEY !== "1") {
		throw new Error("CCTP mainnet requires FP_LIVE_MONEY=1; refusing")
	}
	const base = NETWORKS[network]
	return {
		...base,
		solanaRpcUrl: env.FP_SOLANA_RPC_URL?.trim() || base.solanaRpcUrl,
		baseRpcUrl: env.FP_BASE_RPC_URL?.trim() || base.baseRpcUrl,
	}
}
