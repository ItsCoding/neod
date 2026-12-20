import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	type ConnectOutcome,
	FALLBACK_PORTS,
	type HttpsAsk,
	httpsHead,
	isLocalAddress,
	PING_BIN,
	type PingExec,
	type PingOutcome,
	ProbeFailure,
	Prober,
	type ProberDeps,
	type ProbeTarget,
	PUBLIC_FALLBACK_PORTS,
	ping,
	tcpConnect,
} from "./probes.js";

const net = {
	ownAddresses: () => ["192.168.1.5"],
	attached: () => [
		{ cidr: "192.168.1.0/24", kind: "lan" as const, name: "br0" },
		{ cidr: "172.17.0.0/16", kind: "docker" as const, name: "docker0" },
	],
};

const target = (over: Partial<ProbeTarget>): ProbeTarget => ({
	kind: "tcp",
	host: null,
	port: null,
	url: null,
	query: null,
	timeoutMs: 3000,
	...over,
});

const prober = (over: Partial<ProberDeps> = {}) =>
	new Prober({ net, now: () => 0, clock: () => 0, ...over });

describe("tcp probe", () => {
	test("a connect that succeeds is up with its time; refused and timeout are failures with plain words", async () => {
		const connect = vi.fn(
			async (): Promise<ConnectOutcome> => ({ ok: true, ms: 12.5 }),
		);
		const t = target({ kind: "tcp", host: "192.168.1.20", port: 443 });
		expect(await prober({ connect }).probe(t)).toMatchObject({
			outcome: "ok",
			latencyMs: 12.5,
			via: null,
		});
		expect(connect).toHaveBeenCalledWith(
			"192.168.1.20",
			443,
			3000,
			expect.anything(),
		);
		for (const [error, text] of [
			["refused", /refused/],
			["timeout", /No answer/],
			["unreachable", /cannot be reached/],
		] as const) {
			const result = await prober({
				connect: async () => ({ ok: false, error, ms: 1 }),
			}).probe(t);
			expect(result).toMatchObject({ outcome: "fail", error });
			expect(result.detail).toMatch(text);
		}
	});

	test("an address the policy forbids is never dialled", async () => {
		const connect = vi.fn();
		for (const host of [
			"127.0.0.1",
			"169.254.169.254",
			"192.168.1.5",
			"172.17.0.2",
		]) {
			const result = await prober({ connect }).probe(
				target({ kind: "tcp", host, port: 80 }),
			);
			expect(result, host).toMatchObject({ outcome: "fail", error: "policy" });
		}
		expect(connect).not.toHaveBeenCalled();
	});

	test("a name that resolves to a forbidden address is refused, and the answer is dialled, not the name", async () => {
		const connect = vi.fn(
			async (_ip: string): Promise<ConnectOutcome> => ({ ok: true, ms: 1 }),
		);
		const bad = await prober({
			connect,
			resolve4: async () => ["8.8.8.8", "127.0.0.1"],
		}).probe(target({ kind: "tcp", host: "rebind.example", port: 80 }));
		expect(bad).toMatchObject({ outcome: "fail", error: "policy" });
		expect(connect).not.toHaveBeenCalled();
		await prober({ connect, resolve4: async () => ["9.9.9.9"] }).probe(
			target({ kind: "tcp", host: "good.example", port: 80 }),
		);
		expect(connect.mock.calls[0]?.[0]).toBe("9.9.9.9");
	});

	test("a name that does not resolve is a dns failure", async () => {
		const result = await prober({
			resolve4: async () => {
				throw new Error("ENOTFOUND");
			},
		}).probe(target({ kind: "tcp", host: "nope.example", port: 80 }));
		expect(result).toMatchObject({ outcome: "fail", error: "dns" });
	});
});

