import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../fakes/fake-cloudflare.js";

const T = "token-all";
const LIMITED = "token-limited";
let fake: FakeCloudflare;

beforeEach(async () => {
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: {
			[T]: {},
			[LIMITED]: { tunnelEdit: false, accessEdit: false, accessOrgRead: false },
		},
	});
});
afterEach(async () => {
	await fake.close();
});

async function api(
	token: string,
	method: string,
	path: string,
	body?: unknown,
): Promise<{
	status: number;
	json: { success: boolean; result: any; errors: any[] };
}> {
	const response = await fetch(`${fake.api}${path}`, {
		method,
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { status: response.status, json: (await response.json()) as never };
}

describe("fake Cloudflare (3.11 additions)", () => {
	test("scopes are simulated per token", async () => {
		const acct = (await api(T, "GET", "/accounts")).json.result[0].id;
		expect(
			(await api(LIMITED, "GET", `/accounts/${acct}/cfd_tunnel`)).status,
		).toBe(403);
		expect(
			(await api(LIMITED, "GET", `/accounts/${acct}/access/apps`)).status,
		).toBe(403);
		expect(
			(await api(LIMITED, "GET", `/accounts/${acct}/access/organizations`))
				.status,
		).toBe(403);
		expect((await api(T, "GET", `/accounts/${acct}/cfd_tunnel`)).status).toBe(
			200,
		);
		expect((await api("nope", "GET", "/accounts")).status).toBe(401);
	});

	test("a tunnel can be created, configured and read back; the last rule must be the catch-all", async () => {
		const acct = (await api(T, "GET", "/accounts")).json.result[0].id;
		const made = await api(T, "POST", `/accounts/${acct}/cfd_tunnel`, {
			name: "t",
			config_src: "cloudflare",
		});
		const id = made.json.result.id;
		const token = (
			await api(T, "GET", `/accounts/${acct}/cfd_tunnel/${id}/token`)
		).json.result;
		expect(typeof token).toBe("string");
		const bad = await api(
			T,
			"PUT",
			`/accounts/${acct}/cfd_tunnel/${id}/configurations`,
			{
				config: {
					ingress: [{ hostname: "a.example.test", service: "http://x" }],
				},
			},
		);
		expect(bad.status).toBe(400);
		const good = await api(
			T,
			"PUT",
			`/accounts/${acct}/cfd_tunnel/${id}/configurations`,
			{
				config: {
					ingress: [
						{ hostname: "a.example.test", service: "http://x" },
						{ service: "http_status:404" },
					],
				},
			},
		);
		expect(good.status).toBe(200);
		const read = await api(
			T,
			"GET",
			`/accounts/${acct}/cfd_tunnel/${id}/configurations`,
		);
		expect(read.json.result.config.ingress).toHaveLength(2);
		fake.setConnections(id, 2);
		const conns = await api(
			T,
			"GET",
			`/accounts/${acct}/cfd_tunnel/${id}/connections`,
		);
		expect(conns.json.result[0].conns).toHaveLength(2);
		expect(
			(await api(T, "DELETE", `/accounts/${acct}/cfd_tunnel/${id}`)).status,
		).toBe(400);
	});

	test("an Access application gets an audience, one app per domain, and its policies", async () => {
		const acct = (await api(T, "GET", "/accounts")).json.result[0].id;
		const app = await api(T, "POST", `/accounts/${acct}/access/apps`, {
			name: "neo:x",
			domain: "x.example.test",
			type: "self_hosted",
		});
		expect(app.json.result.aud).toMatch(/^[a-f0-9]{64}$/);
		const dup = await api(T, "POST", `/accounts/${acct}/access/apps`, {
			domain: "x.example.test",
		});
		expect(dup.status).toBe(409);
		const policy = await api(
			T,
			"POST",
			`/accounts/${acct}/access/apps/${app.json.result.id}/policies`,
			{
				name: "p",
				decision: "allow",
				include: [{ email: { email: "a@b.test" } }],
			},
		);
		expect(policy.json.result.decision).toBe("allow");
		expect(
			(
				await api(
					T,
					"DELETE",
					`/accounts/${acct}/access/apps/${app.json.result.id}`,
				)
			).status,
		).toBe(200);
		expect(fake.apps.size).toBe(0);
	});

	test("DNS records keep their comment", async () => {
		const zone = [...fake.zones.values()][0];
		const made = await api(T, "POST", `/zones/${zone}/dns_records`, {
			type: "CNAME",
			name: "a.example.test",
			content: "x.cfargotunnel.com",
			comment: "neo:stack:1",
		});
		expect(made.json.result.comment).toBe("neo:stack:1");
		const found = await api(
			T,
			"GET",
			`/zones/${zone}/dns_records?name=a.example.test`,
		);
		expect(found.json.result[0].comment).toBe("neo:stack:1");
	});

	test("the issuer publishes a JWKS and signs tokens with it", async () => {
		const certs = (await (await fetch(fake.certs)).json()) as {
			keys: Array<{ kid: string; kty: string }>;
		};
		expect(certs.keys).toHaveLength(1);
		const jwt = fake.issueJwt({ aud: "a" });
		const header = JSON.parse(
			Buffer.from(jwt.split(".")[0] ?? "", "base64url").toString(),
		);
		expect(header).toMatchObject({ alg: "RS256", kid: certs.keys[0]?.kid });
		const viaHttp = (await (
			await fetch(`${fake.certs.replace("/access/certs", "/issue-jwt")}`, {
				method: "POST",
				body: JSON.stringify({ aud: "a" }),
			})
		).json()) as { token: string };
		expect(viaHttp.token.split(".")).toHaveLength(3);
		fake.rotateKey();
		const rotated = (await (await fetch(fake.certs)).json()) as {
			keys: Array<{ kid: string }>;
		};
		expect(rotated.keys[0]?.kid).not.toBe(certs.keys[0]?.kid);
	});

	test("failNext makes one matching request fail once", async () => {
		const acct = (await api(T, "GET", "/accounts")).json.result[0].id;
		fake.failNext.push({ method: "GET", path: "/cfd_tunnel" });
		expect((await api(T, "GET", `/accounts/${acct}/cfd_tunnel`)).status).toBe(
			500,
		);
		expect((await api(T, "GET", `/accounts/${acct}/cfd_tunnel`)).status).toBe(
			200,
		);
	});
});

describe("identity providers", () => {
	test("the default is the One-time PIN only; `full` adds Entra ID and an OIDC provider whose config the list returns", async () => {
		const acct = (await api(T, "GET", "/accounts")).json.result[0].id;
		const list = (
			await api(T, "GET", `/accounts/${acct}/access/identity_providers`)
		).json.result as Array<{ type: string }>;
		expect(list.map((p) => p.type)).toEqual(["onetimepin"]);

		const full = await startFakeCloudflare({
			zones: ["example.test"],
			tokens: { [T]: {} },
			idps: "full",
		});
		try {
			const id = (
				await (
					await fetch(`${full.api}/accounts`, {
						headers: { authorization: `Bearer ${T}` },
					})
				).json()
			).result[0].id;
			const res = await fetch(
				`${full.api}/accounts/${id}/access/identity_providers`,
				{
					headers: { authorization: `Bearer ${T}` },
				},
			);
			const body = (await res.json()) as {
				result: Array<{ type: string; config?: { client_id?: string } }>;
			};
			expect(body.result.map((p) => p.type).sort()).toEqual([
				"azureAD",
				"oidc",
				"onetimepin",
			]);
			expect(
				body.result.find((p) => p.type === "oidc")?.config?.client_id,
			).toBeTruthy();
		} finally {
			await full.close();
		}
	});
});

describe("fake Cloudflare: health scenarios", () => {
	const zoneId = () => fake.zones.get("example.test") as string;

	test("the DNS list filters by the comment prefix", async () => {
		const records = [
			{
				id: "aa",
				type: "CNAME",
				name: "a.example.test",
				content: "x",
				comment: "neo:stack:1",
			},
			{ id: "bb", type: "A", name: "b.example.test", content: "192.0.2.1" },
		];
		fake.records.set(zoneId(), records);
		const res = await api(
			T,
			"GET",
			`/zones/${zoneId()}/dns_records?comment.startswith=neo:`,
		);
		expect(res.json.result.map((r: { id: string }) => r.id)).toEqual(["aa"]);
	});

	test("provoke puts records, applications, ingress and providers out of line, and refuses what does not exist", () => {
		fake.records.set(zoneId(), []);
		fake.provoke({ kind: "dns-foreign", name: "a.example.test" });
		fake.provoke({ kind: "dns-duplicate", name: "a.example.test" });
		expect(fake.records.get(zoneId())?.map((r) => r.type)).toEqual(["A", "A"]);
		fake.provoke({ kind: "dns-missing", name: "a.example.test" });
		expect(fake.records.get(zoneId())).toEqual([]);
		fake.provoke({ kind: "access-foreign-app", name: "a.example.test" });
		fake.provoke({ kind: "access-orphan-app", name: "b.example.test" });
		expect([...fake.apps.values()].map((a) => a.name).sort()).toEqual([
			"Somebody's application",
			"neo:b.example.test",
		]);
		expect(() =>
			fake.provoke({ kind: "access-app-missing", name: "zzz.example.test" }),
		).toThrow("provoke: no application");
		expect(() => fake.provoke({ kind: "tunnel-down" })).toThrow(
			"provoke: no tunnel",
		);
		expect(() =>
			fake.provoke({ kind: "idp-gone", name: "Nonexistent" }),
		).toThrow("no login method");
		fake.provoke({ kind: "idp-gone", name: "One-time PIN" });
		expect(fake.idps).toEqual([]);
	});
});
