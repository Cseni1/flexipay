# Non-custodial Solana settlement

FlexiWork never holds client money or keys. The sender's own wallet (Privy embedded wallet, Phantom or another Wallet Standard wallet) signs one transaction with two `transferChecked` instructions:

1. the principal, to the recipient or to the payout partner's per-payment deposit address;
2. the FlexiPay fee, to `FP_FEE_WALLET` (a public address; the server has no key for it).

Both are in one transaction, so both happen or neither does. The API builds it unsigned (`POST /v1/payments/{id}/solana/transaction`) and later checks both balances on-chain.

**Why two instructions, not a program.** There is no Solana program in this repo. The Soroban `payout_vault` (Stellar, testnet) takes custody into a contract and is not part of the Solana flow. A fee-splitting program would need a deployment and an audit and adds nothing here: a sender who drops the fee instruction gets a transaction the API rejects (`fee_missing`), so the payment never continues.

**Fee amount.** The quote's `flexiPayFee` (`FP_VAULT_FEE_BPS`, default 100 = 1%), frozen at quote time, rounded down to the mint's decimals.

## When it applies

| Setting | Behaviour |
|---|---|
| devnet, no `FP_FEE_WALLET` | Unchanged demo mode: direct routes pay the devnet treasury (CCR-39, CCR-37) |
| `FP_FEE_WALLET` set | Split transaction; the treasury is never used |
| mainnet-beta | `FP_FEE_WALLET` required. Startup refuses `FP_SOLANA_SETTLE_TREASURY` and `_SECRET`; the server signs no Solana transfer; quotes whose payout FlexiPay would have to fund are refused |

## Per path

| Path | Principal goes to | Fee |
|---|---|---|
| Claim link | recipient's wallet | in the same transaction |
| Till QR | merchant's wallet (Solana Pay transaction request, `/v1/solana/pay/{id}`, needs `FP_API_URL`) | in the same transaction |
| Direct bank payout | partner's deposit address (`DepositOrderProvider`) | in the same transaction |
| Sender-wallet BlindPay (CCR-45) | BlindPay pulls from the sender's wallet | **not collected yet** |

**No partner adapter implements `DepositOrderProvider` yet.** Until one does, direct routes are refused in split mode and on mainnet. Tazapay as integrated pays out of a balance FlexiPay must top up, so it cannot be used. Due creates a funding address per transfer and is the closest candidate; to confirm with Due first: the exact deposit amount, the address format, and that returns go to the sender's wallet.

**BlindPay fee.** BlindPay builds the delegation transaction. Adding the fee means rewriting their transaction, and a re-quote after 5 minutes would charge it twice. It needs a sandbox trial (or a partner fee paid out by BlindPay) before it is built.

## Failures and refunds

| Case | Result |
|---|---|
| Transaction fails or is never signed | Nothing moved. The payment waits at settle |
| Fee instruction missing or short | `422 transfer_not_verified`; no payout step runs. The principal already sits with the recipient or partner and needs a manual follow-up |
| Partner payout fails | No retry. The partner returns the money to the sender's wallet (the order's `refundAddress`). The payment stays `refunding` until the partner reports `returned_to_wallet`, then `refunded`. FlexiPay signs and sends nothing |
| Partner never returns it | Stays `refunding`; chase the partner |
| Deposit address expired before signing | `409 deposit_expired`; create a new payment |
| Second wallet on the same payment | `409 wallet_mismatch` (the refund address is the first wallet) |

The partner returns the principal only. Whether FlexiPay's 1% is returned on a failed payout is an open business decision; today it is not returned automatically.

No database migration: the order ref is the payout leg's `externalRef`, and the settle leg's unused `fundVaultId` marks a partner deposit.

## Operating notes

- Create the fee wallet's USDC and tGBP token accounts first; otherwise the first sender pays the account rent.
- Keep the fee wallet's key offline. The server needs only the address.
- Stellar settlement and its custodial demo keys remain testnet/demo only.
