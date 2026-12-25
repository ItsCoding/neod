import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import {
	type AccessDeps,
	type AppInfo,
	appIdpDrift,
	coverage,
	effectiveIdpIds,
	ensureApp,
	legacyDefault,
	listIdentityProviders,
	parseIdentityProviders,
	readApps,
} from "./access.js";
import { createCloudflareClient } from "./client.js";
import { createGuard } from "./guard.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
let fake: FakeCloudflare;

function deps(): AccessDeps {
	return {
		client: createCloudflareClient({
			token: () => TOKEN,
			base: fake.api,
			sleep: async () => {},
		}),
		guard: createGuard({
			accountId: fake.accountId,
			zoneId: "z".repeat(8),
			base: "example.test",
			sub: "lab",
			tunnelId: null,
		}),
		accountId: fake.accountId,
	};
}

const policy = { mode: "access" as const, emails: ["owner@example.test"] };
const opts = (idpIds: string[], extra: object = {}) => ({
	sessionDuration: "24h" as const,
	idpIds,
	...extra,
});

describe("identity providers: parsing", () => {
	test("keeps id, name and type, drops the config and anything else", () => {
		const parsed = parseIdentityProviders([
			{
				id: "a1",
				name: "Authentik",
				type: "oidc",
				config: { client_id: "x", client_secret: "s3cret" },
				scim_config: { enabled: true },
			},
		]);
		expect(parsed).toEqual([{ id: "a1", name: "Authentik", type: "oidc" }]);
		expect(JSON.stringify(parsed)).not.toContain("s3cret");
	});

	test("an unknown type is kept raw, a missing name falls back to the type label, junk entries are skipped", () => {
		const parsed = parseIdentityProviders([
			{ id: "b", name: "  ", type: "brand-new" },
			{ id: "c", type: "azureAD" },
			{ id: "", name: "x", type: "oidc" },
			{ name: "no id", type: "oidc" },
			null,
			"text",
			{ id: "b", name: "dupe", type: "oidc" },
			{ id: "d" },
		]);
		expect(parsed.map((p) => [p.id, p.name, p.type])).toEqual([
			["b", "brand-new", "brand-new"],
			["c", "Microsoft Entra ID", "azureAD"],
			["d", "unknown", "unknown"],
		]);
	});

	test("control characters in a name (newlines in an audit line) become spaces", () => {
		const [p] = parseIdentityProviders([
			{ id: "x", name: "Evil\n\u0007IdP\r\n", type: "oidc" },
		]);
		expect(p?.name).toBe("Evil IdP");
	});

	test("C1 controls and bidirectional marks and overrides are stripped too", () => {
		const [p] = parseIdentityProviders([
			{ id: "y", name: "Ok\u0085\u009f‎‏‪‮⁦⁩Name", type: "oidc" },
		]);
		expect(p?.name).toBe("Ok Name");
	});

	test("anything that is not a list is an empty list", () => {
		expect(parseIdentityProviders(null)).toEqual([]);
		expect(parseIdentityProviders({ id: "a" })).toEqual([]);
	});
});

describe("identity providers: listing live", () => {
	beforeEach(async () => {
		fake = await startFakeCloudflare({
			zones: ["example.test"],
			tokens: { [TOKEN]: {}, noread: { accessOrgRead: false } },
			idps: "full",
		});
	});
	afterEach(() => fake.close());

	test("returns the three providers without their config", async () => {
		const list = await listIdentityProviders(deps());
		expect(list.map((p) => p.type).sort()).toEqual([
			"azureAD",
			"oidc",
			"onetimepin",
		]);
		expect(JSON.stringify(list)).not.toContain("client_id");
		expect(fake.requests.at(-1)?.path).toContain(
			`/accounts/${fake.accountId}/access/identity_providers`,
		);
	});

	test("a token without the read permission gets Cloudflare's 403", async () => {
		const d = deps();
		const client = createCloudflareClient({
			token: () => "noread",
			base: fake.api,
			sleep: async () => {},
		});
		await expect(listIdentityProviders({ ...d, client })).rejects.toMatchObject(
			{ status: 403 },
		);
	});
});

