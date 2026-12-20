import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TailscaleStatus } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { runTailscaleContract } from "../contract/tailscale.contract.js";
import { execFileResult } from "../exec.js";
import type { HostExec } from "../ports.js";
import { createRealTailscale } from "./tailscale.js";

// The real adapter runs the fake CLI script of tests/fakes (a real process, an argv, no shell).
const FAKE = fileURLToPath(
	new URL("../../../../tests/fakes/fake-tailscale.sh", import.meta.url),
);

/** A recorded answer of the CLI, under tests/fakes/tailscale (`routes/` holds the peers that advertise routes). */
const fixture = (name: string): string =>
	readFileSync(
		fileURLToPath(
			new URL(`../../../../tests/fakes/tailscale/${name}`, import.meta.url),
		),
		"utf8",
	);

runTailscaleContract("real adapter, fake CLI", {
	running: () => createRealTailscale({ bin: FAKE }),
	missing: () => createRealTailscale({ bin: "/nonexistent/tailscale" }),
});

const answer =
	(stdout: string, code = 0, stderr = ""): HostExec =>
	async () => ({ code, stdout, stderr });

describe("createRealTailscale", () => {
	test("runs `status --json` as an argv with a 5 s limit and nothing else", async () => {
		const calls: Array<{ file: string; args: string[]; timeoutMs?: number }> =
			[];
		const driver = createRealTailscale({
			bin: "/usr/bin/tailscale",
			exec: async (file, args, opts) => {
				calls.push({ file, args, timeoutMs: opts?.timeoutMs });
				return { code: 0, stdout: "{}", stderr: "" };
			},
		});
		await driver.status();
		await driver.status();
		expect(calls).toEqual([
			{
				file: "/usr/bin/tailscale",
				args: ["status", "--json"],
				timeoutMs: 5000,
			},
			{
				file: "/usr/bin/tailscale",
				args: ["status", "--json"],
				timeoutMs: 5000,
			},
		]);
	});

	test.each([
		["running", "running", "100.64.0.7", "neo.example-tailnet.ts.net"],
		["needs-login", "needs-login", null, null],
		["stopped", "stopped", null, "neo.example-tailnet.ts.net"],
	])(
		"the %s fixture of the fake CLI",
		async (state, backend, ipv4, dnsName) => {
			const driver = createRealTailscale({ bin: FAKE });
			process.env.FAKE_TAILSCALE_STATE = state;
			try {
				const status = await driver.status();
				expect(TailscaleStatus.safeParse(status).success).toBe(true);
				expect(status).toMatchObject({
					installed: true,
					backend,
					ipv4,
					dnsName,
				});
			} finally {
				delete process.env.FAKE_TAILSCALE_STATE;
			}
		},
	);

	test("a logged-out daemon gives the login link, https only", async () => {
		process.env.FAKE_TAILSCALE_STATE = "needs-login";
		try {
			const status = await createRealTailscale({ bin: FAKE }).status();
			expect(status.authUrl).toBe(
				"https://login.tailscale.com/a/0123456789abcd",
			);
			expect(status.health).toEqual([
				"You are logged out. Log in to continue.",
			]);
		} finally {
			delete process.env.FAKE_TAILSCALE_STATE;
		}
	});

	test("a daemon that is not running (the CLI fails without JSON) is unknown, not a throw", async () => {
		const status = await createRealTailscale({
			exec: answer(
				"",
				1,
				"failed to connect to local tailscaled\nrun it\u0007",
			),
		}).status();
		expect(status).toMatchObject({ installed: true, backend: "unknown" });
		expect(status.health).toEqual([
			"failed to connect to local tailscaled run it",
		]);
	});

	test("a timeout is unknown with a health line", async () => {
		const status = await createRealTailscale({
			exec: async () => {
				throw new Error("/usr/bin/tailscale did not finish in time");
			},
		}).status();
		expect(status).toMatchObject({ installed: true, backend: "unknown" });
		expect(status.health).toEqual(["Tailscale did not answer"]);
	});

	test.each([
		["not JSON", "<html>"],
		["JSON of the wrong shape", '{"BackendState": 5}'],
		["an array", "[1,2,3]"],
		["null", "null"],
	])("%s is unknown", async (_name, stdout) => {
		const status = await createRealTailscale({ exec: answer(stdout) }).status();
		expect(TailscaleStatus.safeParse(status).success).toBe(true);
		expect(status).toMatchObject({ installed: true, backend: "unknown" });
	});

	test("an answer over 8 MiB is not parsed", async () => {
		const huge = JSON.stringify({
			BackendState: "Running",
			x: "a".repeat(9_000_000),
		});
		const status = await createRealTailscale({ exec: answer(huge) }).status();
		expect(status.backend).toBe("unknown");
		expect(status.health).toEqual(["Tailscale's answer was too large to read"]);
	});

	test("untrusted values are dropped, not passed on", async () => {
		const hostile = {
			BackendState: "Running",
			AuthURL: "http://evil.example/login",
			Version: "1.0; rm -rf /",
			Health: ["ok\u0000line\nbreak", 5, null, "x".repeat(1000)],
			Self: {
				TailscaleIPs: ["192.168.1.5", "100.64.0.9; id", "100.64.0.9"],
				DNSName: "{file./etc/shadow}.example-tailnet.ts.net.",
			},
			CurrentTailnet: { Name: "a\nb" },
		};
		const status = await createRealTailscale({
			exec: answer(JSON.stringify(hostile)),
		}).status();
		expect(TailscaleStatus.safeParse(status).success).toBe(true);
		expect(status).toMatchObject({
			ipv4: "100.64.0.9",
			dnsName: null,
			tailnet: null,
			authUrl: null,
			version: null,
		});
		expect(status.health).toHaveLength(2);
		expect(status.health[0]).toBe("ok line break");
		expect(status.health[1]).toHaveLength(300);
	});

	test("a running daemon reports the routes of its peers and whether they are accepted", async () => {
		const calls: Array<{ args: string[]; timeoutMs?: number }> = [];
		const driver = createRealTailscale({
			bin: "/usr/bin/tailscale",
			exec: async (_file, args, opts) => {
				calls.push({ args, timeoutMs: opts?.timeoutMs });
				return args[0] === "status"
					? {
							code: 0,
							stdout: fixture("routes/status-peer-routes.json"),
							stderr: "",
						}
					: {
							code: 0,
							stdout: fixture("routes/prefs-route-all-off.json"),
							stderr: "",
						};
			},
		});
		const status = await driver.status();
		expect(TailscaleStatus.safeParse(status).success).toBe(true);
		expect(status.acceptRoutes).toBe(false);
		expect(status.advertisedByPeers).toEqual([
			{
				peer: "reverse-proxy",
				routes: [{ cidr: "10.10.0.0/24", overlaps: [] }],
			},
		]);
		expect(calls).toEqual([
			{ args: ["status", "--json"], timeoutMs: 5000 },
			{ args: ["debug", "prefs"], timeoutMs: 5000 },
		]);
	});

	test("RouteAll on is acceptRoutes true, and the routes stay listed", async () => {
		const driver = createRealTailscale({
			exec: async (_file, args) =>
				args[0] === "status"
					? {
							code: 0,
							stdout: fixture("routes/status-peer-routes.json"),
							stderr: "",
						}
					: {
							code: 0,
							stdout: fixture("routes/prefs-route-all-on.json"),
							stderr: "",
						},
		});
		const status = await driver.status();
		expect(status.acceptRoutes).toBe(true);
		expect(status.advertisedByPeers[0]?.peer).toBe("reverse-proxy");
	});

	test("the routes the host advertises: approved when Self.PrimaryRoutes has them, otherwise waiting", async () => {
		const calls: string[][] = [];
		const driver = createRealTailscale({
			exec: async (_file, args) => {
				calls.push(args);
				return {
					code: 0,
					stdout:
						args[0] === "status"
							? fixture("routes/status-peer-routes.json")
							: fixture("routes/prefs-advertise.json"),
					stderr: "",
				};
			},
		});
		const status = await driver.status();
		expect(TailscaleStatus.safeParse(status).success).toBe(true);
		expect(status.advertised).toEqual([
			{ cidr: "192.168.1.20/32", approved: true, problem: null },
			{ cidr: "192.168.1.32/29", approved: false, problem: null },
		]);
		expect(status.lanCidr).toBeNull();
		expect(status.acceptRoutes).toBe(false);
		// one prefs call serves both reads
		expect(calls).toEqual([
			["status", "--json"],
			["debug", "prefs"],
		]);
	});

	const withPrefs = (prefs: string, code = 0) =>
		createRealTailscale({
			exec: async (_file, args) =>
				args[0] === "status"
					? {
							code: 0,
							stdout: fixture("routes/status-peer-routes.json"),
							stderr: "",
						}
					: { code, stdout: prefs, stderr: code === 0 ? "" : "boom" },
		}).status();

	test("prefs with AdvertiseRoutes null (Go's empty list) advertise nothing, and that is known; Self's primary routes do not count", async () => {
		const status = await withPrefs(fixture("routes/prefs-route-all-off.json"));
		expect(status.advertised).toEqual([]);
		expect(status.advertisedKnown).toBe(true);
		expect(status.advertisedOther).toEqual([]);
		expect(status.advertisedExitNode).toBe(false);
		expect(TailscaleStatus.safeParse(status).success).toBe(true);
	});

	test("an exit node: the default routes are not listed, the other entries are reported apart, nothing is dropped", async () => {
		const status = await withPrefs(fixture("routes/prefs-exit-node.json"));
		expect(TailscaleStatus.safeParse(status).success).toBe(true);
		expect(status.advertised).toEqual([
			{ cidr: "192.168.1.20/32", approved: true, problem: null },
		]);
		expect(status.advertisedExitNode).toBe(true);
		expect(status.advertisedOther).toEqual(["fd00::/64"]);
		expect(status.advertisedKnown).toBe(true);
	});

	test("prefs that cannot be read leave the routes UNKNOWN, not empty: no key, not JSON, a non-list, a failing command, a throw", async () => {
		const unknowns = [
			await withPrefs('{"RouteAll": false}'),
			await withPrefs("not json"),
			await withPrefs('{"RouteAll": false, "AdvertiseRoutes": "10.0.0.0/8"}'),
			await withPrefs("[]"),
			await withPrefs("", 1),
			await createRealTailscale({
				exec: async (_file, args) => {
					if (args[0] === "status")
						return {
							code: 0,
							stdout: fixture("routes/status-peer-routes.json"),
							stderr: "",
						};
					throw new Error("timed out");
				},
			}).status(),
		];
		for (const status of unknowns) {
			expect(status.backend).toBe("running");
			expect(status.advertisedKnown).toBe(false);
			expect(status.advertised).toEqual([]);
			expect(status.advertisedOther).toEqual([]);
			expect(status.advertisedExitNode).toBe(false);
			expect(TailscaleStatus.safeParse(status).success).toBe(true);
		}
	});

	test("a daemon that is not running has no known routes either", async () => {
		for (const state of ["needs-login", "stopped"]) {
			process.env.FAKE_TAILSCALE_STATE = state;
			try {
				const status = await createRealTailscale({ bin: FAKE }).status();
				expect(status.advertised).toEqual([]);
				expect(status.advertisedKnown).toBe(false);
			} finally {
				delete process.env.FAKE_TAILSCALE_STATE;
			}
		}
	});

	test("the fake CLI takes `set --advertise-routes=` and records it, and nothing else of `set`", async () => {
		const log = join(mkdtempSync(join(tmpdir(), "fake-ts-")), "set.log");
		const env = { PATH: process.env.PATH ?? "", FAKE_TAILSCALE_SET_LOG: log };
		const ok = await execFileResult(
			FAKE,
			["set", "--advertise-routes=192.168.1.20/32,192.168.1.32/29"],
			{ env },
		);
		expect(ok.code).toBe(0);
		expect(readFileSync(log, "utf8")).toBe(
			"--advertise-routes=192.168.1.20/32,192.168.1.32/29\n",
		);
		const refused = await execFileResult(FAKE, ["set", "--accept-routes"], {
			env,
		});
		expect(refused.code).toBe(64);
	});

	test("a failing or unreadable prefs answer is acceptRoutes null, not an error", async () => {
		const failed = await createRealTailscale({
			exec: async (_file, args) =>
				args[0] === "status"
					? {
							code: 0,
							stdout: fixture("routes/status-peer-routes.json"),
							stderr: "",
						}
					: { code: 1, stdout: "", stderr: "boom" },
		}).status();
		expect(failed.backend).toBe("running");
		expect(failed.acceptRoutes).toBeNull();
		const garbled = await createRealTailscale({
			exec: async (_file, args) =>
				args[0] === "status"
					? {
							code: 0,
							stdout: fixture("routes/status-peer-routes.json"),
							stderr: "",
						}
					: { code: 0, stdout: "not json", stderr: "" },
		}).status();
		expect(garbled.acceptRoutes).toBeNull();
	});

	test("prefs are not asked of a daemon that is not running", async () => {
		const calls: string[][] = [];
		const status = await createRealTailscale({
			exec: async (_file, args) => {
				calls.push(args);
				return { code: 0, stdout: fixture("stopped.json"), stderr: "" };
			},
		}).status();
		expect(status.backend).toBe("stopped");
		expect(status.acceptRoutes).toBeNull();
		expect(calls).toEqual([["status", "--json"]]);
	});

	test("addresses are only reported while the daemon runs", async () => {
		const stopped = {
			BackendState: "Stopped",
			Self: {
				TailscaleIPs: ["100.64.0.7"],
				DNSName: "neo.example-tailnet.ts.net.",
			},
		};
		const status = await createRealTailscale({
			exec: answer(JSON.stringify(stopped)),
		}).status();
		expect(status).toMatchObject({
			backend: "stopped",
			ipv4: null,
			dnsName: "neo.example-tailnet.ts.net",
		});
	});

	test("the fake CLI refuses every command that would change the tailnet", async () => {
		for (const argv of [
			["up"],
			["login"],
			["set", "--operator=neo"],
			["down"],
			["logout"],
		]) {
			const r = await execFileResult(FAKE, argv);
			expect(r.code).toBe(64);
		}
	});
});
