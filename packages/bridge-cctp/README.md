# @flexipay/bridge-cctp

Sends USDC from the sender's Solana wallet to a partner's Base deposit address
over Circle CCTP V2 (Fast Transfer + Forwarding Service). For partners that only
take USDC on Base (Ripio, Zynta). **Not wired into routing yet.**

## Custody and keys

- The sender's wallet signs the burn. `mintRecipient` is the partner's Base
  address.
- Circle's Forwarding Service mints on Base. FlexiPay has no key, gas wallet or
  relayer.
- `eventAccount` is a one-off address for Circle's MessageSent record; it holds
  none of our funds.
- If forwarding fails, `status()` returns `manualMint`: an unsigned
  `receiveMessage` call any Base wallet can send. It can only pay the recipient
  fixed in the burn.

## Use

```ts
const bridge = createCctpBridge(loadBridgeConfig("testnet"))
const quote = await bridge.quote(10_000_000n) // recipient gets at least 10 USDC
const { transaction, eventAccount } = await bridge.buildBurn({
	sender,
	baseRecipient,
	quote,
})
// wallet signs `transaction`, then transaction.partialSign(eventAccount), then send
const status = await bridge.status({
	burnSignature,
	sender,
	baseRecipient,
	burnMinor: quote.burnMinor,
	receiveMinor: quote.receiveMinor,
})
```

Amounts are 6-decimal USDC (not FlexiPay's 7). The adapter must store the quote,
partner address and burn signature with the payment, never credit one signature
twice, and pay out only on `delivered`.

## Cost and time (read from Circle, 27 Dec 2026)

|                            |                                                               |
| -------------------------- | ------------------------------------------------------------- |
| Fast Transfer protocol fee | about 1 basis point (queried per quote)                       |
| Forwarding fee             | about $0.055 (queried per quote)                              |
| SOL from the sender        | network fee + about 0.0041 SOL rent, reclaimable after 5 days |
| Time                       | about 8 s on devnet; quoted as 30 s                           |

## Testnet run

`node --env-file=<.env.local> packages/bridge-cctp/scripts/devnet-transfer.ts`
