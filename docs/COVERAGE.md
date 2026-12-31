# Payout coverage (updated 30 December 2026)

Which countries each partner can pay out to. Only partner-confirmed facts, with
the source. A corridor is "live" only after an end-to-end test passes (see
ARCHITECTURE.md). This file is coverage on paper, not a promise.

Tazapay was removed on 30 December 2026 (CCR-54). The wide country coverage it
gave is gone.

## Configured partner adapters (`config/providers.json`, sandbox)

| Partner   | Countries configured      | In corridors today                   |
| --------- | ------------------------- | ------------------------------------ |
| BlindPay  | AR BR CO MX               | from USD: AR BR CO MX                |
| Due       | 50 countries (list below) | from USD and GBP (see the next part) |
| Ripio     | AR BR CO MX               | none yet                             |
| Etherfuse | MX                        | none yet                             |
| Zynta     | KE NG                     | none yet                             |

Being configured does not mean a payout has passed end to end (see CCR-50 and
CCR-53 in `CONTRACT_CHANGES.md`). US to US, US to PH, US to ZA and GB to PH also
have simulated rails.

## Due (sandbox API, tested 30 December 2026, CCR-55)

Every rail below returned a sandbox quote and accepted a test recipient and an
unfunded transfer on 30 December 2026. Corridors run from the US and the UK.
Source currencies: USDC (on Solana by default, or on Base with
`DUE_SOURCE_NETWORK=base`) and GBP/tGBP.

| Currency | Countries                                                      | To a bank account | To a mobile wallet |
| -------- | -------------------------------------------------------------- | ----------------- | ------------------ |
| EUR      | AT BE BG CY DE EE ES FI FR GR HR IE IT LT LU LV MT NL PT SI SK | sepa              |                    |
| GBP      | GB (from US)                                                   | fp                |                    |
| USD      | US (from GB)                                                   | ach               |                    |
| AED      | AE                                                             | mena_local        |                    |
| AUD      | AU                                                             | aud_local         |                    |
| BOB      | BO                                                             | bob_local         |                    |
| CAD      | CA                                                             | cad_eft           |                    |
| CLP      | CL                                                             | clp_local         |                    |
| COP      | CO                                                             | cop_local         |                    |
| DKK      | DK                                                             | dkk_local         |                    |
| DOP      | DO                                                             | dop_local         | dop_ewallet        |
| HKD      | HK                                                             | hkd_fps           |                    |
| IDR      | ID                                                             | idr_local         | idr_ewallet        |
| INR      | IN                                                             | inr_upi (UPI id)  |                    |
| MXN      | MX                                                             | spei              |                    |
| MYR      | MY                                                             | myr_local         |                    |
| NGN      | NG                                                             | ngn_local         |                    |
| NOK      | NO                                                             | nok_local         |                    |
| PHP      | PH                                                             | php_local         | php_ewallet        |
| SAR      | SA                                                             | sar_local         |                    |
| SLE      | SL                                                             |                   | sle_local          |
| THB      | TH                                                             | thb_local         |                    |
| TZS      | TZ                                                             |                   | tzs_local          |
| UGX      | UG                                                             |                   | ugx_local          |
| VND      | VN (companies only: Due refuses individuals)                   | vnd_local         |                    |
| XOF      | BF BJ CI SN                                                    |                   | xof_local          |
| ZMW      | ZM                                                             |                   | zmw_local          |

What the payer has to give:

- Wallets: the phone number, and the wallet provider's name (or Due's `fininst_`
  id) in `bankCode`. The name is checked when the payout runs, not at quote
  time.
- US, Australia, Canada and Malaysia: the recipient's address, with `state` as
  an ISO 3166-2 code (`US-CA`, or just `CA`). A spelled-out state name is
  refused.
- Colombia, Chile, Bolivia and the Dominican Republic need an ID number or ID
  type. The web form does not ask for these yet, so they work through the API
  only.
- Claim links cannot collect a bank code, so a claim payout that needs one fails
  at Due.

Sandbox end to end: GBP test pay-ins to NGN (bank) and PHP (GCash) on 30
December were accepted and then held in Due's `manual_review`; neither has
completed. USDC could not be funded: Due needs a sender wallet linked to the
account, and our API key may not link one (403).

Left off:

| Rail or country                             | Why                                                                   |
| ------------------------------------------- | --------------------------------------------------------------------- |
| Bangladesh, Pakistan, Nepal, Egypt, Morocco | Founder policy: legal limits on stablecoin payments. Kept off in code |
| brl_pix (Brazil)                            | Account lacks Due's Brazil endorsement                                |
| cop_breb (Colombia)                         | Needs a Bre-B key, which FlexiPay does not collect                    |
| krw_local (South Korea)                     | Bank recipient needs a phone number, not collected for banks          |
| try_fast (Turkey), Honduras                 | No recipient schema                                                   |
| China, Guatemala wallet                     | No withdrawal channel found                                           |
| Costa Rica, Guatemala, Jamaica, Japan       | Need fields FlexiPay does not collect for bank accounts               |
| SWIFT                                       | Not mapped                                                            |

## BlindPay (docs, not tested)

Source: blindpay.com/docs/kb/supported-countries, read 6 Nov 2026. Every country
is supported except the Prohibited tier: AF BY CF CG CD CU GN IR IQ KP LY ML MM
NG PS QA RU SO SS SD UA VE YE. Rails named in its docs: ACH, wire, RTP (US), Pix
(Brazil), SPEI (Mexico), ACH via Bitso (Colombia), Transfers via Bitso
(Argentina), SEPA, SWIFT. Confirm a country's tier with support@blindpay.com
before launching there.

## Zynta (sandbox API, partly tested 6 Nov 2026)

Quote tested and working: USDC on Base to NGN and KES. Solana and tGBP are
refused (Zynta says Solana is coming). Listed in docs, not tested: GHS, ZAR,
UGX, TZS, USD, EUR, GBP (FPS), BRL, TRY.
