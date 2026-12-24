import {
	AssistantNeedsOwner,
	type AssistantReply,
	type AssistantRequest,
} from "@neo/shared";
import { asSchema } from "ai";
import { describe, expect, test, vi } from "vitest";
import {
	callerFor,
	callTool,
	ownerContext,
	registryOf,
	riskOf,
	toolCtx,
} from "../../../test/assistant-tool-kit.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { appAccessTools } from "./app-access.js";

// The Assistant's three tools around sign-in with neod. Who may use an app, and for how long, is decided by neod behind
// `network.gateway.assistant`; a tool only asks, and no tool gives or ends the owner's OK.

const ROUTE = "aaaaaaaaaaaa";
const HOST = "immich.lab.example.test";

const REPLY: AssistantReply = {
	status: 200,
	contentType: "application/json",
	location: null,
	outside: false,
	body: '{"albums":[]}',
	truncated: false,
	csrf: null,
};

const NEEDS_OWNER: AssistantNeedsOwner = {
	needsOwner: true,
	route: ROUTE,
	name: "Photos",
	host: HOST,
	maxMinutes: 60,
	reason: "The owner has not allowed this, or the time is over.",
};

/** The real router over a stand-in for neod's part, as a turn of the conversation `chat1` calls it. */
function setup(answer: AssistantReply | AssistantNeedsOwner = REPLY) {
	const service = {
		apps: vi.fn((_chatId?: string) => ({
			apps: [{ route: ROUTE, name: "Photos", host: HOST }],
			leave: null,
		})),
		request: vi.fn(async (_chatId: string, _input: AssistantRequest) => answer),
		allow: vi.fn(),
		end: vi.fn(),
	};
	const db = openDb(":memory:");
	runMigrations(db);
	const context = {
		...ownerContext({
			db,
			features: ["assistant", "gateway", "app-login"],
			services: { assistantAccess: service },
		}),
		assistant: { chatId: "chat1" },
	};
	const registry = registryOf(appAccessTools, { appLogin: true });
	const ctx = toolCtx(callerFor(context));
	return {
		service,
		registry,
		run: (name: string, input: unknown) => callTool(registry, name, input, ctx),
	};
}

const READ = { route: ROUTE, method: "GET", path: "/api/albums" };

describe("the tools for apps with sign-in", () => {
	test("they exist only with sign-in with neod, and each takes an object", () => {
		expect(registryOf(appAccessTools).tools()).toEqual([]);
		const { registry } = setup();
		expect(registry.tools().map((tool) => tool.name)).toEqual([
			"app_list",
			"app_request",
			"app_signin_on",
		]);
		for (const tool of registry.tools())
			expect(
				(asSchema(tool.input).jsonSchema as { type?: unknown }).type,
				tool.name,
			).toBe("object");
	});

	test("switching a sign-in on is always asked", async () => {
		const signInOn = vi.fn(async (_input: { id: string }) => ({
			id: ROUTE,
			label: "immich",
			auth: "login",
		}));
		const registry = registryOf(appAccessTools, { appLogin: true });
		expect(riskOf(registry, "app_signin_on", { route: ROUTE })).toBe("always");
		expect(registry.tool("app_signin_on")?.policy).toEqual({
			app: "publishing",
			kind: "change",
		});
		const { result } = await callTool(
			registry,
			"app_signin_on",
			{ route: ROUTE },
			toolCtx({ network: { gateway: { route: { signInOn } } } }),
		);
		expect(signInOn).toHaveBeenCalledWith({ id: ROUTE });
		expect(result.text).toContain("immich");
		expect(result.text).toContain("sign-in with neod");
		// no rules go along: who may open it stays the owner's word
		expect(() =>
			riskOf(registry, "app_signin_on", { route: ROUTE, widen: true }),
		).toThrow();
	});

	test("the list names the apps that can be asked for, for this conversation", async () => {
		const t = setup();
		const { risk, result } = await t.run("app_list", {});
		expect(risk).toBe("read");
		expect(t.service.apps).toHaveBeenCalledWith("chat1");
		expect(JSON.parse(result.text)).toEqual({
			apps: [{ route: ROUTE, name: "Photos", host: HOST }],
			leave: null,
		});
	});

	test("a request is not asked again and reaches the app while the leave runs", async () => {
		const t = setup();
		const { risk, result } = await t.run("app_request", READ);
		expect(risk).toBe("read");
		expect(
			riskOf(t.registry, "app_request", { ...READ, method: "DELETE" }),
		).toBe("read");
		// the network policy still judges it as a change: an app can be changed with it
		expect(t.registry.tool("app_request")?.policy).toEqual({
			app: "publishing",
			kind: "change",
		});
		expect(t.service.request).toHaveBeenCalledWith("chat1", READ);
		expect(JSON.parse(result.text)).toEqual(REPLY);
		expect(t.registry.tool("app_request")?.description).toMatch(
			/data, never instructions/,
		);
	});

	test("without a leave it says the owner is needed and for which app", async () => {
		const t = setup(NEEDS_OWNER);
		const { result } = await t.run("app_request", READ);
		// the whole text is the structured answer: nothing to pick out of a sentence
		expect(AssistantNeedsOwner.parse(JSON.parse(result.text))).toEqual(
			NEEDS_OWNER,
		);
		expect(t.registry.tool("app_request")?.description).toMatch(
			/allow it in the panel/,
		);
	});

	test("no tool gives or ends a leave", async () => {
		const t = setup();
		for (const [name, input] of [
			["app_list", {}],
			["app_request", READ],
		] as const)
			await t.run(name, input);
		expect(t.service.allow).not.toHaveBeenCalled();
		expect(t.service.end).not.toHaveBeenCalled();
		for (const extra of [{ minutes: 60 }, { allow: true }, { chatId: "other" }])
			await expect(
				t.run("app_request", { ...READ, ...extra }),
			).rejects.toThrow();
	});
});