describe("effective login methods", () => {
	const otp = { id: "otp", name: "One-time PIN", type: "onetimepin" };
	const entra = { id: "entra", name: "Microsoft Entra ID", type: "azureAD" };
	const authentik = { id: "ak", name: "Authentik", type: "oidc" };
	const all = [otp, entra, authentik];

	test("a name's own selection wins over the default", () => {
		expect(
			effectiveIdpIds({ live: all, selected: ["ak"], defaults: ["entra"] }),
		).toEqual(["ak"]);
	});

	test("without a selection the default list applies, deduplicated", () => {
		expect(
			effectiveIdpIds({ live: all, defaults: ["entra", "ak", "entra"] }),
		).toEqual(["entra", "ak"]);
	});

	test("an old install (no default chosen) with One-time PIN as the only provider keeps working", () => {
		expect(legacyDefault([otp])).toEqual(["otp"]);
		expect(effectiveIdpIds({ live: [otp], defaults: null })).toEqual(["otp"]);
	});

	test("nothing chosen and more than the One-time PIN is INVALID: never every provider", () => {
		expect(legacyDefault(all)).toBeNull();
		const error = (() => {
			try {
				effectiveIdpIds({ live: all, defaults: null });
			} catch (e) {
				return e as NeoError;
			}
		})();
		expect(error).toBeInstanceOf(NeoError);
		expect(error?.code).toBe("INVALID");
		expect(error?.message).toContain("Choose at least one");
	});

	test("nothing chosen and no provider at all says where to add one", () => {
		expect(() => effectiveIdpIds({ live: [], defaults: null })).toThrow(
			/Login methods/,
		);
	});

	test("a chosen provider that is gone is UNAVAILABLE and named (with the cached name), no silent fallback", () => {
		const attempt = () =>
			effectiveIdpIds({
				live: [otp],
				defaults: ["entra", "otp"],
				known: all,
			});
		expect(attempt).toThrow(NeoError);
		expect(attempt).toThrow(/Microsoft Entra ID \(entra\)/);
		try {
			attempt();
		} catch (e) {
			expect((e as NeoError).code).toBe("UNAVAILABLE");
		}
		expect(() =>
			effectiveIdpIds({ live: all, selected: ["zzz"], defaults: ["otp"] }),
		).toThrow(/zzz/);
	});

	test("a default of [otp] is not replaced by the legacy rule when it is gone", () => {
		expect(() => effectiveIdpIds({ live: [entra], defaults: ["otp"] })).toThrow(
			/no longer exist/,
		);
	});
});

