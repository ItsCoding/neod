import type { GatewayStatus } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	type FakeRouterDns,
	type RouterBehavior,
	startFakeRouterDns,
} from "../../../../tests/fakes/fake-router-dns.js";
import { type QueryA, queryA } from "./resolver.js";
import { type LanVerifyContext, verifyLan } from "./verify.js";

const ZONE = "lab.example.test";
const LAN = "192.168.1.5";
const ROUTER = "192.168.1.1";
const PUBLIC = "9.9.9.9";

let router: FakeRouterDns | undefined;
afterEach(async () => {
	await router?.close();
	router = undefined;
});

const cert = (state: GatewayStatus["certificate"]["state"] = "valid") => ({
	state,
	issuer: "Mock CA",
	notAfter: null,
	message: null,
});

/**
 * The network of the test: the router address talks to the fake router over real UDP, everything else is answered from
 * `table` (server -> name matcher -> answer). `asked` records every server a name was sent to.
 */
function network(
	table: (server: string, name: string) => ReturnType<QueryA> | undefined,
	asked: string[] = [],
): QueryA {
	return async (server, name, opts) => {
		asked.push(server);
		if (server === ROUTER && router)
			return queryA("127.0.0.1", name, {
				port: router.port,
				timeoutMs: 300,
			});
		return (
			table(server, name) ??
			Promise.resolve({ rcode: "NXDOMAIN", addresses: [] as string[] })
		);
	};
}

/** An instance that works: the zone answers the LAN address, example.com resolves, nothing else is known. */
const goodInstance = (server: string, name: string) => {
	if (server === LAN) {
		if (name.endsWith(ZONE))
			return Promise.resolve({ rcode: "NOERROR", addresses: [LAN] });
		return Promise.resolve({ rcode: "NOERROR", addresses: ["93.184.216.34"] });
	}
	return undefined;
};

const context = (over: Partial<LanVerifyContext> = {}): LanVerifyContext => ({
	names: { base: "example.test", sub: "lab" },
	query: network(goodInstance),
	unitActive: true,
	certificate: cert(),
	publicResolver: PUBLIC,
	lanIp: LAN,
	routerIp: ROUTER,
	ownAddresses: [LAN, "100.64.0.7"],
	upstreams: ["192.168.1.1"],
	publicWildcard: false,
	...over,
});

const byId = async (ctx: LanVerifyContext) =>
	Object.fromEntries((await verifyLan(ctx)).map((c) => [c.id, c]));

async function withRouter(behavior: RouterBehavior) {
	router = await startFakeRouterDns({ behavior, zone: ZONE, lanIp: LAN });
}

