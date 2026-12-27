import assert from "node:assert/strict";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { afterEach, describe, test } from "vitest";
import { ataFor, evaluateParsedTransfer } from "@flexipay/adapter-solana";
import type { DepositOrderProvider, ProviderLegState } from "@flexipay/domain";
import { assertLiveMoneyStartup } from "../src/live/startup.ts";
import { resumeSolanaRefund } from "../src/orchestrator/solana-refund.ts";
import { fundAndRun } from "../src/orchestrator/run.ts";
import { resetSolanaRuntimeConfigCache } from "../src/solana/runtime-config.ts";
import { setSolanaBlockhashForTests } from "../src/solana/split.ts";
import { setSolanaVerifyForTests } from "../src/solana/verify.ts";
import { auth, startTestServer } from "./helpers.ts";

const feeWallet = Keypair.generate().publicKey.toBase58();
const tgbpMint = Keypair.generate().publicKey.toBase58();
const depositAddress = Keypair.generate().publicKey.toBase58();
const sender = Keypair.generate().publicKey.toBase58();
const merchant = Keypair.generate().publicKey.toBase58();

const ENV = [
	"FP_FEE_WALLET",
	"FP_SOLANA_TGBP_MINT",
	"FP_SOLANA_TGBP_DECIMALS",
	"FP_API_URL",
] as const;

function setEnv(): void {
	process.env.FP_SETTLEMENT = "mock";
	process.env.FP_SOLANA_CLUSTER = "devnet";
	process.env.FP_SOLANA_TGBP_MINT = tgbpMint;
	process.env.FP_SOLANA_TGBP_DECIMALS = "6";
	process.env.FP_FEE_WALLET = feeWallet;
	process.env.FP_API_URL = "https://api.example.test";
	resetSolanaRuntimeConfigCache();
	setSolanaBlockhashForTests(async () => ({
		blockhash: Keypair.generate().publicKey.toBase58(),
		lastValidBlockHeight: 100,
	}));
}

afterEach(() => {
	for (const name of ENV) delete process.env[name];
	setSolanaVerifyForTests(null);
	setSolanaBlockhashForTests(null);
	resetSolanaRuntimeConfigCache();
});

type Api = Awaited<ReturnType<typeof startTestServer>>;

