import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type ProviderAdapter } from "@flexipay/domain";
import {
	BlindPayAdapter,
	DueAdapter,
	type FetchLike,
} from "@flexipay/adapters-live";
import { auth, startTestServer, type TestServer } from "./helpers.ts";

// CCR-35: operator partner status. The route must expose availability metadata only.

let s: TestServer;
let key: string;

const reply = (status: number, data: unknown) => ({
	status,
	text: async () => JSON.stringify(data),
});

const fakePartnerApi: FetchLike = async (url) => {
	const path = new URL(url).pathname;
	// CCR-50: Due channels (one BRL withdrawal channel is enough for health).
	if (path === "/v1/channels")
		return reply(200, [
			{
				rail: "brl_pix",
				currencyCode: "BRL",
				type: "withdrawal",
				railSettings: { schemas: ["bank_br_pix"] },
			},
		]);
	if (path.startsWith("/v1/instances/"))
		return reply(200, { type: "development" });
	return reply(500, { message: "unexpected partner call" });
};

beforeAll(async () => {
	s = await startTestServer();
	const { key: apiKey, orgId } = await s.newOrg("ops-partners");
	key = apiKey;
	process.env.FP_OPERATOR_ORG_IDS = orgId;
	const loaded = await loadConfig(
		resolve(fileURLToPath(new URL("../../../config", import.meta.url))),
	);
	if (!loaded.ok) throw new Error("config invalid");
	const blindpayRow = loaded.config.providers.find(
		(p) => p.id === "blindpay_sandbox",
	);
	const dueRow = loaded.config.providers.find((p) => p.id === "due_sandbox");
	if (!blindpayRow || !dueRow)
		throw new Error("partner rows missing");
	const blindpay = new BlindPayAdapter(blindpayRow, {
		apiKey: "bp_key_not_for_responses",
		instanceId: "in_ccr35",
		sandbox: null,
		liveApproved: false,
		fetch: fakePartnerApi,
	});
	const due = new DueAdapter(dueRow, {
		apiKey: "due_key_not_for_responses",
		accountId: "acct_not_for_responses",
		liveApproved: false,
		fetch: fakePartnerApi,
	});
	const adapters = new Map<string, ProviderAdapter>([
		["blindpay_sandbox", blindpay],
		["due_sandbox", due],
	]);
	const original = s.runtime.getProvider;
	s.runtime.getProvider = (id) => adapters.get(id) ?? original(id);
	s.runtime.liveProviderIds = [
		"blindpay_sandbox",
		"due_sandbox",
	];
}, 120_000);

afterAll(async () => {
	delete process.env.FP_OPERATOR_ORG_IDS;
	await s?.stop();
});

describe("GET /v1/ops/partners", () => {
	it("requires an API key", async () => {
		expect((await fetch(`${s.base}/v1/ops/partners`)).status).toBe(401);
		expect(
			(
				await fetch(`${s.base}/v1/ops/partners`, {
					headers: { authorization: "Bearer nope" },
				})
			).status,
		).toBe(401);
	});

	it("is 404 for a customer org that is not an operator (partner status stays private)", async () => {
		const { key: customerKey } = await s.newOrg("ordinary-customer");
		const r = await fetch(`${s.base}/v1/ops/partners`, { headers: auth(customerKey) });
		expect(r.status).toBe(404);
		expect(await r.text()).not.toContain("due_sandbox");
	});

	it("returns partner mode, health, BlindPay instance type and Due", async () => {
		const r = await fetch(`${s.base}/v1/ops/partners`, {
			headers: auth(key),
		});
		expect(r.status).toBe(200);
		const body = (await r.json()) as {
			partners: Array<Record<string, unknown>>;
		};
		expect(body.partners).toHaveLength(2);
		const blindpay = body.partners.find((p) => p.id === "blindpay_sandbox");
		expect(blindpay).toEqual({
			id: "blindpay_sandbox",
			label: "BlindPay",
			mode: "sandbox",
			health: "up",
			instanceType: "development",
		});
		expect(body.partners.find((p) => p.id === "due_sandbox")).toEqual({
			id: "due_sandbox",
			label: "Due",
			mode: "sandbox",
			health: "up",
		});
		const text = JSON.stringify(body);
		for (const secret of [
			"bp_key_not_for_responses",
			"due_key_not_for_responses",
			"acct_not_for_responses",
		])
			expect(text).not.toContain(secret);
	});
});