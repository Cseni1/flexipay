/** Solana side: unsigned transactions for the SENDER's wallet. FlexiPay holds no key and no funds. */
import { createHash } from "node:crypto"
import { getAssociatedTokenAddressSync } from "@solana/spl-token"
import {
	Keypair,
	PublicKey,
	SystemProgram,
	Transaction,
	TransactionInstruction,
	type Connection,
} from "@solana/web3.js"
import {
	BASE_DOMAIN,
	MESSAGE_TRANSMITTER_PROGRAM,
	TOKEN_MESSENGER_MINTER_PROGRAM,
	type BridgeConfig,
} from "./config.ts"
import { evmAddressToBytes32 } from "./evm.ts"
import type { BridgeQuote } from "./iris.ts"

/** "cctp-forward", version 0, no extra data: ask Circle to mint on Base. */
export const FORWARD_HOOK_DATA = Buffer.concat([
	Buffer.from("cctp-forward"),
	Buffer.alloc(20),
])

/**
 * SOL the sender locks as rent for the MessageSent account (about, at current rent).
 * Reclaimable by the sender after 5 days with buildReclaimRentTransaction.
 */
export const EVENT_ACCOUNT_RENT_LAMPORTS = 4_100_000n

const discriminator = (name: string) =>
	createHash("sha256").update(`global:${name}`).digest().subarray(0, 8)
const u32 = (n: number) => {
	const b = Buffer.alloc(4)
	b.writeUInt32LE(n)
	return b
}
const u64 = (n: bigint) => {
	const b = Buffer.alloc(8)
	b.writeBigUInt64LE(n)
	return b
}
const vec = (data: Buffer) => Buffer.concat([u32(data.length), data])
const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({
	pubkey,
	isWritable,
	isSigner,
})

export function depositForBurnInstruction(input: {
	mint: string
	owner: PublicKey
	eventAccount: PublicKey
	baseRecipient: string
	amountMinor: bigint
	maxFeeMinor: bigint
	finalityThreshold: number
}): TransactionInstruction {
	const tmm = new PublicKey(TOKEN_MESSENGER_MINTER_PROGRAM)
	const transmitter = new PublicKey(MESSAGE_TRANSMITTER_PROGRAM)
	const mint = new PublicKey(input.mint)
	const pda = (program: PublicKey, ...seeds: (string | Buffer)[]) =>
		PublicKey.findProgramAddressSync(
			seeds.map((s) => Buffer.from(s)),
			program,
		)[0]
	const { owner } = input
	return new TransactionInstruction({
		programId: tmm,
		keys: [
			meta(owner, false, true),
			meta(owner, true, true), // event rent payer: the sender
			meta(pda(tmm, "sender_authority")),
			meta(getAssociatedTokenAddressSync(mint, owner, true), true),
			meta(pda(tmm, "denylist_account", owner.toBuffer())),
			meta(pda(transmitter, "message_transmitter"), true),
			meta(pda(tmm, "token_messenger")),
			meta(pda(tmm, "remote_token_messenger", String(BASE_DOMAIN))),
			meta(pda(tmm, "token_minter")),
			meta(pda(tmm, "local_token", mint.toBuffer()), true),
			meta(mint, true),
			meta(input.eventAccount, true, true),
			meta(transmitter),
			meta(tmm),
			meta(new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")),
			meta(SystemProgram.programId),
			meta(pda(tmm, "__event_authority")),
			meta(tmm),
		],
		data: Buffer.concat([
			discriminator("deposit_for_burn_with_hook"),
			u64(input.amountMinor),
			u32(BASE_DOMAIN),
			Buffer.from(evmAddressToBytes32(input.baseRecipient)),
			Buffer.alloc(32), // destinationCaller: anyone may receive on Base
			u64(input.maxFeeMinor),
			u32(input.finalityThreshold),
			vec(FORWARD_HOOK_DATA),
		]),
	})
}

export interface BuiltBurn {
	/** Unsigned; fee payer is the sender. */
	transaction: Transaction
	/**
	 * One-off address for the MessageSent account; holds no funds of ours. It must co-sign:
	 * let the wallet sign first, then `transaction.partialSign(eventAccount)`.
	 */
	eventAccount: Keypair
	lastValidBlockHeight: number
}

export async function buildBurnTransaction(input: {
	cfg: BridgeConfig
	connection: Pick<Connection, "getLatestBlockhash">
	sender: string
	/** The partner's Base deposit address; becomes CCTP mintRecipient. */
	baseRecipient: string
	quote: BridgeQuote
}): Promise<BuiltBurn> {
	const owner = new PublicKey(input.sender)
	const eventAccount = Keypair.generate()
	const { blockhash, lastValidBlockHeight } =
		await input.connection.getLatestBlockhash("confirmed")
	const transaction = new Transaction({
		feePayer: owner,
		blockhash,
		lastValidBlockHeight,
	}).add(
		depositForBurnInstruction({
			mint: input.cfg.solanaUsdcMint,
			owner,
			eventAccount: eventAccount.publicKey,
			baseRecipient: input.baseRecipient,
			amountMinor: input.quote.burnMinor,
			maxFeeMinor: input.quote.maxFeeMinor,
			finalityThreshold: input.quote.finalityThreshold,
		}),
	)
	return { transaction, eventAccount, lastValidBlockHeight }
}

/** Returns the event account rent to the sender; allowed 5 days after the burn. */
export async function buildReclaimRentTransaction(input: {
	connection: Pick<Connection, "getLatestBlockhash">
	sender: string
	eventAccount: string
	message: string
	attestation: string
}): Promise<Transaction> {
	const payee = new PublicKey(input.sender)
	const transmitter = new PublicKey(MESSAGE_TRANSMITTER_PROGRAM)
	const bytes = (hex: string) => Buffer.from(hex.replace(/^0x/, ""), "hex")
	const { blockhash, lastValidBlockHeight } =
		await input.connection.getLatestBlockhash("confirmed")
	return new Transaction({
		feePayer: payee,
		blockhash,
		lastValidBlockHeight,
	}).add(
		new TransactionInstruction({
			programId: transmitter,
			keys: [
				meta(payee, true, true),
				meta(
					PublicKey.findProgramAddressSync(
						[Buffer.from("message_transmitter")],
						transmitter,
					)[0],
					true,
				),
				meta(new PublicKey(input.eventAccount), true),
			],
			data: Buffer.concat([
				discriminator("reclaim_event_account"),
				vec(bytes(input.attestation)),
				vec(bytes(input.message)),
			]),
		}),
	)
}