describe("icmp probe", () => {
	const t = target({ kind: "icmp", host: "1.1.1.1" });

	test("a reply is up via icmp", async () => {
		const result = await prober({
			ping: async () => ({ kind: "reply", ms: 9.4 }),
		}).probe(t);
		expect(result).toMatchObject({
			outcome: "ok",
			latencyMs: 9.4,
			via: "icmp",
		});
	});

	test("no reply is a failure via icmp and does not fall back", async () => {
		const connect = vi.fn();
		const result = await prober({
			ping: async () => ({ kind: "noreply" }),
			connect,
		}).probe(t);
		expect(result).toMatchObject({ outcome: "fail", via: "icmp" });
		expect(connect).not.toHaveBeenCalled();
	});

	test("when ping cannot run, a public address is tried on 443 only and only an accepted connection counts", async () => {
		const seen: number[] = [];
		const unavailable = async (): Promise<PingOutcome> => ({
			kind: "unavailable",
			why: "no permission",
		});
		const accepted = await prober({
			ping: unavailable,
			connect: async (_ip, port) => {
				seen.push(port);
				return { ok: true, ms: 6 };
			},
		}).probe(t);
		expect(seen).toEqual([...PUBLIC_FALLBACK_PORTS]);
		expect(accepted).toMatchObject({ outcome: "ok", latencyMs: 6, via: "tcp" });
		// a router that rejects or answers for the address itself must not keep the internet up
		const refused = await prober({
			ping: unavailable,
			connect: async () => ({ ok: false, error: "refused", ms: 4 }),
		}).probe(t);
		expect(refused).toMatchObject({ outcome: "fail", via: "tcp" });
	});

	test("on a local network TCP connects to 443, 53 and 80 answer for ping, and a refused port proves the host is up", async () => {
		const seen: number[] = [];
		const result = await prober({
			ping: async () => ({ kind: "unavailable", why: "no permission" }),
			connect: async (_ip, port) => {
				seen.push(port);
				return port === 443
					? { ok: false, error: "refused", ms: 4 }
					: { ok: false, error: "timeout", ms: 3000 };
			},
		}).probe(target({ kind: "icmp", host: "192.168.1.1" }));
		expect(seen.sort()).toEqual([...FALLBACK_PORTS].sort());
		expect(result).toMatchObject({ outcome: "ok", latencyMs: 4, via: "tcp" });
	});

	test("which addresses are local", () => {
		for (const ip of ["10.0.0.5", "172.16.0.1", "172.31.255.1", "192.168.1.1"])
			expect(isLocalAddress(ip)).toBe(true);
		for (const ip of ["1.1.1.1", "172.32.0.1", "172.15.0.1", "192.169.0.1"])
			expect(isLocalAddress(ip)).toBe(false);
		expect(isLocalAddress("100.100.1.1")).toBe(true);
		expect(isLocalAddress("100.128.0.1")).toBe(false);
	});

	test("with every fallback port silent the host is down; with every one unreachable it says so", async () => {
		const unavailable = async (): Promise<PingOutcome> => ({
			kind: "unavailable",
			why: "x",
		});
		expect(
			await prober({
				ping: unavailable,
				connect: async () => ({ ok: false, error: "timeout", ms: 1 }),
			}).probe(t),
		).toMatchObject({ outcome: "fail", error: "timeout", via: "tcp" });
		expect(
			await prober({
				ping: unavailable,
				connect: async () => ({ ok: false, error: "unreachable", ms: 1 }),
			}).probe(t),
		).toMatchObject({ outcome: "fail", error: "unreachable", via: "tcp" });
	});

	test("ping is not tried again for ten minutes after it turned out not to work, then it is", async () => {
		let clock = 0;
		const pinger = vi.fn(
			async (): Promise<PingOutcome> => ({ kind: "unavailable", why: "x" }),
		);
		const p = prober({
			clock: () => clock,
			ping: pinger,
			connect: async () => ({ ok: true, ms: 2 }),
		});
		await p.probe(t);
		await p.probe(t);
		expect(pinger).toHaveBeenCalledTimes(1);
		clock = 10 * 60_000 + 1;
		await p.probe(t);
		expect(pinger).toHaveBeenCalledTimes(2);
	});

	test("a forbidden address is refused before ping is started", async () => {
		const pinger = vi.fn();
		const result = await prober({ ping: pinger }).probe(
			target({ kind: "icmp", host: "127.0.0.1" }),
		);
		expect(result).toMatchObject({ outcome: "fail", error: "policy" });
		expect(pinger).not.toHaveBeenCalled();
	});
});

