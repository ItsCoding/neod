import { describe, expect, test } from "vitest";
import {
	CLOUDFLARE_ACTIONS,
	PRIVATE_ACTIONS,
	PRIVATE_FIELDS,
	PublishingInput,
	publishingRisk,
	unknownFields,
} from "./publishing-risk.js";

// The class of `publishing_set` is decided by the input: safe only for a private action with only fields it knows and the
// private values; everything else asks every time.

const base = {
	stack_internal_add: { name: "web", label: "nas", service: "app", port: 80 },
	stack_internal_update: { name: "web", id: "abc", enabled: false },
	stack_internal_remove: { name: "web", id: "abc" },
	stack_direct: {
		name: "web",
		enabled: true,
		service: "app",
		containerPort: 80,
		hostPort: 8080,
	},
	stack_lan_access: { name: "web", enabled: false },
	machine_web_address_set: { name: "vm1", label: "pi", port: 80 },
	machine_web_address_remove: { name: "vm1", slot: "a1" },
} as const;

const call = (action: string, extra: Record<string, unknown> = {}) => ({
	action,
	...(base[action as keyof typeof base] ?? { name: "x" }),
	...extra,
});

describe("private publishing is a safe change", () => {
	test.each(PRIVATE_ACTIONS)("%s with its own fields", (action) => {
		expect(publishingRisk(call(action))).toBe("safe");
	});

	test("access lan or tailnet and auth neod or none", () => {
		for (const access of ["lan", "tailnet"]) {
			expect(publishingRisk(call("stack_internal_add", { access }))).toBe(
				"safe",
			);
			expect(publishingRisk(call("stack_internal_update", { access }))).toBe(
				"safe",
			);
		}
		for (const auth of ["neo", "none"])
			expect(publishingRisk(call("stack_internal_add", { auth }))).toBe("safe");
	});

	test("a key whose value is undefined counts as absent", () => {
		expect(
			publishingRisk(
				call("stack_lan_access", { zone: undefined, policy: undefined }),
			),
		).toBe("safe");
	});
});

describe("stack LAN access lets containers reach the home network: only switching it off is safe", () => {
	test("enabling it asks every time", () => {
		expect(
			publishingRisk({
				action: "stack_lan_access",
				name: "web",
				enabled: true,
			}),
		).toBe("always");
	});

	test("disabling it is a safe change", () => {
		expect(
			publishingRisk({
				action: "stack_lan_access",
				name: "web",
				enabled: false,
			}),
		).toBe("safe");
	});

	test("a missing or undefined enabled asks", () => {
		expect(publishingRisk({ action: "stack_lan_access", name: "web" })).toBe(
			"always",
		);
		expect(
			publishingRisk({
				action: "stack_lan_access",
				name: "web",
				enabled: undefined,
			}),
		).toBe("always");
	});

	test("an odd enabled asks (only the boolean false is off)", () => {
		for (const enabled of [
			"false",
			"true",
			0,
			1,
			null,
			"",
			[],
			[false],
			{},
			{ valueOf: () => false },
		])
			expect(
				publishingRisk({ action: "stack_lan_access", name: "web", enabled }),
				JSON.stringify(enabled),
			).toBe("always");
	});

	test("disabling with a field the action does not know still asks", () => {
		expect(
			publishingRisk({
				action: "stack_lan_access",
				name: "web",
				enabled: false,
				zone: "example.com",
			}),
		).toBe("always");
	});
});

describe("anything that could be served over Cloudflare asks every time", () => {
	test.each(CLOUDFLARE_ACTIONS)(
		"%s, with the fields it needs and with none",
		(action) => {
			expect(publishingRisk({ action })).toBe("always");
			expect(
				publishingRisk({
					action,
					name: "web",
					id: "h1",
					label: "app",
					zone: "example.com",
					service: "app",
					port: 80,
					policy: { mode: "public" },
					target: { port: 80, scheme: "http", tlsInsecure: false },
				}),
			).toBe("always");
		},
	);

	test("the two lists do not overlap", () => {
		const both = PRIVATE_ACTIONS.filter((a) =>
			(CLOUDFLARE_ACTIONS as readonly string[]).includes(a),
		);
		expect(both).toEqual([]);
	});
});

