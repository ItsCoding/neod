import { describe, expect, test, vi } from "vitest";
import { type BuiltinDeps, builtinProbe, NFS_PORT } from "./builtins.js";
import { fail, ok } from "./probes.js";

const deps = (over: Partial<BuiltinDeps> = {}): BuiltinDeps => ({
	router: async () => "192.168.1.1",
	tunnel: async () => null,
	tailscale: async () => ({ installed: false, backend: "unknown" }),
	nas: async () => ({ servers: [], stalled: [] }),
	prober: {
		icmp: vi.fn(async () => ok(2, "icmp")),
		tcpReach: vi.fn(async () => ok(3)),
	},
	...over,
});

describe("builtin gateway", () => {
	test("pings the default route's gateway", async () => {
		const d = deps();
		expect(await builtinProbe("gateway", 3000, d)).toMatchObject({
			outcome: "ok",
			via: "icmp",
		});
		expect(d.prober.icmp).toHaveBeenCalledWith("192.168.1.1", 3000);
	});
	test("no default route is down, not off: a host without a route has lost its network", async () => {
		const result = await builtinProbe(
			"gateway",
			3000,
			deps({ router: async () => null }),
		);
		expect(result).toMatchObject({ outcome: "fail" });
		expect(result.detail).toMatch(/no default route/);
	});
});

describe("builtin tunnel", () => {
	test.each([
		[null, "off"],
		[{ active: true, ready: true }, "ok"],
		[{ active: true, ready: false }, "fail"],
		[{ active: false, ready: false }, "fail"],
	] as const)("%j is %s", async (state, outcome) => {
		const result = await builtinProbe(
			"tunnel",
			3000,
			deps({ tunnel: async () => state }),
		);
		expect(result.outcome).toBe(outcome);
	});
	test("says which of the two failures it is", async () => {
		expect(
			(
				await builtinProbe(
					"tunnel",
					3000,
					deps({ tunnel: async () => ({ active: true, ready: false }) }),
				)
			).detail,
		).toMatch(/not connected/);
		expect(
			(
				await builtinProbe(
					"tunnel",
					3000,
					deps({ tunnel: async () => ({ active: false, ready: false }) }),
				)
			).detail,
		).toMatch(/stopped/);
	});
});

describe("builtin tailscale", () => {
	const of = (installed: boolean, backend: string) =>
		builtinProbe(
			"tailscale",
			3000,
			deps({ tailscale: async () => ({ installed, backend }) }),
		);
	test("not installed is off; running is up; every other state is down with its own words", async () => {
		expect((await of(false, "unknown")).outcome).toBe("off");
		expect((await of(true, "running")).outcome).toBe("ok");
		expect((await of(true, "needs-login")).detail).toMatch(/login/);
		expect((await of(true, "stopped")).detail).toMatch(/stopped/);
		expect((await of(true, "starting")).detail).toMatch(/starting/);
		expect((await of(true, "unknown")).detail).toMatch(/not answering/);
		expect((await of(true, "no-state")).outcome).toBe("fail");
	});
});

describe("builtin nas", () => {
	test("no share is off", async () => {
		expect((await builtinProbe("nas", 3000, deps())).outcome).toBe("off");
	});

	test("connects once per server on the NFS port and reports the slowest", async () => {
		const tcpReach = vi.fn(async (host: string) => ok(host === "nas1" ? 4 : 9));
		const d = deps({
			nas: async () => ({ servers: ["nas1", "nas2", "nas1"], stalled: [] }),
			prober: { icmp: vi.fn(), tcpReach },
		});
		const result = await builtinProbe("nas", 3000, d);
		expect(result).toMatchObject({ outcome: "ok", latencyMs: 9 });
		expect(tcpReach).toHaveBeenCalledTimes(2);
		expect(tcpReach).toHaveBeenCalledWith("nas1", NFS_PORT, 3000);
	});

	test("a server that does not answer is down, naming it only when there are several", async () => {
		const down = (host: string) =>
			host === "nas2" ? fail("timeout", "x") : ok(1);
		const several = await builtinProbe(
			"nas",
			3000,
			deps({
				nas: async () => ({ servers: ["nas1", "nas2"], stalled: [] }),
				prober: { icmp: vi.fn(), tcpReach: async (h) => down(h) },
			}),
		);
		expect(several).toMatchObject({ outcome: "fail", error: "timeout" });
		expect(several.detail).toBe("nas2 does not answer");
		const one = await builtinProbe(
			"nas",
			3000,
			deps({
				nas: async () => ({ servers: ["nas2"], stalled: [] }),
				prober: { icmp: vi.fn(), tcpReach: async (h) => down(h) },
			}),
		);
		expect(one.detail).toBe("The NAS does not answer");
	});

	test("a stalled share is down even when the server answers the port", async () => {
		const result = await builtinProbe(
			"nas",
			3000,
			deps({ nas: async () => ({ servers: ["nas1"], stalled: ["media"] }) }),
		);
		expect(result).toMatchObject({ outcome: "fail" });
		expect(result.detail).toBe("The share media is stalled");
	});
});