describe("Verify (LAN mode)", () => {
	test("a router that forwards the zone: every check passes", async () => {
		await withRouter("forward");
		const checks = await byId(context());
		expect(Object.keys(checks)).toEqual([
			"unit",
			"panel-name",
			"wildcard",
			"forwarding",
			"no-loop",
			"router-path",
			"certificate",
			"public-dns",
			"client-notes",
		]);
		for (const c of Object.values(checks)) {
			expect(c.state, c.id).toBe("pass");
			expect(c.fix, c.id).toBeNull();
		}
	});

	test("a router with no forwarding rule: fail, 'does not forward', with a fix", async () => {
		await withRouter("nxdomain");
		const c = (await byId(context()))["router-path"];
		expect(c?.state).toBe("fail");
		expect(c?.detail).toBe(`The router does not forward ${ZONE} to ${LAN}.`);
		expect(c?.fix).toContain("router guide");
	});

	test.each<RouterBehavior>(["rebind-drops", "zero"])(
		"a router that %s the private answer: fail with the rebind exception",
		async (behavior) => {
			await withRouter(behavior);
			const c = (await byId(context()))["router-path"];
			expect(c?.state).toBe("fail");
			expect(c?.detail).toBe(
				`The router drops private answers (DNS rebind protection): add an exception for ${ZONE}.`,
			);
			expect(c?.fix).not.toBeNull();
		},
	);

	test("a router that does not answer: warn, not fail", async () => {
		await withRouter("silent");
		const c = (await byId(context()))["router-path"];
		expect(c?.state).toBe("warn");
		expect(c?.detail).toContain("did not give an answer");
	});

	test("a router that answers another address: fail", async () => {
		await withRouter("forward");
		router?.setBehavior("forward");
		const ctx = context({ lanIp: "192.168.1.77" });
		// the router answers LAN (.5) but this host's LAN address is .77
		const c = (await byId(ctx))["router-path"];
		expect(c?.state).toBe("fail");
		expect(c?.detail).toContain(`instead of 192.168.1.77`);
	});

	test("no default gateway: the router check is skipped", async () => {
		await withRouter("forward");
		const c = (await byId(context({ routerIp: null })))["router-path"];
		expect(c?.state).toBe("skipped");
	});

	test("the router is asked a random verify- name, never the panel's name", async () => {
		await withRouter("forward");
		await verifyLan(context());
		expect(router?.queries).toHaveLength(1);
		expect(router?.queries[0]).toMatch(
			/^verify-[0-9a-f]{6}\.lab\.example\.test$/,
		);
	});

	test("forwarding fails: fail, naming the upstreams", async () => {
		await withRouter("forward");
		const checks = await byId(
			context({
				query: network((server, name) =>
					server === LAN && name === "example.com"
						? Promise.resolve({ rcode: "SERVFAIL", addresses: [] })
						: goodInstance(server, name),
				),
				upstreams: ["9.9.9.9", "1.1.1.1"],
			}),
		);
		expect(checks.forwarding?.state).toBe("fail");
		expect(checks.forwarding?.fix).toContain("9.9.9.9, 1.1.1.1");
	});

	test("an upstream that is this host is a loop", async () => {
		await withRouter("forward");
		const checks = await byId(context({ upstreams: [LAN] }));
		expect(checks["no-loop"]?.state).toBe("fail");
		expect(checks["no-loop"]?.detail).toContain("is this host");
	});

	test("an upstream that forwards queries back to the instance is a loop (SERVFAIL for a name nobody hosts)", async () => {
		await withRouter("forward");
		const checks = await byId(
			context({
				query: network((server, name) =>
					server === LAN && name.endsWith(".invalid")
						? Promise.resolve({ rcode: "SERVFAIL", addresses: [] })
						: goodInstance(server, name),
				),
			}),
		);
		expect(checks["no-loop"]?.state).toBe("fail");
		expect(checks["no-loop"]?.detail).toContain("SERVFAIL");
		expect(checks["no-loop"]?.fix).toContain("upstream list");
	});

	test("a router that forwards the zone to neod and is also the upstream is not a loop", async () => {
		await withRouter("forward");
		const checks = await byId(context({ upstreams: [ROUTER] }));
		expect(checks["no-loop"]?.state).toBe("pass");
	});

	test("the loop probe is skipped while forwarding does not work", async () => {
		await withRouter("forward");
		const checks = await byId(
			context({
				query: network((server, name) =>
					server === LAN && name === "example.com"
						? Promise.resolve({ rcode: "SERVFAIL", addresses: [] })
						: goodInstance(server, name),
				),
			}),
		);
		expect(checks.forwarding?.state).toBe("fail");
		expect(checks["no-loop"]?.state).toBe("skipped");
	});

	test("the zone's names go only to the instance, the router and the public resolver", async () => {
		await withRouter("forward");
		const asked: string[] = [];
		await verifyLan(context({ query: network(goodInstance, asked) }));
		expect(new Set(asked)).toEqual(new Set([LAN, ROUTER, PUBLIC]));
	});

	test("a public record for the panel's name is a warning with the fix", async () => {
		await withRouter("forward");
		const checks = await byId(
			context({
				query: network((server, name) =>
					server === PUBLIC
						? Promise.resolve({ rcode: "NOERROR", addresses: ["203.0.113.9"] })
						: goodInstance(server, name),
				),
			}),
		);
		expect(checks["public-dns"]?.state).toBe("warn");
		expect(checks["public-dns"]?.fix).toContain("Delete the record");
	});

	test("with the public wildcard on the instance is skipped and the public record must point at the LAN address", async () => {
		await withRouter("forward");
		const ok = await byId(
			context({
				publicWildcard: true,
				unitActive: false,
				query: network((server) =>
					server === PUBLIC
						? Promise.resolve({ rcode: "NOERROR", addresses: [LAN] })
						: undefined,
				),
			}),
		);
		expect(ok.unit?.state).toBe("skipped");
		expect(ok["panel-name"]?.state).toBe("skipped");
		expect(ok["public-dns"]?.state).toBe("pass");
		expect(ok["router-path"]?.state).toBe("pass");
		const wrong = await byId(
			context({
				publicWildcard: true,
				query: network((server) =>
					server === PUBLIC
						? Promise.resolve({ rcode: "NOERROR", addresses: ["203.0.113.9"] })
						: undefined,
				),
			}),
		);
		expect(wrong["public-dns"]?.state).toBe("fail");
		const missing = await byId(context({ publicWildcard: true }));
		expect(missing["public-dns"]?.state).toBe("warn");
	});

	test("the unit is not running: fail with the fix", async () => {
		await withRouter("forward");
		const c = (await byId(context({ unitActive: false }))).unit;
		expect(c?.state).toBe("fail");
		expect(c?.fix).toContain("neo-dns-lan");
	});

	test("the client notes name Android Private DNS and browser DNS-over-HTTPS", async () => {
		await withRouter("forward");
		const c = (await byId(context()))["client-notes"];
		expect(c?.detail).toContain("Private DNS");
		expect(c?.detail).toContain("DNS-over-HTTPS");
		expect(c?.detail).toContain("Tailscale");
		expect(c?.state).toBe("pass");
	});

	test("without names: one failing check and nothing is asked", async () => {
		const asked: string[] = [];
		const checks = await verifyLan(
			context({ names: null, query: network(() => undefined, asked) }),
		);
		expect(checks).toHaveLength(1);
		expect(checks[0]?.state).toBe("fail");
		expect(asked).toEqual([]);
	});
});
