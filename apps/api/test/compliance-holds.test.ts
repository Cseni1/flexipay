import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, describe, test } from "vitest";
import { Keypair } from "@solana/web3.js";
import type { ProviderAdapter } from "@flexipay/domain";
import { createMemoryMailer } from "../src/auth/mailer.ts";
import { setAlertMailerForTests } from "../src/compliance/audit.ts";
import { checkHold, readHoldRules } from "../src/compliance/holds.ts";
import { resetSolanaRuntimeConfigCache } from "../src/solana/runtime-config.ts";
import {
	setSolanaRefundRpcForTests,
	type SolanaRefundRpc,
} from "../src/solana/treasury-refund.ts";
import { setSolanaVerifyForTests } from "../src/solana/verify.ts";
import { auth, startTestServer, type TestServer as Api } from "./helpers.ts";

const treasury = Keypair.generate();
let payer = Keypair.generate().publicKey.toBase58();
const tgbpMint = Keypair.generate().publicKey.toBase58();
const usdcMint = Keypair.generate().publicKey.toBase58();

let api: Api;
let operatorKey: string;
const mail = createMemoryMailer();

beforeAll(async () => {
	api = await startTestServer({ apiRateLimit: false });
	stubPartner(api);
	const operator = await api.newOrg("Operator");
	operatorKey = operator.key;
	process.env.FP_OPERATOR_ORG_IDS = operator.orgId;
});
afterAll(async () => {
	delete process.env.FP_OPERATOR_ORG_IDS;
	await api.stop();
});
afterEach(() => {
	for (const name of [
		"FP_LIMIT_PER_PAYMENT_USD",
		"FP_NEW_WALLET_AMOUNT_USD",
		"FP_COMPLIANCE_ALERT_EMAIL",
		"FP_SOLANA_SETTLE_TREASURY",
		"FP_SOLANA_SETTLE_TREASURY_SECRET",
		"FP_SOLANA_TGBP_MINT",
		"FP_SOLANA_TGBP_DECIMALS",
	])
		delete process.env[name];
	setSolanaVerifyForTests(null);
	setSolanaRefundRpcForTests(null);
	setAlertMailerForTests(null);
	resetSolanaRuntimeConfigCache();
});

function setEnv(): void {
	process.env.FP_SETTLEMENT = "mock";
	process.env.FP_SOLANA_CLUSTER = "devnet";
	process.env.FP_SOLANA_USDC_MINT = usdcMint;
	process.env.FP_SOLANA_USDC_DECIMALS = "6";
	process.env.FP_SOLANA_TGBP_MINT = tgbpMint;
	process.env.FP_SOLANA_TGBP_DECIMALS = "6";
	process.env.FP_SOLANA_SETTLE_TREASURY = treasury.publicKey.toBase58();
	process.env.FP_SOLANA_SETTLE_TREASURY_SECRET = JSON.stringify([
		...treasury.secretKey,
	]);
	delete process.env.FP_SOLANA_PUBLIC_RPC_URL;
	resetSolanaRuntimeConfigCache();
}


function fakeRefundRpc(
	opts: {
		failFirstSend?: boolean;
		confirmOnSecondSend?: boolean;
	} = {},
) {
	let landed = false;
	let height = 1;
	let sendAttempts = 0;
	const sent: Buffer[] = [];
	const rpc: SolanaRefundRpc = {
		getLatestBlockhash: async () => ({
			blockhash: Keypair.generate().publicKey.toBase58(),
			lastValidBlockHeight: 100,
		}),
		getBlockHeight: async () => height,
		getSignatureStatuses: async (signatures) => ({
			value: signatures.map(() =>
				landed
					? { confirmationStatus: "confirmed" as const, err: null }
					: null,
			),
		}),
		sendRawTransaction: async (raw) => {
			sendAttempts += 1;
			if (opts.failFirstSend && sendAttempts === 1) {
				throw new Error("mock RPC send unavailable");
			}
			sent.push(Buffer.from(raw));
			if (opts.confirmOnSecondSend && sendAttempts === 1) {
				return "pending-signature";
			}
			landed = true;
			return "mock-signature";
		},
	};
	return {
		rpc,
		sent,
		get sendAttempts() {
			return sendAttempts;
		},
		set blockHeight(value: number) {
			height = value;
		},
	};
}