describe("ping (the system binary)", () => {
	const run = (code: number | null, stdout = "", stderr = ""): PingExec =>
		vi.fn(async () => ({ code, stdout, stderr }));

	test("runs one echo with an argv, the literal last, and reads the time", async () => {
		const exec = run(
			0,
			"64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=11.8 ms\n",
		);
		expect(await ping("1.1.1.1", 3000, exec)).toEqual({
			kind: "reply",
			ms: 11.8,
		});
		expect(exec).toHaveBeenCalledWith(
			PING_BIN,
			["-c", "1", "-n", "-W", "3", "1.1.1.1"],
			4500,
		);
	});

	test("rounds the wait up to whole seconds, at least one", async () => {
		const exec = run(0, "time=0.4 ms");
		await ping("1.1.1.1", 500, exec);
		expect(vi.mocked(exec).mock.calls[0]?.[1]).toContain("1");
		await ping("1.1.1.1", 2500, exec);
		expect(vi.mocked(exec).mock.calls[1]?.[1]).toEqual([
			"-c",
			"1",
			"-n",
			"-W",
			"3",
			"1.1.1.1",
		]);
	});

	test("exit 1 is no reply; exit 2, another code or a missing binary say ping cannot be used", async () => {
		expect(await ping("1.1.1.1", 1000, run(1))).toEqual({ kind: "noreply" });
		expect(
			(
				await ping(
					"1.1.1.1",
					1000,
					run(2, "", "ping: socket: Operation not permitted"),
				)
			).kind,
		).toBe("unavailable");
		expect((await ping("1.1.1.1", 1000, run(null))).kind).toBe("unavailable");
		expect(
			(
				await ping("1.1.1.1", 1000, async () => {
					throw new Error("ENOENT");
				})
			).kind,
		).toBe("unavailable");
	});

	test("never runs for anything but a strict IPv4 literal (an option or a shell word cannot get in)", async () => {
		const exec = run(0);
		for (const bad of [
			"-f",
			"1.1.1.1; reboot",
			"example.com",
			"1.1.1.1 -s 9",
			"01.1.1.1",
		])
			expect((await ping(bad, 1000, exec)).kind, bad).toBe("unavailable");
		expect(exec).not.toHaveBeenCalled();
	});
});

describe("https probe", () => {
	const t = target({
		kind: "https",
		url: "https://example.com/health?x=1",
		timeoutMs: 2500,
	});

	test("any answer below 500 is up (204, 301, 404), a 5xx is down; the pinned address is dialled with the host name", async () => {
		const https = vi.fn(async () => ({ status: 204, ms: 31 }));
		const result = await prober({
			https,
			resolve4: async () => ["93.184.216.34"],
		}).probe(t);
		expect(result).toMatchObject({ outcome: "ok", latencyMs: 31 });
		expect(https).toHaveBeenCalledWith(
			{
				ip: "93.184.216.34",
				port: 443,
				hostname: "example.com",
				path: "/health?x=1",
				timeoutMs: 2500,
			},
			expect.anything(),
		);
		for (const status of [301, 404]) {
			expect(
				await prober({
					https: async () => ({ status, ms: 5 }),
					resolve4: async () => ["93.184.216.34"],
				}).probe(t),
			).toMatchObject({ outcome: "ok" });
		}
		const down = await prober({
			https: async () => ({ status: 503, ms: 5 }),
			resolve4: async () => ["93.184.216.34"],
		}).probe(t);
		expect(down).toMatchObject({ outcome: "fail", error: "http" });
		expect(down.detail).toBe("The server answered 503");
	});

	test("a target that declares its status is up only on exactly that status: a captive portal's 200 or 302 is down", async () => {
		const expecting = { ...t, expectStatus: 204 };
		const run = (status: number) =>
			prober({
				https: async () => ({ status, ms: 5 }),
				resolve4: async () => ["93.184.216.34"],
			}).probe(expecting);
		expect(await run(204)).toMatchObject({ outcome: "ok" });
		for (const status of [200, 302, 404, 503]) {
			const down = await run(status);
			expect(down).toMatchObject({ outcome: "fail", error: "http" });
			expect(down.detail).toBe(`The server answered ${status}, not 204`);
		}
	});

	test("a port in the URL is dialled and sent in the request", async () => {
		const https = vi.fn(async (_ask: HttpsAsk) => ({ status: 200, ms: 1 }));
		await prober({ https }).probe(
			target({ kind: "https", url: "https://192.168.1.1:8443/" }),
		);
		expect(https.mock.calls[0]?.[0]).toMatchObject({
			ip: "192.168.1.1",
			port: 8443,
			path: "/",
		});
	});

	test("a URL whose host is metadata, loopback or an own address is refused and nothing is dialled", async () => {
		const https = vi.fn();
		for (const url of [
			"https://169.254.169.254/latest/meta-data",
			"https://2130706433/",
			"https://192.168.1.5/",
			"https://localhost/",
		]) {
			const result = await prober({ https }).probe(
				target({ kind: "https", url }),
			);
			expect(result, url).toMatchObject({ outcome: "fail", error: "policy" });
		}
		expect(https).not.toHaveBeenCalled();
	});

	test("a certificate or timeout failure of the request is carried as a plain failure", async () => {
		for (const [error, text] of [
			["tls", /certificate/],
			["timeout", /No answer/],
		] as const) {
			const result = await prober({
				resolve4: async () => ["93.184.216.34"],
				https: async () => {
					throw new ProbeFailure(
						error,
						error === "tls"
							? "The certificate was not accepted"
							: "No answer in time",
					);
				},
			}).probe(t);
			expect(result).toMatchObject({ outcome: "fail", error });
			expect(result.detail).toMatch(text);
		}
	});

	test("a request function that throws something else is a failed probe, never a crash", async () => {
		const result = await prober({
			resolve4: async () => ["93.184.216.34"],
			https: async () => {
				throw new Error("boom with /secret/path");
			},
		}).probe(t);
		expect(result).toMatchObject({ outcome: "fail", error: "failed" });
		expect(result.detail).not.toContain("secret");
	});
});

