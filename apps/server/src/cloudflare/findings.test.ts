import type { HealthFinding } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { AppInfo, PolicyInfo } from "./access.js";
import type { DnsRecord } from "./dns.js";
import {
	clean,
	evaluate,
	type HealthInput,
	type Read,
	type RowFacts,
} from "./findings.js";
import { createGuard } from "./guard.js";
import { desiredIngress } from "./tunnel.js";

// The judgment alone, on plain data: what each code needs, and that odd or hostile input never makes it throw or pass.

const guard = createGuard({
	accountId: "acc",
	zoneId: "zone",
	base: "example.test",
	sub: "lab",
	tunnelId: "tun-1",
});
const TARGET = "tun-1.cfargotunnel.com";
const OTP = { id: "otp-id", name: "One-time PIN", type: "onetimepin" };
const ENTRA = { id: "entra-id", name: "Microsoft Entra ID", type: "azureAD" };

const blog: RowFacts = {
	id: "row-blog",
	hostname: "blog.example.test",
	kind: "stack",
	enabled: true,
	dnsState: "ok",
	policy: { mode: "access", emails: ["owner@example.test"] },
	accessAppId: "app-blog",
	lastCheck: null,
};
const docs: RowFacts = {
	...blog,
	id: "row-docs",
	hostname: "docs.example.test",
	policy: { mode: "public" },
	accessAppId: null,
};

const record = (name: string, over: Partial<DnsRecord> = {}): DnsRecord => ({
	id: `rec-${name}`,
	type: "CNAME",
	name,
	content: TARGET,
	proxied: true,
	comment: "neo:stack:x",
	...over,
});
const neoApp: AppInfo = {
	id: "app-blog",
	aud: "aud",
	name: "neo:blog.example.test",
	domain: "blog.example.test",
	type: "self_hosted",
	session_duration: "24h",
	allowed_idps: ["otp-id"],
	auto_redirect_to_identity: true,
};
const allow: PolicyInfo = {
	id: "pol",
	name: "neo allow",
	decision: "allow",
	include: [{ email: { email: "owner@example.test" } }],
};
const ok = <T>(value: T): Read<T> => ({ ok: true, value });

function healthy(over: Partial<HealthInput> = {}): HealthInput {
	const rows = [blog, docs];
	return {
		guard,
		tokenValid: true,
		tunnelId: "tun-1",
		caddyPort: 8444,
		rows,
		routed: rows.map((r) => r.hostname),
		teamDomain: "team.cloudflareaccess.com",
		sessionDuration: "24h",
		defaultIds: ["otp-id"],
		knownIdps: [OTP],
		dns: ok({
			byHost: new Map(
				rows.map((r) => [r.hostname, [record(r.hostname)]] as const),
			),
			tagged: rows.map((r) => record(r.hostname)),
		}),
		access: ok({
			apps: [neoApp],
			policies: new Map([["app-blog", [allow]]]),
		}),
		idps: ok([OTP, ENTRA]),
		tunnel: ok({
			state: "healthy" as const,
			connections: 4,
			version: null,
			since: null,
		}),
		ingress: ok(
			desiredIngress(
				rows.map((r) => r.hostname),
				8444,
			),
		),
		...over,
	};
}

const codes = (list: HealthFinding[]) => list.map((f) => f.code);
const withPolicies = (...policies: PolicyInfo[]) =>
	ok({
		apps: [neoApp],
		policies: new Map([["app-blog", policies]]),
	});