/** A partner whose legs all succeed. */
function stubPartner(server: Api): void {
	const stub: ProviderAdapter = {
		id: "due_sandbox",
		capabilities: () => ({
			providerId: "due_sandbox",
			countries: ["NG"],
			currencies: ["NGN", "TGBP", "GBP"],
			endpointTypes: ["bank_account"],
			legKinds: ["convert", "payout"],
			limits: null,
			simulated: true,
		}),
		quote: async (req) => ({
			providerId: "due_sandbox",
			amountIn: req.amountIn,
			amountOut: { amount: req.amountIn.amount, currency: req.outCurrency },
			fee: { amount: "0", currency: req.amountIn.currency },
			fxRate: null,
			estimatedTimeSeconds: 60,
			simulated: true,
		}),
		execute: async (leg) => ({ externalRef: `stub:${leg.legId}` }),
		status: async (externalRef) => ({ status: "succeeded" as const, externalRef }),
		reverse: async (externalRef) => ({ externalRef: `reversed:${externalRef}` }),
		health: async () => "up" as const,
	};
	const original = server.runtime.getProvider.bind(server.runtime);
	server.runtime.getProvider = (id) => (id === "due_sandbox" ? stub : original(id));
	server.runtime.liveProviderIds = ["due_sandbox"];
}

