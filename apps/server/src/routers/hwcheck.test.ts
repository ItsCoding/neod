import { createHost, createMockHwcheck } from "@neo/host";
import { CONFIRM_MESSAGE, type HwStartInput } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { HwcheckService } from "../hwcheck/service.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

// The hardware check router on the real service and the mock host's scripted check: what needs the critical confirmation, what is
// audited, and that the answers fit their output types.

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

async function setup(withService = true) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	let t = T0;
	const mock = createMockHwcheck(
		{ durationMs: 3000, toolsMissing: false },
		() => t,
	);
	const calls: string[] = [];
	let go = () => {};
	const gate = new Promise<void>((resolve) => {
		go = resolve;
	});
	const hwcheck = new HwcheckService({
		db,
		clock: () => t,
		local: {
			call: async (op, args) => {
				calls.push(op);
				return mock.call(op as never, args) as never;
			},
		},
		localFacts: async () => ({
			memoryAvailableBytes: 8 * 1024 ** 3,
			diskFreeBytes: 100 * 1024 ** 3,
		}),
		pollMs: 1000,
		// a check does not move on until the test lets it (`go`), so a running check can be looked at
		sleep: async (ms) => {
			await gate;
			t += ms;
		},
	});
	const csrf = createCsrf(db, T0);
	const ctx = {
		deps: {
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			config: {
				origins: [],
				features: ["settings"],
				version: "1",
				cookieSecure: "false",
			},
		},
		csrf,
		metrics: {},
		services: withService ? { hwcheck } : {},
		session,
		ip: "127.0.0.1",
		origin: "https://192.168.1.10",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: undefined,
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(db, () => T0),
		userAgent: undefined,
		csrfHeader: csrf.token(session.id),
		secureCookie: false,
		requireHttp: () => {},
		setCookie: () => {},
	} as unknown as Context;
	cleanup.push(() => db.$client.close());
	return {
		db,
		calls,
		hwcheck,
		go: () => go(),
		caller: appRouter.createCaller(ctx),
		confirm: () => auth.confirm(session, PASSWORD, undefined, "10.0.0.5"),
		rows: () => db.select().from(audit).all(),
	};
}

const INPUT: HwStartInput = {
	box: "local",
	parts: ["memory", "disk", "cpu"],
	disk: "quick",
	installPackages: false,
};

describe("hwcheck router", () => {
	test("without the service it says so", async () => {
		const t = await setup(false);
		await expect(
			t.caller.hwcheck.prepare({
				box: "local",
				parts: ["cpu"],
				disk: "quick",
			}),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});

	test("prepare needs no confirmation and changes nothing", async () => {
		const t = await setup();
		const plan = await t.caller.hwcheck.prepare({
			box: "local",
			parts: ["memory", "disk"],
			disk: "full",
		});
		expect(plan.refusal).toBeNull();
		expect(plan.diskWriteBytes).toBeGreaterThan(0);
		expect(t.calls).toEqual(["hwcheck.status"]);
		expect(await t.caller.hwcheck.history()).toEqual([]);
	});

	test("start needs the critical confirmation, one confirmation lets one call through, and it is audited", async () => {
		const t = await setup();
		await expect(t.caller.hwcheck.start(INPUT)).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
		expect(t.calls).toEqual([]);
		await t.confirm();
		const run = await t.caller.hwcheck.start(INPUT);
		expect(run).toMatchObject({ box: "local", state: "running" });
		t.go();
		await t.hwcheck.ended("local");
		await expect(t.caller.hwcheck.start(INPUT)).rejects.toThrow(
			CONFIRM_MESSAGE,
		);
		const row = t.rows().find((r) => r.action === "hwcheck.start");
		expect(row?.target).toBe("This server");
		expect(row?.detail).toMatchObject({
			box: "local",
			parts: ["memory", "disk", "cpu"],
			disk: "quick",
			installPackages: false,
		});
	});

	test("status, history, get, compare and smartRead answer in their shapes", async () => {
		const t = await setup();
		await t.confirm();
		const a = await t.caller.hwcheck.start({ ...INPUT, parts: ["cpu"] });
		expect((await t.caller.hwcheck.status({ box: "local" }))?.state).toBe(
			"running",
		);
		t.go();
		await t.hwcheck.ended("local");
		expect(await t.caller.hwcheck.status({ box: "local" })).toBeNull();
		await t.confirm();
		const b = await t.caller.hwcheck.start({ ...INPUT, parts: ["cpu"] });
		t.go();
		await t.hwcheck.ended("local");
		const list = await t.caller.hwcheck.history({ box: "local", limit: 5 });
		expect(list).toHaveLength(2);
		expect((await t.caller.hwcheck.get({ id: a.id })).state).toBe("succeeded");
		const cmp = await t.caller.hwcheck.compare({ a: a.id, b: b.id });
		expect(cmp.rows.map((r) => r.key)).toContain("cpu.single");
		const drives = await t.caller.hwcheck.smartRead({ box: "local" });
		expect(drives[0]?.kind).toBe("nvme");
	});

	test("cancel is audited; with nothing running it is NOT_FOUND", async () => {
		const t = await setup();
		await expect(
			t.caller.hwcheck.cancel({ box: "local" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await t.confirm();
		await t.caller.hwcheck.start(INPUT);
		await t.caller.hwcheck.cancel({ box: "local" });
		t.go();
		await t.hwcheck.ended("local");
		expect(t.rows().map((r) => r.action)).toContain("hwcheck.cancel");
		expect((await t.caller.hwcheck.history())[0]?.state).toBe("cancelled");
	});

	test("wrong input is refused before the service sees it", async () => {
		const t = await setup();
		await expect(
			t.caller.hwcheck.prepare({
				box: "local",
				parts: ["cpu", "cpu"],
				disk: "quick",
			}),
		).rejects.toThrow();
		await expect(
			t.caller.hwcheck.prepare({
				box: "local; rm -rf /",
				parts: ["cpu"],
				disk: "quick",
			} as never),
		).rejects.toThrow();
		await expect(
			t.caller.hwcheck.get({ id: "../../etc/passwd" }),
		).rejects.toThrow();
	});
});