async function call(api: Api, key: string | null, path: string, body?: unknown) {
	const res = await fetch(`${api.base}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: key
			? auth(key, { "idempotency-key": `nc-${Math.random()}` })
			: { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { status: res.status, body: (await res.json()) as any };
}

/** Token transfers of an unsigned transaction: destination token account -> amount. */
function transfers(base64: string): Record<string, bigint> {
	const tx = Transaction.from(Buffer.from(base64, "base64"));
	const out: Record<string, bigint> = {};
	for (const ix of tx.instructions) {
		// SPL transferChecked: tag 12, then a u64 amount; keys[2] is the destination.
		if (ix.data[0] === 12) out[ix.keys[2]!.pubkey.toBase58()] = ix.data.readBigUInt64LE(1);
	}
	return out;
}

const ata = (owner: string) =>
	ataFor(new PublicKey(tgbpMint), new PublicKey(owner)).toBase58();

/** A verifier that records what the API expects on-chain and accepts it. */
function acceptTransfers(seen: any[]) {
	setSolanaVerifyForTests(async (_rpc, input) => {
		seen.push(input);
		return {
			ok: true,
			signature: input.signature,
			amountMinor: input.amountMinor,
			mint: input.mint,
			recipientOwner: input.recipientOwner,
			payer: sender,
			slot: 1,
			blockTime: Math.floor(Date.now() / 1000),
		};
	});
}

function depositPartner(api: Api) {
	const state: { orders: any[]; status: ProviderLegState["status"]; code?: "returned_to_wallet" } =
		{ orders: [], status: "processing" };
	const partner: DepositOrderProvider = {
		id: "tazapay_sandbox",
		capabilities: () => ({
			providerId: "tazapay_sandbox",
			countries: ["KE"],
			currencies: ["KES", "TGBP", "GBP"],
			endpointTypes: ["bank_account"],
			legKinds: ["convert", "payout"],
			limits: null,
			simulated: true,
		}),
		quote: async (req) => ({
			providerId: "tazapay_sandbox",
			amountOut: { amount: req.amountIn.amount, currency: req.outCurrency },
			fee: { amount: "0", currency: req.amountIn.currency },
			fxRate: req.amountIn.currency === req.outCurrency ? null : "1",
			estimatedTimeSeconds: 60,
			simulated: true,
		}),
		createDepositOrder: async (order) => {
			state.orders.push(order);
			return { externalRef: "order-1", depositAddress, expiresAtMs: Date.now() + 3_600_000 };
		},
		execute: async (leg) => {
			assert.equal(leg.kind, "convert", "a deposit-order payout is never executed");
			return { externalRef: "convert-record" };
		},
		status: async (externalRef) =>
			externalRef === "convert-record"
				? { status: "succeeded", externalRef }
				: {
						status: state.status,
						externalRef,
						...(state.code ? { error: { code: state.code, message: "returned" } } : {}),
					},
		reverse: async () => {
			throw new Error("not reversible");
		},
		health: async () => "up",
	};
	const original = api.runtime.getProvider.bind(api.runtime);
	api.runtime.getProvider = (id) => (id === partner.id ? partner : original(id));
	api.runtime.liveProviderIds = [partner.id];
	return { state, partner };
}

const quoteKe = {
	source: { type: "bank_account", currency: "GBP", country: "GB" },
	destination: {
		type: "bank_account",
		currency: "KES",
		country: "KE",
		recipientKind: "individual",
	},
	amount: { side: "send", value: { amount: "10000", currency: "GBP" } },
	policy: "cheapest",
	feeMode: "PayerPays",
};

async function directPayment(api: Api, key: string) {
	const rcp = await call(api, key, "/v1/recipients", {
		name: "Worker KE",
		kind: "individual",
		country: "KE",
	});
	const ep = await call(api, key, "/v1/endpoints", {
		recipientId: rcp.body.id,
		type: "bank_account",
		country: "KE",
		currency: "KES",
		network: null,
		details: { accountNumber: "1234567890", bankName: "Equity Bank", swiftCode: "EQBLKENA" },
		simulated: true,
	});
	const quote = await call(api, key, "/v1/quotes", quoteKe);
	assert.equal(quote.status, 201, JSON.stringify(quote.body));
	const payment = await call(api, key, "/v1/payments", {
		quoteId: quote.body.id,
		recipientId: rcp.body.id,
		endpointId: ep.body.id,
		delivery: "direct",
		profile: "one_off",
	});
	assert.equal(payment.status, 201, JSON.stringify(payment.body));
	const funded = await call(api, key, `/v1/payments/${payment.body.id}/fund`, {});
	assert.equal(funded.status, 200, JSON.stringify(funded.body));
	return { id: payment.body.id as string, quote: quote.body };
}

describe("non-custodial settlement", { timeout: 60_000 }, () => {
	test("mainnet needs a fee wallet and refuses any treasury", () => {
		const live = {
			FP_SOLANA_CLUSTER: "mainnet-beta",
			FP_LIVE_MONEY: "1",
			FP_INDIVIDUAL_MAX_PAYMENT_USD: "20",
			FP_INDIVIDUAL_MAX_24H_USD: "30",
			FP_INDIVIDUAL_MAX_30D_USD: "100",
		};
		assert.throws(() => assertLiveMoneyStartup(live), /FP_FEE_WALLET/);
		assert.throws(
			() => assertLiveMoneyStartup({ ...live, FP_FEE_WALLET: "not-an-address" }),
			/public address/,
		);
		for (const name of ["FP_SOLANA_SETTLE_TREASURY", "FP_SOLANA_SETTLE_TREASURY_SECRET"]) {
			assert.throws(
				() => assertLiveMoneyStartup({ ...live, FP_FEE_WALLET: feeWallet, [name]: "x" }),
				new RegExp(name),
			);
		}
		assert.doesNotThrow(() => assertLiveMoneyStartup({ ...live, FP_FEE_WALLET: feeWallet }));
	});

	test("direct route: one transaction pays the partner and the fee; only the partner refunds", async () => {
		setEnv();
		const api = await startTestServer();
		try {
			const { key } = await api.newOrg("NC direct");
			const { state, partner } = depositPartner(api);
			const { id, quote } = await directPayment(api, key);

			const before = await call(api, key, `/v1/payments/${id}/solana/intent`);
			assert.equal(before.status, 200, JSON.stringify(before.body));
			assert.equal(before.body.partnerDeposit, true);
			assert.equal(before.body.recipient, undefined);
			assert.equal(state.orders.length, 0);

			const built = await call(api, key, `/v1/payments/${id}/solana/transaction`, { payer: sender });
			assert.equal(built.status, 200, JSON.stringify(built.body));
			assert.equal(built.body.recipient, depositAddress);
			assert.equal(built.body.feeWallet, feeWallet);
			assert.equal(state.orders[0].refundAddress, sender);
			// 1% on top of the principal, from the quote's frozen fee.
			const principal = BigInt(built.body.amount);
			const fee = BigInt(built.body.feeAmount);
			assert.equal(fee, BigInt(quote.fees.flexiPayFee.amount) / 10n);
			assert.ok(fee > 0n && fee * 100n <= principal && principal < (fee + 1n) * 100n);
			assert.deepEqual(transfers(built.body.transaction), {
				[ata(depositAddress)]: principal,
				[ata(feeWallet)]: fee,
			});

			const other = await call(api, key, `/v1/payments/${id}/solana/transaction`, { payer: merchant });
			assert.equal(other.body.code, "wallet_mismatch");

			const seen: any[] = [];
			acceptTransfers(seen);
			const confirmed = await call(api, key, `/v1/payments/${id}/solana/confirm`, {
				signature: "5".repeat(64),
			});
			assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
			assert.equal(confirmed.body.paymentStatus, "processing");
			assert.equal(seen[0].recipientOwner, depositAddress);
			assert.deepEqual(seen[0].fee, { owner: feeWallet, amountMinor: fee });

			const adapters = {
				getProvider: api.runtime.getProvider,
				settlement: api.runtime.settlement,
				vaultPayer: api.runtime.vaultPayer,
				now: api.runtime.now,
				claimSealKey: api.runtime.claimSealKey,
				partnerProviderIds: new Set([partner.id]),
			};
			// Failed, but the partner still has the money: not refunded, no retry, nothing signed.
			state.status = "failed";
			await fundAndRun(api.db, id, adapters);
			let row = await api.db.payment.findUniqueOrThrow({ where: { id } });
			assert.equal(row.status, "refunding");
			state.code = "returned_to_wallet";
			await resumeSolanaRefund(api.db, id, adapters);
			row = await api.db.payment.findUniqueOrThrow({ where: { id } });
			assert.equal(row.status, "refunded");
			assert.equal(await api.db.solanaRefund.count({ where: { paymentId: id } }), 0);
			assert.equal(state.orders.length, 1);
		} finally {
			await api.stop();
		}
	});

	test("a partner without a deposit address is refused, not routed through a treasury", async () => {
		setEnv();
		const api = await startTestServer();
		try {
			const { key } = await api.newOrg("NC refuse");
			const { partner } = depositPartner(api);
			delete (partner as Partial<DepositOrderProvider>).createDepositOrder;
			const quote = await call(api, key, "/v1/quotes", quoteKe);
			assert.equal(quote.status, 422, JSON.stringify(quote.body));
			assert.match(JSON.stringify(quote.body), /deposit address/);
		} finally {
			await api.stop();
		}
	});

	test("till: the QR asks the API for a transaction carrying the fee", async () => {
		setEnv();
		const api = await startTestServer();
		try {
			const { key } = await api.newOrg("NC till");
			const request = await call(api, key, "/v1/payment-requests", {
				amount: "1000",
				merchantWallet: merchant,
			});
			assert.equal(request.status, 201, JSON.stringify(request.body));
			const url = decodeURIComponent(request.body.solanaPayUrl.slice("solana:".length));
			assert.equal(url, `https://api.example.test/v1/solana/pay/${request.body.id}`);

			const built = await call(api, null, `/v1/solana/pay/${request.body.id}`, { account: sender });
			assert.equal(built.status, 200, JSON.stringify(built.body));
			assert.deepEqual(transfers(built.body.transaction), {
				[ata(merchant)]: 10_000_000n,
				[ata(feeWallet)]: 100_000n,
			});
		} finally {
			await api.stop();
		}
	});

	test("verification fails when the fee transfer is missing or short", () => {
		const balance = (owner: string, amount: string) => ({
			mint: tgbpMint,
			owner,
			uiTokenAmount: { amount, decimals: 6 },
		});
		const check = (feeGain: string) =>
			evaluateParsedTransfer(
				{
					slot: 1,
					blockTime: 1,
					meta: {
						err: null,
						preTokenBalances: [balance(sender, "2000")],
						postTokenBalances: [balance(merchant, "1000"), balance(feeWallet, feeGain)],
					},
					transaction: { message: { accountKeys: [] } },
				} as never,
				{
					signature: "s",
					mint: tgbpMint,
					recipientOwner: merchant,
					amountMinor: 1000n,
					usdcDecimals: 6,
					fee: { owner: feeWallet, amountMinor: 10n },
				},
			);
		assert.equal(check("10").ok, true);
		const short = check("9");
		assert.equal(short.ok, false);
		assert.equal(!short.ok && short.reason, "fee_missing");
	});
});
