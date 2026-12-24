import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
	type MockCaddy,
} from "@neo/host";
import {
	DEFAULT_GATEWAY_SETTINGS,
	GatewayNames,
	GatewayRoute,
	NeoError,
	type RouteOwner,
	RouteUpstream,
	VSCODE,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { gatewayRoute, setting } from "../db/schema.js";
import { buildCaddyConfig, type CaddyInput } from "./caddy-config.js";
import { DEFAULT_TOKEN_FILE } from "./placeholders.js";
import { RouteStore } from "./routes.js";
import { Gateway } from "./service.js";
import {
	defaultUpstreamPolicy,
	UpstreamPolicies,
	vscodeUpstreamCheck,
} from "./upstream-policy.js";

// The route of a VS Code server is a shell and the files of a login user behind a name: it is desktop-only in every
// layer (the schema, the store, the gateway, the Caddy configuration), it points at exactly one kind of address, and
// nothing else may point there.

const OWNER: RouteOwner = { kind: "vscode", id: "host" };
const DIR = VSCODE.SOCKET_DIR;
const UP: RouteUpstream = {
	kind: "unix",
	path: `${DIR}/host.sock`,
	scheme: "http",
};
const TCP: RouteUpstream = {
	host: "127.0.0.1",
	port: 38_100,
	scheme: "http",
	tlsInsecure: false,
};
const names = GatewayNames.parse({ base: "example.test", sub: "lab" });

describe("the route schema", () => {
	const base = {
		id: "abcdefghijkl",
		label: "code-neo",
		listener: "internal",
		owner: OWNER,
		upstream: UP,
		access: { kind: "any" },
		auth: "neo",
		createdAt: 1,
		updatedAt: 1,
	};
	test("a VS Code route is valid only with auth neod (a missing auth defaults to none, which is refused too)", () => {
		expect(GatewayRoute.safeParse(base).success).toBe(true);
		expect(GatewayRoute.safeParse({ ...base, auth: "none" }).success).toBe(
			false,
		);
		const { auth: _auth, ...withoutAuth } = base;
		expect(GatewayRoute.safeParse(withoutAuth).success).toBe(false);
		// other kinds are unchanged
		expect(
			GatewayRoute.safeParse({
				...base,
				owner: { kind: "stack", id: "notes" },
				auth: "none",
			}).success,
		).toBe(true);
	});
	test("the owner id is host or a machine uuid, nothing else", () => {
		for (const id of ["host", "7d4a1c52-0b7e-4c3f-9a55-3c1f0e2b8a10"])
			expect(
				GatewayRoute.safeParse({ ...base, owner: { kind: "vscode", id } })
					.success,
			).toBe(true);
		for (const id of ["", "Host", "a b", "a/b", "../x", "-x"])
			expect(
				GatewayRoute.safeParse({ ...base, owner: { kind: "vscode", id } })
					.success,
			).toBe(false);
	});
});

describe("the store", () => {
	let db: ReturnType<typeof openDb>;
	let store: RouteStore;
	beforeEach(() => {
		db = openDb(":memory:");
		runMigrations(db);
		store = new RouteStore(db, () => 5);
	});
	afterEach(() => db.$client.close());

	test("a new VS Code route is desktop-only whatever the caller passes", () => {
		const omitted = store.put({
			owner: OWNER,
			label: "code-neo",
			upstream: UP,
			access: { kind: "any" },
		});
		expect(omitted.auth).toBe("neo");
		const asked = store.put({
			owner: OWNER,
			label: "code-neo",
			upstream: UP,
			access: { kind: "any" },
			auth: "none",
		});
		expect(asked.auth).toBe("neo");
		expect(store.list()[0]?.auth).toBe("neo");
	});

	test("setAuth none on it is refused; neod is accepted", () => {
		const route = store.put({
			owner: OWNER,
			label: "code-neo",
			upstream: UP,
			access: { kind: "any" },
		});
		expect(() => store.setAuth(route.id, "none")).toThrow(NeoError);
		expect(store.byId(route.id)?.auth).toBe("neo");
		expect(store.setAuth(route.id, "neo").auth).toBe("neo");
	});

	test("a row that says none (edited in the database) is neither listed nor served", () => {
		db.insert(gatewayRoute)
			.values({
				id: "aaaaaaaaaaaa",
				label: "code-neo",
				ownerKind: "vscode",
				ownerRef: "host",
				listener: "internal",
				upstream: UP,
				access: { kind: "any" },
				auth: "none",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		expect(store.list()).toEqual([]);
	});

	test("one route per owner: a second put moves the first", () => {
		store.put({
			owner: OWNER,
			label: "code-neo",
			upstream: UP,
			access: { kind: "any" },
		});
		store.put({
			owner: OWNER,
			label: "code-neo",
			upstream: { ...UP, path: `${DIR}/other.sock` },
			access: { kind: "any" },
		});
		expect(store.list()).toHaveLength(1);
		expect(store.list()[0]?.upstream).toEqual({
			...UP,
			path: `${DIR}/other.sock`,
		});
	});

	test("a unix upstream survives the database, and a route stored before sockets still reads as an address", () => {
		store.put({
			owner: OWNER,
			label: "code-neo",
			upstream: UP,
			access: { kind: "any" },
		});
		expect(new RouteStore(db, () => 6).list()[0]?.upstream).toEqual(UP);
		store.put({
			owner: { kind: "stack", id: "notes" },
			label: "notes",
			upstream: {
				host: "172.30.1.2",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
			access: { kind: "any" },
		});
		expect(
			store.list().find((r) => r.label === "notes")?.upstream,
		).toMatchObject({ host: "172.30.1.2", port: 80 });
	});
});

describe("the unix upstream schema", () => {
	const ok = {
		kind: "unix",
		path: "/var/lib/neo-gateway/vscode/host.sock",
		scheme: "http",
	};
	test("is an absolute path of plain segments, plain http, and nothing else", () => {
		expect(RouteUpstream.safeParse(ok).success).toBe(true);
		for (const over of [
			{ path: "relative.sock" },
			{ path: "/a/../etc/x" },
			{ path: "/a/./x" },
			{ path: "/a//x" },
			{ path: "/a/.hidden" },
			{ path: "/a b/x" },
			{ path: "/a/x{env.HOME}" },
			{ path: `/${"a".repeat(110)}` },
			{ scheme: "https" },
			{ host: "127.0.0.1" },
			{ tlsInsecure: false },
		])
			expect(
				RouteUpstream.safeParse({ ...ok, ...over }).success,
				JSON.stringify(over),
			).toBe(false);
	});
	test("an address upstream keeps its specific error messages", () => {
		const bad = RouteUpstream.safeParse({
			host: "192.168.1.9",
			port: 80,
			scheme: "http",
			tlsInsecure: true,
		});
		expect(bad.success).toBe(false);
		expect(bad.error?.issues[0]?.message).toContain("tlsInsecure");
	});
});

describe("the upstream policy", () => {
	const policies = new UpstreamPolicies(
		defaultUpstreamPolicy(() => ["192.168.1.20"]),
	);
	test("accepts the owner's own socket in the reserved directory, for the VS Code kind only", () => {
		expect(() => policies.check("vscode", UP, OWNER)).not.toThrow();
		const uuid = "7d4a1c52-0b7e-4c3f-9a55-3c1f0e2b8a10";
		expect(() =>
			policies.check(
				"vscode",
				{ ...UP, path: `${DIR}/${uuid}.sock` },
				{ kind: "vscode", id: uuid },
			),
		).not.toThrow();
		// no other kind of route may name a socket, whatever the path
		for (const kind of ["panel", "machine", "stack", "app"] as const)
			expect(() => policies.check(kind, UP), kind).toThrow(
				/unix socket is not an address/,
			);
	});
	test("refuses everything else for the VS Code kind: a TCP address (loopback too), another path, another owner's socket, https", () => {
		const refused: RouteUpstream[] = [
			TCP,
			{ ...TCP, host: "192.168.1.50" },
			{ ...UP, path: "/run/neo-caddy/admin.sock" },
			{ ...UP, path: "/run/neo-files/host.sock" },
			{ ...UP, path: "/var/lib/neo-gateway/caddy/host.sock" },
			{ ...UP, path: `${DIR}/other.sock` },
			{ ...UP, path: `${DIR}/host.sock.old` },
			{ ...UP, path: `${DIR}/sub/host.sock` },
			{ ...UP, path: `${DIR}x/host.sock` },
		];
		for (const upstream of refused)
			expect(
				() => policies.check("vscode", upstream, OWNER),
				JSON.stringify(upstream),
			).toThrow(/served from its own socket in neod's reserved directory/);
		// an https scheme cannot even be parsed
		expect(RouteUpstream.safeParse({ ...UP, scheme: "https" }).success).toBe(
			false,
		);
	});
	test("without an owner any plain name of the directory passes, nothing else", () => {
		const check = vscodeUpstreamCheck(DIR);
		expect(() => check(UP)).not.toThrow();
		expect(() => check({ ...UP, path: `${DIR}/x/y.sock` })).toThrow();
		expect(() => check({ ...UP, path: "/run/x.sock" })).toThrow();
		expect(() => check(TCP)).toThrow();
	});
	test("the directory is configurable (dev mode, tests) and then the only one", () => {
		const other = new UpstreamPolicies(
			defaultUpstreamPolicy(() => []),
			"/tmp/nv-dir",
		);
		expect(() =>
			other.check("vscode", { ...UP, path: "/tmp/nv-dir/host.sock" }, OWNER),
		).not.toThrow();
		expect(() => other.check("vscode", UP, OWNER)).toThrow();
	});
});

describe("the gateway", () => {
	let dir: string;
	let caddy: MockCaddy;
	let db: ReturnType<typeof openDb>;
	let gateway: Gateway;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "neo-vscode-gw-"));
		db = openDb(":memory:");
		runMigrations(db);
		db.insert(setting)
			.values({
				key: "gateway",
				value: { ...DEFAULT_GATEWAY_SETTINGS, names, issuer: "internal" },
				updatedAt: 1,
			})
			.run();
		caddy = createMockCaddy();
		gateway = new Gateway({
			db,
			clock: () => 1_800_000_000_000,
			caddy,
			units: createMockUnits(["neo-caddy.service"]),
			addresses: createMockAddresses({
				lan: "192.168.1.20",
				tailscale: createMockTailscale(),
			}),
			panelPort: 8080,
			issuer: "internal",
			acmeCa: "production",
			tokenFile: join(dir, "token"),
			debounceMs: 1,
			probe: async () => null,
		});
	});
	afterEach(() => {
		gateway.stop();
		db.$client.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const put = (over: Record<string, unknown> = {}) =>
		gateway.putRoute({
			owner: OWNER,
			label: "code-neo",
			upstream: UP,
			access: { kind: "any" },
			...over,
		});

	test("publishes it desktop-only, even when no auth is given", async () => {
		const route = await put();
		expect(route.auth).toBe("neo");
		const config = JSON.stringify(await caddy.config());
		expect(config).toContain("code-neo.lab.example.test");
		// the auth subrequest to neo's service-auth socket is in front of the upstream
		expect(config).toContain('"uri":"/check/address"');
		expect(config).toContain(
			'"dial":"unix//var/lib/neo-gateway/vscode/host.sock"',
		);
	});

	test("auth none is refused on creation and on change", async () => {
		await expect(put({ auth: "none" })).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(gateway.routes()).toEqual([]);
		const route = await put({ auth: "neo" });
		await expect(gateway.setRouteAuth(route.id, "none")).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(gateway.routes()[0]?.auth).toBe("neo");
		// publishing it again keeps it
		const again = await put({ upstream: UP });
		expect(again.auth).toBe("neo");
	});

	test("an upstream outside the rule is refused: loopback TCP, another host, another socket", async () => {
		for (const upstream of [
			TCP,
			{ ...TCP, port: 8080 },
			{ ...TCP, host: "192.168.1.50" },
			{ ...UP, path: "/run/neo-caddy/admin.sock" },
			{ ...UP, path: `${DIR}/other.sock` },
		])
			await expect(put({ upstream })).rejects.toMatchObject({
				code: "INVALID",
			});
		expect(gateway.routes()).toEqual([]);
	});

	test("no other kind of route can point at loopback or name a socket", async () => {
		for (const owner of [
			{ kind: "stack", id: "notes" },
			{ kind: "app", id: "abcdefghijkl" },
			{ kind: "machine", uuid: "7d4a1c52-0b7e-4c3f-9a55-3c1f0e2b8a10" },
		] as RouteOwner[]) {
			for (const upstream of [TCP, UP])
				await expect(
					put({ owner, label: "notes", upstream }),
				).rejects.toMatchObject({ code: "INVALID" });
		}
		expect(gateway.routes()).toEqual([]);
	});

	test("the reserved directory is a setting, and the route check dials the socket", async () => {
		const sockDir = mkdtempSync(join(tmpdir(), "nv-"));
		const own = new Gateway({
			db,
			clock: () => 1_800_000_000_000,
			caddy,
			units: createMockUnits(["neo-caddy.service"]),
			addresses: createMockAddresses({
				lan: "192.168.1.20",
				tailscale: createMockTailscale(),
			}),
			panelPort: 8080,
			issuer: "internal",
			acmeCa: "production",
			tokenFile: join(dir, "token"),
			debounceMs: 1,
			probe: async () => null,
			gatewayRequest: async () => null,
			vscodeSocketDir: sockDir,
		});
		const path = join(sockDir, "host.sock");
		const server = createServer((c) => c.end());
		await new Promise<void>((r) => server.listen(path, () => r()));
		try {
			// the default directory is not this gateway's
			await expect(
				own.putRoute({
					owner: OWNER,
					label: "code-neo",
					upstream: UP,
					access: { kind: "any" },
				}),
			).rejects.toMatchObject({ code: "INVALID" });
			const route = await own.putRoute({
				owner: OWNER,
				label: "code-neo",
				upstream: { kind: "unix", path, scheme: "http" },
				access: { kind: "any" },
			});
			expect((await own.verifyRoute(route.id)).upstream).toBe("ok");
			await new Promise<void>((r) => server.close(() => r()));
			const gone = await own.verifyRoute(route.id);
			expect(gone.upstream).toBe("refused");
			expect(gone.message).toContain(path);
		} finally {
			server.close();
			own.stop();
			rmSync(sockDir, { recursive: true, force: true });
		}
	});

	test("a name that belongs to another owner is not taken over", async () => {
		await gateway.putRoute({
			owner: { kind: "stack", id: "notes" },
			label: "code-neo",
			upstream: {
				host: "172.30.1.2",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
		});
		await expect(put()).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("removing it leaves the other routes", async () => {
		await put();
		await gateway.removeRoute(OWNER);
		expect(gateway.routes()).toEqual([]);
		expect(JSON.stringify(await caddy.config())).not.toContain("code-neo.lab");
	});
});

describe("the Caddy configuration", () => {
	const input = (auth: "none" | "neo", owner: RouteOwner): CaddyInput => ({
		names,
		listen: { lan: "192.168.1.20", tailscale: "100.64.0.7" },
		lanCidr: "192.168.1.0/24",
		panelPort: 8080,
		routes: [
			{
				id: "abcdefghijkl",
				label: "code-neo",
				listener: "internal",
				owner,
				upstream: UP,
				access: { kind: "any" },
				auth,
				createdAt: 1,
				updatedAt: 1,
			},
		],
		issuer: "acme",
		acmeCa: "production",
		tokenFile: DEFAULT_TOKEN_FILE,
		adminSocket: "unix//run/neo-caddy/admin.sock|0660",
		storageRoot: "/var/lib/neo-caddy/data",
	});
	const routeFor = (config: unknown) => {
		const servers = (
			config as {
				apps: { http: { servers: Record<string, { routes: any[] }> } };
			}
		).apps.http.servers;
		const found = servers.internal?.routes.find(
			(r) => r.match?.[0]?.host?.[0] === "code-neo.lab.example.test",
		);
		return JSON.stringify(found);
	};

	test("a VS Code route is desktop-only even if its stored auth says none (fail closed)", () => {
		const open = routeFor(buildCaddyConfig(input("none", OWNER)));
		const closed = routeFor(buildCaddyConfig(input("neo", OWNER)));
		expect(open).toContain('"uri":"/check/address"');
		expect(open).toContain("/.well-known/neo-desktop/");
		expect(open).toBe(closed);
		// the same stored value on an ordinary route is served openly: the difference is the kind
		const ordinary = routeFor(
			buildCaddyConfig(input("none", { kind: "stack", id: "notes" })),
		);
		expect(ordinary).not.toContain('"uri":"/check/address"');
	});

	test("it carries neod's frame-ancestors and a dial of the socket, and is never on the tunnel server", () => {
		const text = routeFor(buildCaddyConfig(input("neo", OWNER)));
		expect(text).toContain(
			"frame-ancestors 'self' https://neo.lab.example.test",
		);
		expect(text).toContain(
			'"dial":"unix//var/lib/neo-gateway/vscode/host.sock"',
		);
		const config = JSON.stringify(buildCaddyConfig(input("neo", OWNER)));
		expect(config.match(/code-neo/g)?.length ?? 0).toBeGreaterThan(0);
		const servers = (
			buildCaddyConfig(input("neo", OWNER)) as unknown as {
				apps: { http: { servers: Record<string, unknown> } };
			}
		).apps.http.servers;
		expect(Object.keys(servers)).not.toContain("tunnel");
	});
});