async function json(res: Response): Promise<any> {
	const text = await res.text();
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

/** Direct GB→NG bank payment funded into solana_settle_wait. */
async function fundedDirectKe(api: Api, key: string) {
	const rcpRes = await fetch(`${api.base}/v1/recipients`, {
		method: "POST",
		headers: auth(key, { "idempotency-key": `r-rcp-${Math.random()}` }),
		body: JSON.stringify({
			name: "Worker NG",
			kind: "individual",
			country: "NG",
		}),
	});
	const rcp = (await json(rcpRes)) as { id: string };
	assert.equal(rcpRes.status, 201, JSON.stringify(rcp));

	const epRes = await fetch(`${api.base}/v1/endpoints`, {
		method: "POST",
		headers: auth(key, { "idempotency-key": `r-ep-${Math.random()}` }),
		body: JSON.stringify({
			recipientId: rcp.id,
			type: "bank_account",
			country: "NG",
			currency: "NGN",
			network: null,
			details: {
				accountNumber: "1234567890",
				bankName: "Equity Bank",
				swiftCode: "GTBINGLA",
			},
			simulated: true,
		}),
	});
	const ep = (await json(epRes)) as { id: string };
	assert.equal(epRes.status, 201, JSON.stringify(ep));

	const quoteRes = await fetch(`${api.base}/v1/quotes`, {
		method: "POST",
		headers: auth(key, { "idempotency-key": `r-quote-${Math.random()}` }),
		body: JSON.stringify({
			source: { type: "bank_account", currency: "GBP", country: "GB" },
			destination: {
				type: "bank_account",
				currency: "NGN",
				country: "NG",
				recipientKind: "individual",
			},
			amount: { side: "send", value: { amount: "10000", currency: "GBP" } },
			policy: "cheapest",
			feeMode: "PayerPays",
		}),
	});
	const quote = await json(quoteRes);
	assert.equal(quoteRes.status, 201, JSON.stringify(quote));
	assert.equal(
		quote.route.find((leg: { kind: string }) => leg.kind === "settle")?.rail,
		"solana_tgbp",
	);

	const payRes = await fetch(`${api.base}/v1/payments`, {
		method: "POST",
		headers: auth(key, { "idempotency-key": `r-pay-${Math.random()}` }),
		body: JSON.stringify({
			quoteId: quote.id,
			recipientId: rcp.id,
			endpointId: ep.id,
			delivery: "direct",
			profile: "one_off",
		}),
	});
	const payment = await json(payRes);
	assert.equal(payRes.status, 201, JSON.stringify(payment));

	const fundRes = await fetch(`${api.base}/v1/payments/${payment.id}/fund`, {
		method: "POST",
		headers: auth(key, { "idempotency-key": `r-fund-${Math.random()}` }),
		body: "{}",
	});
	const funded = await json(fundRes);
	assert.equal(fundRes.status, 200, JSON.stringify(funded));
	const settle = funded.legs.find((leg: { kind: string }) => leg.kind === "settle");
	assert.equal(settle.status, "processing");
	assert.equal(settle.releaseTxRef, null);
	return { payment: funded, settle };
}

function verifyTransfer(): void {
	setSolanaVerifyForTests(async (_rpc, input) => ({
		ok: true,
		signature: input.signature,
		amountMinor: input.amountMinor,
		mint: input.mint,
		recipientOwner: input.recipientOwner,
		payer,
		slot: 1,
		blockTime: Math.floor(Date.now() / 1000),
	}));
}

async function confirmFundedPayment(
	api: Api,
	key: string,
	paymentId: string,
	signature: string,
): Promise<Response> {
	const intentRes = await fetch(
		`${api.base}/v1/payments/${paymentId}/solana/intent`,
		{ headers: auth(key) },
	);
	assert.equal(intentRes.status, 200, await intentRes.text());
	return fetch(`${api.base}/v1/payments/${paymentId}/solana/confirm`, {
		method: "POST",
		headers: auth(key, {
			"idempotency-key": `r-confirm-${Math.random()}`,
		}),
		body: JSON.stringify({ signature }),
	});
}

async function call(path: string, key: string, body?: unknown) {
	const res = await fetch(`${api.base}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: auth(key),
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return { status: res.status, body: (await res.json()) as any };
}

/** US bank to PH bank by claim link; amount in US cents. */
async function pay(key: string, value: string, country = "PH") {
	const rcp = await call("/v1/recipients", key, {
		name: "Ana Cruz",
		kind: "individual",
		country,
	});
	assert.equal(rcp.status, 201, JSON.stringify(rcp.body));
	const q = await call("/v1/quotes", key, {
		source: { type: "bank_account", currency: "USD", country: "US" },
		destination: {
			type: "bank_account",
			currency: "PHP",
			country: "PH",
			recipientKind: "individual",
		},
		amount: { side: "send", value: { amount: value, currency: "USD" } },
		feeMode: "PayerPays",
	});
	assert.equal(q.status, 201, JSON.stringify(q.body));
	return call("/v1/payments", key, {
		quoteId: q.body.id,
		recipientId: rcp.body.id,
		delivery: "claim_link",
		profile: "one_off",
	});
}

const fund = (key: string, id: string) => call(`/v1/payments/${id}/fund`, key, {});
const decide = (id: string, action: "release" | "refuse", key = operatorKey) =>
	call(`/v1/ops/compliance/holds/${id}/${action}`, key, {});
const holdOf = (paymentId: string) =>
	api.db.complianceHold.findUnique({ where: { paymentId } });

describe("rule settings", () => {
	test("defaults, off switches and bad values", () => {
		const rules = readHoldRules([], {});
		assert.deepEqual(rules.structuring, { count: 3, percent: 90, windowHours: 72 });
		assert.deepEqual(rules.newWallet, { days: 7, amountCents: 200_000n });
		assert.ok(rules.blockCountries.has("IR"));
		assert.ok(rules.holdCountries.has("VN"));
		const off = readHoldRules([], {
			FP_STRUCTURING_COUNT: "off",
			FP_NEW_WALLET_DAYS: "off",
			FP_UNSUPPORTED_COUNTRY_HOLD: "off",
		});
		assert.equal(off.structuring, null);
		assert.equal(off.newWallet, null);
		assert.equal(off.supportedCountries, null);
		assert.throws(() => readHoldRules([], { FP_NEW_WALLET_AMOUNT_USD: "lots" }));
		assert.throws(() => readHoldRules([], { FP_HOLD_COUNTRIES: "Kenya" }));
	});
});

describe("structuring", () => {
	test("the third near-limit payment is held, emailed once, and cannot move money", async () => {
		process.env.FP_LIMIT_PER_PAYMENT_USD = "100";
		process.env.FP_COMPLIANCE_ALERT_EMAIL = "owner@example.com";
		setAlertMailerForTests(mail);
		const { key } = await api.newOrg();
		const first = await pay(key, "9500");
		assert.equal((await pay(key, "5000")).status, 201);
		assert.equal((await pay(key, "9500")).status, 201);
		assert.equal(mail.outbox.length, 0);
		const third = await pay(key, "9000");
		assert.equal(third.status, 201, JSON.stringify(third.body));
		assert.deepEqual((await holdOf(third.body.id))?.reasons, ["structuring"]);
		assert.equal(mail.outbox.length, 1);

		const refused = await fund(key, third.body.id);
		assert.equal(refused.status, 409);
		assert.equal(refused.body.code, "payment_held");
		// An earlier one that was never funded is caught when it tries.
		assert.equal((await fund(key, first.body.id)).body.code, "payment_held");
		const row = await api.db.payment.findUniqueOrThrow({
			where: { id: third.body.id },
		});
		assert.equal(row.status, "awaiting_funding");

		const list = await call("/v1/ops/compliance", operatorKey);
		assert.ok(list.body.holds.some((h: any) => h.paymentId === third.body.id));

		assert.equal((await decide(third.body.id, "release", key)).status, 404);
		const released = await decide(third.body.id, "release");
		assert.equal(released.status, 200, JSON.stringify(released.body));
		assert.equal((await decide(third.body.id, "release")).status, 409);
		const funded = await fund(key, third.body.id);
		assert.equal(funded.status, 200, JSON.stringify(funded.body));

		const ended = await decide(first.body.id, "refuse");
		assert.equal(ended.status, 200, JSON.stringify(ended.body));
		assert.equal(ended.body.paymentStatus, "cancelled");
		assert.equal((await fund(key, first.body.id)).status, 409);
	});
});

describe("country rule", () => {
	test("call-for-action is blocked; monitored and unsupported countries are held", async () => {
		const { key, orgId } = await api.newOrg();
		const blocked = await pay(key, "5000", "IR");
		assert.equal(blocked.status, 422, JSON.stringify(blocked.body));
		assert.equal(blocked.body.code, "country_blocked");
		assert.equal(await api.db.payment.count({ where: { organizationId: orgId } }), 0);

		const monitored = await pay(key, "5000", "VN");
		assert.deepEqual((await holdOf(monitored.body.id))?.reasons, ["country_high_risk:VN"]);
		const unsupported = await pay(key, "5000", "JP");
		assert.deepEqual((await holdOf(unsupported.body.id))?.reasons, [
			"country_unsupported:JP",
		]);
		assert.equal((await fund(key, unsupported.body.id)).body.code, "payment_held");
		const supported = await pay(key, "5000", "PH");
		assert.equal(await holdOf(supported.body.id), null);
	});
});

describe("new wallet, large amount", () => {
	test("a new wallet is held, an old one is not, and a release covers only that wallet", async () => {
		process.env.FP_NEW_WALLET_AMOUNT_USD = "50";
		const { key } = await api.newOrg();
		const created = await pay(key, "6000");
		const id = created.body.id as string;
		assert.equal(await holdOf(id), null);

		const old = Keypair.generate().publicKey.toBase58();
		await api.db.walletSeen.create({
			data: { address: old, firstSeenAt: new Date(Date.now() - 8 * 86_400_000) },
		});
		assert.equal(await checkHold(api.db, id, { senderWallet: old }), null);

		const fresh = Keypair.generate().publicKey.toBase58();
		assert.equal(await checkHold(api.db, id, { senderWallet: fresh }), "held");
		assert.equal((await decide(id, "release")).status, 200);
		assert.equal(await checkHold(api.db, id, { senderWallet: fresh }), "released");
		const other = Keypair.generate().publicKey.toBase58();
		assert.equal(await checkHold(api.db, id, { senderWallet: other }), "held");
	});

	test("a small payment from a new wallet is not held", async () => {
		const { key } = await api.newOrg();
		const created = await pay(key, "6000");
		assert.equal(
			await checkHold(api.db, created.body.id, {
				senderWallet: Keypair.generate().publicKey.toBase58(),
			}),
			null,
		);
	});
});

describe("direct Solana payment from a new wallet", { timeout: 120_000 }, () => {
	async function receivedAndHeld(name: string) {
		setEnv();
		process.env.FP_NEW_WALLET_AMOUNT_USD = "50";
		payer = Keypair.generate().publicKey.toBase58();
		verifyTransfer();
		const { key } = await api.newOrg(name);
		const { payment } = await fundedDirectKe(api, key);
		const confirm = await confirmFundedPayment(
			api,
			key,
			payment.id,
			Keypair.generate().publicKey.toBase58(),
		);
		const body = await json(confirm);
		assert.equal(confirm.status, 200, JSON.stringify(body));
		assert.equal(body.paymentStatus, "processing");
		const payout = await api.db.leg.findFirstOrThrow({
			where: { paymentId: payment.id, kind: "payout" },
		});
		assert.equal(payout.status, "pending");
		assert.equal(payout.externalRef, null);
		return payment.id as string;
	}

	test("release pays it out", async () => {
		const id = await receivedAndHeld("Release");
		const res = await decide(id, "release");
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.paymentStatus, "paid");
	});

	test("refuse refunds the sender", async () => {
		const id = await receivedAndHeld("Refuse");
		const fake = fakeRefundRpc();
		setSolanaRefundRpcForTests(fake.rpc);
		const res = await decide(id, "refuse");
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.paymentStatus, "refunded");
		assert.equal(fake.sendAttempts, 1);
		const refund = await api.db.solanaRefund.findUniqueOrThrow({
			where: { paymentId: id },
		});
		assert.equal(refund.payer, payer);
	});
});
