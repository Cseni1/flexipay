# Payout coverage (updated 30 December 2026)

Which countries each partner can pay out to. Only partner-confirmed facts, with the source.
A corridor is "live" only after an end-to-end test passes (see ARCHITECTURE.md). This file is
coverage on paper, not a promise.

Tazapay was removed on 30 December 2026 (CCR-54). The wide country coverage it gave is gone.

## Configured partner adapters (`config/providers.json`, sandbox)

| Partner   | Countries configured | In corridors today                                    |
| --------- | -------------------- | ----------------------------------------------------- |
| BlindPay  | AR BR CO MX          | from USD: AR BR CO MX                                 |
| Due       | BR CO IN MX NG PH    | from USD: BR CO IN MX NG PH; from GBP: BR IN MX NG PH |
| Ripio     | AR BR CO MX          | none yet                                              |
| Etherfuse | MX                   | none yet                                              |
| Zynta     | KE NG                | none yet                                              |

Being configured does not mean a payout has passed end to end (see CCR-50 and CCR-53 in
`CONTRACT_CHANGES.md`). US to US, US to PH, US to ZA and GB to PH also have simulated rails.

## BlindPay (docs, not tested)
Source: blindpay.com/docs/kb/supported-countries, read 6 Nov 2026. Every country is supported
except the Prohibited tier: AF BY CF CG CD CU GN IR IQ KP LY ML MM NG PS QA RU SO SS SD UA VE YE. Rails named in its docs: ACH, wire, RTP (US),
Pix (Brazil), SPEI (Mexico), ACH via Bitso (Colombia), Transfers via Bitso (Argentina), SEPA, SWIFT.
Confirm a country's tier with support@blindpay.com before launching there.

## Zynta (sandbox API, partly tested 6 Nov 2026)
Quote tested and working: USDC on Base to NGN and KES. Solana and tGBP are refused (Zynta says
Solana is coming). Listed in docs, not tested: GHS, ZAR, UGX, TZS, USD, EUR, GBP (FPS), BRL, TRY.
