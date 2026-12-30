/**
 * High-risk countries (ISO 3166-1 alpha-2) from the FATF statements of 30 October 2026, as
 * repeated in the HM Treasury advisory notice "High Risk Third Countries" (updated 11 November
 * 2026). Checked 30 December 2026. FATF usually updates in February, June and October: review
 * after each plenary. https://www.gov.uk/government/publications/money-laundering-advisory-notice-high-risk-third-countries--2
 */

/** FATF "high-risk jurisdictions subject to a call for action": payments are refused. */
export const FATF_CALL_FOR_ACTION = ["IR", "KP", "MM"]

/** FATF "jurisdictions under increased monitoring": payments are held for the owner. */
export const FATF_INCREASED_MONITORING = [
	"AO", // Angola
	"BA", // Bosnia and Herzegovina
	"BO", // Bolivia
	"CM", // Cameroon
	"HT", // Haiti
	"IQ", // Iraq
	"KE", // Kenya
	"KW", // Kuwait
	"LA", // Laos
	"LB", // Lebanon
	"NP", // Nepal
	"PG", // Papua New Guinea
	"SS", // South Sudan
	"SY", // Syria
	"VE", // Venezuela
	"VG", // British Virgin Islands
	"VN", // Vietnam
	"YE", // Yemen
]