describe("evaluate", () => {
	test("a healthy setup has no finding", () => {
		expect(evaluate(healthy())).toEqual([]);
	});

	test("an invalid token is the only finding", () => {
		const list = evaluate(healthy({ tokenValid: false }));
		expect(codes(list)).toEqual(["token.invalid"]);
	});

	test("a read that failed is a finding, never a pass", () => {
		const list = evaluate(
			healthy({
				dns: { ok: false, why: "failed" },
				idps: { ok: false, why: "failed" },
			}),
		);
		expect(list.map((f) => f.id)).toEqual([
			"check.failed||dns",
			"check.failed||idps",
		]);
	});

	test("two reads that miss the same permission are told once, with the label of the permission", () => {
		const list = evaluate(
			healthy({
				tunnel: { ok: false, why: "scope", scope: "tunnel_edit" },
				ingress: { ok: false, why: "scope", scope: "tunnel_edit" },
			}),
		);
		expect(codes(list)).toEqual(["scope.missing"]);
		expect(list[0]?.message).toBe(
			'Cannot check the tunnel: the token lacks the permission "Account > Cloudflare Tunnel: Edit".',
		);
	});

	test("tunnel.degraded: one connection", () => {
		const list = evaluate(
			healthy({
				tunnel: ok({
					state: "degraded" as const,
					connections: 1,
					version: null,
					since: null,
				}),
			}),
		);
		expect(list).toMatchObject([{ code: "tunnel.degraded", severity: "warn" }]);
	});

	test("tunnel.down is a warning while no name is routed", () => {
		const down = ok({
			state: "inactive" as const,
			connections: 0,
			version: null,
			since: null,
		});
		expect(evaluate(healthy({ tunnel: down }))[0]).toMatchObject({
			severity: "error",
		});
		expect(
			evaluate(
				healthy({
					tunnel: down,
					rows: [],
					routed: [],
					dns: ok({ byHost: new Map(), tagged: [] }),
					ingress: ok(desiredIngress([], 8444)),
					access: ok({ apps: [], policies: new Map() }),
				}),
			),
		).toMatchObject([{ code: "tunnel.down", severity: "warn" }]);
	});

	test("idp.none-chosen: no provider at all says where to add one", () => {
		const list = evaluate(
			healthy({ defaultIds: null, idps: ok([]), knownIdps: null }),
		);
		const f = list.find((x) => x.code === "idp.none-chosen");
		expect(f?.message).toContain("no login methods yet");
		expect(f?.action).toContain("Cloudflare dashboard");
	});

	test("the lone One-time PIN of a fresh install counts as the default", () => {
		expect(evaluate(healthy({ defaultIds: null, idps: ok([OTP]) }))).toEqual(
			[],
		);
	});

	test("access.policy-too-open: a bypass decision, an e-mail domain, an unknown rule kind (fail closed)", () => {
		const cases: Array<[PolicyInfo, string]> = [
			[{ ...allow, decision: "bypass" }, 'decision is "bypass"'],
			[
				{ ...allow, include: [{ email_domain: { domain: "evil.test" } }] },
				"everybody at evil.test",
			],
			[
				{ ...allow, include: [{ some_new_rule: { x: 1 } }] },
				"a rule of kind some_new_rule",
			],
		];
		for (const [policy, words] of cases) {
			const f = evaluate(healthy({ access: withPolicies(policy) })).find(
				(x) => x.code === "access.policy-too-open",
			);
			expect(f?.severity).toBe("error");
			expect(f?.message).toContain(words);
		}
	});

	test("access.policy-too-open: junk where a rule should be does not throw", () => {
		const f = evaluate(
			healthy({
				access: withPolicies({
					...allow,
					include: [null, 7, "x", [], { email: null }] as unknown[],
				}),
			}),
		);
		expect(codes(f)).toContain("access.policy-too-open");
	});

	test("access.policy-drift: an address missing from the list is a difference, not an opening", () => {
		const list = evaluate(
			healthy({
				access: withPolicies({ ...allow, include: [] }),
			}),
		);
		expect(list.map((f) => f.code)).toEqual(["access.policy-drift"]);
		expect(list[0]?.message).toContain("e-mail addresses");
	});

	test("access.policy-drift: no allow policy at all", () => {
		const list = evaluate(healthy({ access: withPolicies() }));
		expect(list.map((f) => f.code)).toEqual(["access.policy-drift"]);
		expect(list[0]?.message).toContain("the allow policy");
	});

	test("access.policy-drift: the login methods and the redirect differ", () => {
		const list = evaluate(
			healthy({
				access: ok({
					apps: [
						{
							...neoApp,
							allowed_idps: ["otp-id", "entra-id"],
							auto_redirect_to_identity: false,
						},
					],
					policies: new Map([["app-blog", [allow]]]),
				}),
			}),
		);
		const f = list.find((x) => x.code === "access.policy-drift");
		expect(f?.message).toContain("login methods");
		expect(f?.message).toContain("automatic redirect");
		expect(f?.fix).toBe("repair-access");
	});

	test("access.foreign-app: two foreign applications are both named, the row is not 'missing'", () => {
		const list = evaluate(
			healthy({
				access: ok({
					apps: [
						{ ...neoApp, id: "x1", name: "Wiki", domain: "blog.example.test" },
						{ ...neoApp, id: "x2", name: "Other", domain: "BLOG.example.test" },
					],
					policies: new Map(),
				}),
			}),
		);
		expect(codes(list)).toEqual(["access.foreign-app", "access.foreign-app"]);
		expect(list.map((f) => f.id)).toEqual([
			"access.foreign-app|blog.example.test|x1",
			"access.foreign-app|blog.example.test|x2",
		]);
	});

	test("access.foreign-scope: a foreign application whose policy could not be read is an error (fail closed), a wildcard or a path alike", () => {
		for (const domain of ["blog.example.test/api", "*.example.test"]) {
			const list = evaluate(
				healthy({
					access: ok({
						apps: [neoApp, { ...neoApp, id: "x1", name: "Theirs", domain }],
						policies: new Map([["app-blog", [allow]]]),
					}),
				}),
			);
			const f = list.find((x) => x.code === "access.foreign-scope");
			expect(f?.severity).toBe("error");
			expect(f?.message).toContain("its policy could not be read");
		}
	});

	test("access.app-missing: neod's application exists but the row does not hold its id", () => {
		const list = evaluate(
			healthy({ rows: [{ ...blog, accessAppId: null }, docs] }),
		);
		expect(list).toMatchObject([
			{ code: "access.app-missing", fix: "reconcile-name" },
		]);
	});

	test("origin.unreachable: the error text is used, and a name that never was tested is fine", () => {
		const failed = {
			...docs,
			lastCheck: {
				ok: false,
				status: null,
				ms: null,
				error: "no answer in 10 s",
			},
		};
		const list = evaluate(healthy({ rows: [blog, failed] }));
		expect(list).toMatchObject([
			{ code: "origin.unreachable", hostnameId: "row-docs" },
		]);
		expect(list[0]?.message).toContain("no answer in 10 s");
	});

	test("row.recoverable only when the Access side could be judged", () => {
		const stuck = { ...docs, dnsState: "conflict" };
		expect(codes(evaluate(healthy({ rows: [blog, stuck] })))).toEqual([
			"row.recoverable",
		]);
		const stuckAccess = { ...blog, dnsState: "conflict" };
		const unknown = healthy({
			rows: [stuckAccess, docs],
			access: { ok: false, why: "scope", scope: "access_apps_edit" },
		});
		expect(codes(evaluate(unknown))).toEqual(["scope.missing"]);
	});

	test("no more than 300 findings, each within the limits of the schema", () => {
		const many = Array.from({ length: 400 }, (_, n) =>
			record(`o${n}.example.test`),
		);
		const list = evaluate(
			healthy({ dns: ok({ byHost: new Map(), tagged: many }) }),
		);
		expect(list.length).toBe(300);
		expect(
			list.every((f) => f.id.length <= 300 && f.message.length <= 500),
		).toBe(true);
	});
});

describe("clean", () => {
	test("removes control and bidirectional characters and cuts", () => {
		expect(clean("a\nb‮c\u0000d", 20)).toBe("a b c d");
		expect(clean("x".repeat(100), 10)).toBe(`${"x".repeat(9)}…`);
		expect(clean(42)).toBe("");
		expect(clean(undefined)).toBe("");
	});
});