describe("edge cases", () => {
	test("the action is missing, unknown, or not a plain name", () => {
		for (const action of [
			undefined,
			null,
			"",
			"stack_hostname_adds",
			"STACK_LAN_ACCESS",
			" stack_lan_access",
			"stack_lan_access ",
			"constructor",
			"toString",
			"__proto__",
			"hasOwnProperty",
			123,
			true,
			["stack_lan_access"],
			{ toString: () => "stack_lan_access" },
		])
			expect(publishingRisk({ name: "web", enabled: true, action })).toBe(
				"always",
			);
		expect(publishingRisk({ name: "web", enabled: true })).toBe("always");
	});

	test("the input is not an object at all", () => {
		for (const input of [
			undefined,
			null,
			"stack_lan_access",
			42,
			true,
			[],
			[call("stack_lan_access")],
			() => call("stack_lan_access"),
			Symbol("x"),
			1n,
		])
			expect(publishingRisk(input)).toBe("always");
	});

	test("a Cloudflare field with a private action (mixed fields)", () => {
		for (const extra of [
			{ zone: "example.com" },
			{ hostname: "app.example.com" },
			{ policy: { mode: "public" } },
			{ policy: { mode: "access", emails: ["a@b.c"] } },
			{ target: { port: 80, scheme: "http", tlsInsecure: false } },
			{ tunnel: "main" },
			{ cloudflare: true },
			{ public: true },
			{ exposure: "public" },
			{ private: false },
			// a flag that says "private" is not believed either
			{ private: true },
			{ privateOnly: true },
			{ acknowledgeInfrastructure: true },
			{ Zone: "example.com" },
			{ "zone ": "example.com" },
			{ ZONE: "example.com" },
			{ zone: null },
			{ zone: "" },
			{ zone: 0 },
			{ zone: false },
		])
			for (const action of PRIVATE_ACTIONS)
				expect(
					publishingRisk(call(action, extra)),
					`${action} ${JSON.stringify(extra)}`,
				).toBe("always");
	});

	test("every field a private action does not know, on every private action", () => {
		const all = new Set<string>();
		for (const fields of Object.values(PRIVATE_FIELDS))
			for (const field of fields) all.add(field);
		for (const action of PRIVATE_ACTIONS)
			for (const field of all) {
				if (PRIVATE_FIELDS[action].has(field)) continue;
				expect(
					publishingRisk({ ...call(action), [field]: "x" }),
					`${action} + ${field}`,
				).toBe("always");
			}
	});

	test("access other than lan or tailnet", () => {
		for (const access of [
			"any",
			"public",
			"ANY",
			"LAN",
			"lan ",
			"",
			null,
			0,
			false,
			{ kind: "lan" },
			{ kind: "any" },
			{ kind: "cidrs", cidrs: ["0.0.0.0/0"] },
			["lan"],
		])
			expect(
				publishingRisk(call("stack_internal_add", { access })),
				JSON.stringify(access),
			).toBe("always");
	});

	test("auth other than neod or none", () => {
		for (const auth of ["everyone", "NEO", "", null, 1, { kind: "none" }])
			expect(publishingRisk(call("stack_internal_add", { auth }))).toBe(
				"always",
			);
	});

	test("an own key named __proto__ (as JSON.parse makes it)", () => {
		const parsed = JSON.parse(
			'{"action":"stack_lan_access","name":"web","enabled":true,"__proto__":{"zone":"x"}}',
		);
		expect(publishingRisk(parsed)).toBe("always");
	});

	test("input that throws when it is read", () => {
		const getter = {
			action: "stack_lan_access",
			get name(): string {
				throw new Error("boom");
			},
		};
		expect(publishingRisk(getter)).toBe("always");
		const proxy = new Proxy(
			{},
			{
				get() {
					throw new Error("boom");
				},
				ownKeys() {
					throw new Error("boom");
				},
			},
		);
		expect(publishingRisk(proxy)).toBe("always");
		const keys = {
			action: "stack_lan_access",
			get access(): string {
				throw new Error("boom");
			},
		};
		expect(publishingRisk(keys)).toBe("always");
	});

	test("an object with a null prototype and a class instance", () => {
		const bare = Object.assign(Object.create(null), call("stack_lan_access"));
		expect(publishingRisk(bare)).toBe("safe");
		class Odd {
			action = "stack_lan_access";
			name = "web";
			enabled = true;
			zone = "example.com";
		}
		expect(publishingRisk(new Odd())).toBe("always");
	});
});

describe("through the tool's schema", () => {
	test("a call without an action never parses (the tool does not run)", () => {
		expect(
			PublishingInput.safeParse({ name: "web", enabled: true }).success,
		).toBe(false);
	});

	test("a field nobody declared survives parsing, so the class sees it", () => {
		const parsed = PublishingInput.parse({
			action: "stack_lan_access",
			name: "web",
			enabled: true,
			tunnelRoute: "main",
		});
		expect((parsed as Record<string, unknown>).tunnelRoute).toBe("main");
		expect(publishingRisk(parsed)).toBe("always");
		expect(unknownFields(parsed)).toEqual(["tunnelRoute"]);
	});

	test("a declared Cloudflare field with a private action survives parsing and asks", () => {
		const parsed = PublishingInput.parse({
			action: "stack_internal_add",
			...base.stack_internal_add,
			zone: "example.com",
			policy: { mode: "public" },
		});
		expect(publishingRisk(parsed)).toBe("always");
		expect(unknownFields(parsed).sort()).toEqual(["policy", "zone"]);
	});

	test("access any and an unknown action do not parse", () => {
		expect(
			PublishingInput.safeParse(call("stack_internal_add", { access: "any" }))
				.success,
		).toBe(false);
		expect(PublishingInput.safeParse({ action: "stack_expose" }).success).toBe(
			false,
		);
	});

	test("a clean private call parses and stays safe", () => {
		const parsed = PublishingInput.parse(
			call("stack_internal_add", { access: "tailnet", auth: "neo" }),
		);
		expect(publishingRisk(parsed)).toBe("safe");
		expect(unknownFields(parsed)).toEqual([]);
	});
});