describe("dns probe", () => {
	test("asks the host's own resolver when no server is given, a named one when it is", async () => {
		const dns = vi.fn(async () => ({ ms: 7 }));
		const own = await prober({ dns }).probe(
			target({ kind: "dns", host: null, query: "example.com" }),
		);
		expect(own).toMatchObject({ outcome: "ok", latencyMs: 7 });
		expect(dns).toHaveBeenLastCalledWith(
			null,
			"example.com",
			3000,
			expect.anything(),
		);
		await prober({ dns }).probe(
			target({ kind: "dns", host: "9.9.9.9", query: "example.com" }),
		);
		expect(dns).toHaveBeenLastCalledWith(
			"9.9.9.9",
			"example.com",
			3000,
			expect.anything(),
		);
	});

	test("a resolver address the policy forbids is not asked; a failed lookup is a failure with its kind", async () => {
		const dns = vi.fn();
		expect(
			await prober({ dns }).probe(
				target({ kind: "dns", host: "127.0.0.53", query: "example.com" }),
			),
		).toMatchObject({ outcome: "fail", error: "policy" });
		expect(dns).not.toHaveBeenCalled();
		const result = await prober({
			dns: async () => {
				throw new ProbeFailure("dns", "The resolver does not know that name");
			},
		}).probe(target({ kind: "dns", host: null, query: "example.com" }));
		expect(result).toMatchObject({ outcome: "fail", error: "dns" });
	});
});

describe("the real primitives", () => {
	let server: Server | undefined;
	afterEach(async () => {
		await new Promise<void>((resolve) =>
			server ? server.close(() => resolve()) : resolve(),
		);
		server = undefined;
	});
	const listen = async (): Promise<number> => {
		// Read and drop whatever arrives (a TLS hello) so that the end of the client's connection is seen and closes ours.
		server = createServer((socket) => {
			socket.on("error", () => {});
			socket.resume();
		});
		await new Promise<void>((resolve) =>
			server?.listen(0, "127.0.0.1", resolve),
		);
		const address = server.address();
		return typeof address === "object" && address ? address.port : 0;
	};

	test("tcpConnect reaches a listening port and is refused by a closed one", async () => {
		const port = await listen();
		const up = await tcpConnect("127.0.0.1", port, 1000);
		expect(up.ok).toBe(true);
		await new Promise<void>((resolve) => server?.close(() => resolve()));
		server = undefined;
		const down = await tcpConnect("127.0.0.1", port, 1000);
		expect(down).toMatchObject({ ok: false, error: "refused" });
	});

	test("httpsHead against a server that never speaks TLS ends at the timeout with a plain failure", async () => {
		const port = await listen();
		const started = Date.now();
		await expect(
			httpsHead({
				ip: "127.0.0.1",
				port,
				hostname: "example.com",
				path: "/",
				timeoutMs: 300,
			}),
		).rejects.toMatchObject({ error: "timeout" });
		expect(Date.now() - started).toBeLessThan(2000);
	});

	test("httpsHead against a closed port is refused", async () => {
		const port = await listen();
		await new Promise<void>((resolve) => server?.close(() => resolve()));
		server = undefined;
		await expect(
			httpsHead({
				ip: "127.0.0.1",
				port,
				hostname: "example.com",
				path: "/",
				timeoutMs: 1000,
			}),
		).rejects.toMatchObject({ error: "refused" });
	});
});