describe("ensureApp and the login methods", () => {
	beforeEach(async () => {
		fake = await startFakeCloudflare({
			zones: ["example.test"],
			tokens: { [TOKEN]: {} },
			idps: "full",
		});
	});
	afterEach(() => fake.close());
	const idOf = (type: string) =>
		fake.idps.find((p) => p.type === type)?.id as string;

	test("sends exactly the given allowed_idps; one provider redirects straight to it", async () => {
		const d = deps();
		const app = await ensureApp(
			d,
			"blog.example.test",
			policy,
			opts([idOf("azureAD")]),
		);
		const stored = fake.apps.get(app.id);
		expect(stored?.allowed_idps).toEqual([idOf("azureAD")]);
		expect(stored?.auto_redirect_to_identity).toBe(true);
	});

	test("several providers: Cloudflare shows its chooser (no auto redirect)", async () => {
		const d = deps();
		const ids = [idOf("azureAD"), idOf("oidc")];
		const app = await ensureApp(d, "blog.example.test", policy, opts(ids));
		const stored = fake.apps.get(app.id);
		expect(stored?.allowed_idps).toEqual(ids);
		expect(stored?.auto_redirect_to_identity).toBe(false);
	});

	test("an empty list is refused before any call (Cloudflare would read it as every provider)", async () => {
		const before = fake.requests.length;
		await expect(
			ensureApp(deps(), "blog.example.test", policy, opts([])),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(fake.requests.length).toBe(before);
	});

	test("the e-mail allow-list is still the only include rule, whatever the provider", async () => {
		const d = deps();
		const app = await ensureApp(
			d,
			"blog.example.test",
			policy,
			opts([idOf("oidc")]),
		);
		expect(fake.apps.get(app.id)?.policies[0]?.include).toEqual([
			{ email: { email: "owner@example.test" } },
		]);
	});

	test("the same application is updated when the selection changes (existingId)", async () => {
		const d = deps();
		const first = await ensureApp(
			d,
			"blog.example.test",
			policy,
			opts([idOf("onetimepin")]),
		);
		const second = await ensureApp(
			d,
			"blog.example.test",
			policy,
			opts([idOf("azureAD"), idOf("oidc")], { existingId: first.id }),
		);
		expect(second.id).toBe(first.id);
		expect(fake.apps.size).toBe(1);
		expect(fake.apps.get(first.id)?.allowed_idps).toEqual([
			idOf("azureAD"),
			idOf("oidc"),
		]);
	});

	// An application published by a release from before the rename: its allow policy is named "neo allow" (a name on
	// Cloudflare's side, found by it on every sync). The name must not change, or the old policy would stay beside a new one.
	test("an application that already holds the old policy: a removed address is gone from it afterwards", async () => {
		const d = deps();
		const hostname = "blog.example.test";
		const old = {
			id: "11111111-2222-3333-4444-555555555555",
			aud: "a".repeat(32),
			name: `neo:${hostname}`,
			domain: hostname,
			type: "self_hosted",
			session_duration: "24h",
			allowed_idps: [idOf("onetimepin")],
			auto_redirect_to_identity: true,
			policies: [
				{
					id: "0a1d0ffe",
					name: "neo allow",
					decision: "allow",
					include: [
						{ email: { email: "owner@example.test" } },
						{ email: { email: "removed@example.test" } },
					],
				},
			],
		};
		fake.apps.set(old.id, old);

		const app = await ensureApp(
			d,
			hostname,
			{ mode: "access", emails: ["owner@example.test"] },
			opts([idOf("onetimepin")], { existingId: old.id }),
		);

		expect(app.id).toBe(old.id);
		const policies = fake.apps.get(old.id)?.policies ?? [];
		// the old policy was updated in place, not left beside a second one
		expect(policies).toHaveLength(1);
		expect(policies[0]?.id).toBe("0a1d0ffe");
		expect(JSON.stringify(policies)).not.toContain("removed@example.test");
		expect(policies[0]?.include).toEqual([
			{ email: { email: "owner@example.test" } },
		]);
	});

	test("drift: a different list, an empty list (= everyone) or a missing app is reported; the same list is not", async () => {
		const d = deps();
		const want = [idOf("azureAD")];
		const app = await ensureApp(d, "blog.example.test", policy, opts(want));
		expect(await appIdpDrift(d, app.id, want)).toBe(false);
		const stored = fake.apps.get(app.id);
		if (!stored) throw new Error("no app");
		stored.allowed_idps = [idOf("onetimepin")];
		expect(await appIdpDrift(d, app.id, want)).toBe(true);
		stored.allowed_idps = [];
		expect(await appIdpDrift(d, app.id, want)).toBe(true);
		stored.allowed_idps = want;
		stored.auto_redirect_to_identity = false;
		expect(await appIdpDrift(d, app.id, want)).toBe(true);
		stored.auto_redirect_to_identity = true;
		expect(await appIdpDrift(d, app.id, want)).toBe(false);
		fake.apps.delete(app.id);
		expect(await appIdpDrift(d, app.id, want)).toBe(true);
	});
});

describe("coverage of a host by an application's destinations", () => {
	const app = (over: Partial<AppInfo>): AppInfo => ({
		id: "a",
		aud: "x",
		name: "n",
		domain: "",
		...over,
	});
	const H = "blog.example.test";

	test("exact, with a trailing slash, a scheme and another case", () => {
		for (const domain of [H, `${H}/`, `https://${H}`, "BLOG.Example.test"])
			expect(coverage(app({ domain }), H)).toMatchObject({
				exact: true,
				path: false,
				wildcard: false,
			});
	});

	test("a path, a wildcard, a destinations entry and a self_hosted_domains entry cover the host without being exact", () => {
		expect(coverage(app({ domain: `${H}/api/v1` }), H)).toMatchObject({
			exact: false,
			path: true,
		});
		expect(coverage(app({ domain: "*.example.test" }), H)).toMatchObject({
			exact: false,
			wildcard: true,
		});
		expect(coverage(app({ domain: "*.example.test/admin" }), H)).toMatchObject({
			wildcard: true,
			path: true,
		});
		expect(
			coverage(
				app({
					domain: "other.example.test",
					destinations: [
						{ type: "public", uri: `${H}/x` },
						{ type: "private", uri: `${H}` },
					],
				}),
				H,
			),
		).toMatchObject({ path: true });
		expect(
			coverage(app({ self_hosted_domains: [`https://${H}/y`] }), H),
		).toMatchObject({ path: true });
	});

	test("an exact destination wins over a wider one of the same application", () => {
		expect(
			coverage(app({ domain: "*.example.test", self_hosted_domains: [H] }), H),
		).toMatchObject({ exact: true });
	});

	test("other names, other zones and odd input do not match, and regex characters stay literal", () => {
		for (const domain of [
			"other.example.test",
			`x${H}`,
			`${H}.evil.test`,
			"*.other.test",
			"*.test",
			"*.*.test.example",
			"example.test",
			"b*g.example.tesx",
			"*.exa+mple.test",
			"",
		])
			expect(coverage(app({ domain }), H)).toBeNull();
		expect(
			coverage(
				app({
					domain: "x",
					destinations: [{ type: "public" }, null, 5] as never,
					self_hosted_domains: [7, null] as never,
				}),
				H,
			),
		).toBeNull();
		expect(coverage(app({ domain: "b*g.example.test" }), H)).toMatchObject({
			wildcard: true,
		});
	});
});

describe("coverage: Cloudflare's wildcard rules", () => {
	const app = (domain: string): AppInfo => ({
		id: "a",
		aud: "x",
		name: "n",
		domain,
	});
	const H = "blog.example.test";

	test("a star is one subdomain level: it never crosses a dot, and does not cover the apex", () => {
		expect(coverage(app("*.example.test"), H)).not.toBeNull();
		expect(coverage(app("*.test"), H)).toBeNull();
		expect(coverage(app("*.example.test"), "a.b.example.test")).toBeNull();
		expect(coverage(app("*.example.test"), "example.test")).toBeNull();
		expect(coverage(app("*.*.test"), H)).not.toBeNull();
		expect(coverage(app("blog.*.test"), H)).not.toBeNull();
	});

	test("`name/*` and `name/` are the whole name, not a path of it", () => {
		for (const d of [`${H}/*`, `${H}/`])
			expect(coverage(app(d), H)).toMatchObject({ exact: true, path: false });
		expect(coverage(app(`${H}/api/*`), H)).toMatchObject({
			exact: false,
			path: true,
		});
	});

	test("a pattern with absurdly many stars counts as covering, and builds no regular expression", () => {
		expect(coverage(app("*".repeat(40)), H)).toMatchObject({ wildcard: true });
		expect(coverage(app(`${"a*".repeat(300)}`), H)).toBeNull();
	});
});

// Whether neod may say "these are all of them": removing a login method rests on it.
describe("reading every Access application", () => {
	beforeEach(async () => {
		fake = await startFakeCloudflare({
			zones: ["example.test"],
			tokens: { [TOKEN]: {} },
		});
	});
	afterEach(async () => {
		await fake.close();
	});
	const fill = (count: number) => {
		for (let i = 0; i < count; i++)
			fake.apps.set(`app-${i}`, {
				id: `app-${i}`,
				aud: `aud-${i}`,
				name: `App ${i}`,
				domain: `a${i}.example.test`,
				policies: [],
			} as never);
	};

	test("more than a page of them is read to the end", async () => {
		fill(230);
		const { apps, complete } = await readApps(deps());
		expect(apps).toHaveLength(230);
		expect(complete).toBe(true);
	});

	test("a server that ignores `page` does not make the first page all of them", async () => {
		fill(230);
		fake.ignorePage = true;
		const { apps, complete } = await readApps(deps());
		expect(apps).toHaveLength(100);
		expect(complete).toBe(false);
	});

	test("an item without an ID leaves the list short", async () => {
		fill(3);
		fake.apps.set("odd", { name: "odd", domain: "odd.example.test" } as never);
		const { apps, complete } = await readApps(deps());
		expect(apps).toHaveLength(3);
		expect(complete).toBe(false);
	});

	test("a second page that fails is an error, not a shorter list", async () => {
		fill(230);
		fake.failNext.push(
			...[1, 2, 3, 4].map(() => ({
				method: "GET",
				path: "/access/apps",
				page: "2",
			})),
		);
		await expect(readApps(deps())).rejects.toThrow();
	});
});
