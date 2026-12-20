import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { StateLockConfig } from "./config.js";
import {
	createOpenHandler,
	createOpenServer,
	cryptsetupOpenArgs,
	type OpenDeps,
	type OpenResponse,
	type Run,
} from "./open.js";
import { formatRecoveryKey, newRecoveryKey } from "./recovery.js";

const SECRET = "correct horse battery staple 9f3a";
const CONFIG: StateLockConfig = {
	version: 1,
	partUuid: "0B8F6A2E-1C3D-4E5F-8A9B-0C1D2E3F4A5B",
	mapper: "neo-state",
	mountPoint: "/srv/neo-state",
};

interface Call {
	cmd: string;
	args: readonly string[];
	stdin?: string;
}

function harness(
	opts: {
		config?: StateLockConfig | null | Error;
		cryptsetupCode?: number;
		systemctlCode?: number;
		mapperExists?: boolean | (() => boolean);
		hold?: Promise<void>;
	} = {},
) {
	const calls: Call[] = [];
	const attempts: string[] = [];
	const audits: string[] = [];
	const run: Run = async (cmd, args, o) => {
		calls.push({ cmd, args, stdin: o?.stdin });
		if (cmd.endsWith("cryptsetup")) {
			if (opts.hold) await opts.hold;
			return { code: opts.cryptsetupCode ?? 0 };
		}
		return { code: opts.systemctlCode ?? 0 };
	};
	const deps: OpenDeps = {
		readConfig: async () => {
			if (opts.config instanceof Error) throw opts.config;
			return opts.config === undefined ? CONFIG : opts.config;
		},
		run,
		exists: async () => {
			const m = opts.mapperExists;
			return typeof m === "function" ? m() : (m ?? false);
		},
		appendAttempt: async (line) => {
			attempts.push(line);
		},
		now: () => new Date("2026-11-26T10:00:00.000Z"),
		audit: (l) => audits.push(l),
	};
	return { deps, calls, attempts, audits };
}

const req = (extra: Record<string, unknown> = {}) => ({
	op: "open",
	secret: SECRET,
	source: "192.168.1.20",
	...extra,
});

describe("the open handler", () => {
	test("a good password opens the volume with the secret on stdin only, then starts the target", async () => {
		const h = harness();
		const r = await createOpenHandler(h.deps).handle(req());
		expect(r).toEqual({ result: "opened" });
		expect(h.calls).toHaveLength(2);
		const [open, start] = h.calls;
		expect(open?.cmd).toBe("/usr/sbin/cryptsetup");
		expect(open?.args).toEqual([
			"open",
			"--type",
			"luks2",
			"--allow-discards",
			"--key-file=-",
			"/dev/disk/by-partuuid/0b8f6a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b",
			"neo-state",
		]);
		expect(open?.stdin).toBe(SECRET);
		expect(start?.cmd).toBe("/usr/bin/systemctl");
		expect(start?.args).toEqual(["start", "--no-block", "neo-unlocked.target"]);
		expect(start?.stdin).toBeUndefined();
	});

	test("the secret is never in any argv, attempt line or audit line", async () => {
		for (const opts of [
			{ cryptsetupCode: 0 },
			{ cryptsetupCode: 2 },
			{ cryptsetupCode: 1 },
			{ mapperExists: true },
			{ config: null },
			{ config: new Error(`boom ${SECRET}`) },
		]) {
			const h = harness(opts);
			const r = await createOpenHandler(h.deps).handle(req());
			const everything = JSON.stringify([
				h.calls.map((c) => [c.cmd, c.args]),
				h.attempts,
				h.audits,
				r,
			]);
			expect(everything, JSON.stringify(opts)).not.toContain(SECRET);
			expect(h.calls.filter((c) => c.stdin !== undefined)).toHaveLength(
				opts.config === undefined && opts.mapperExists === undefined ? 1 : 0,
			);
		}
	});

	test("cryptsetupOpenArgs holds no secret by construction", () => {
		expect(cryptsetupOpenArgs("AB")).not.toContain(SECRET);
		expect(cryptsetupOpenArgs("AB").join(" ")).toContain("--key-file=-");
	});

	test("the recovery key as the kit prints it (dashes, any case) opens: cryptsetup gets the 56 characters, never the dashes", async () => {
		const key = formatRecoveryKey(newRecoveryKey());
		for (const typed of [key, key.toLowerCase(), key.replace(/-/g, " ")]) {
			const h = harness();
			const r = await createOpenHandler(h.deps).handle(req({ secret: typed }));
			expect(r).toEqual({ result: "opened" });
			const open = h.calls[0];
			expect(open?.stdin).toBe(key.replace(/-/g, ""));
			expect(JSON.stringify(open?.args)).not.toContain(key.replace(/-/g, ""));
			expect(JSON.stringify([h.attempts, h.audits])).not.toContain(
				key.replace(/-/g, ""),
			);
		}
	});

	test("a recovery key with a typo is one wrong password: one cryptsetup run, one attempt, the text as typed", async () => {
		const key = formatRecoveryKey(newRecoveryKey());
		const typo = `${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`;
		const h = harness({ cryptsetupCode: 2 });
		const r = await createOpenHandler(h.deps).handle(req({ secret: typo }));
		expect(r).toEqual({ result: "wrong" });
		expect(h.calls.filter((c) => c.cmd.endsWith("cryptsetup"))).toHaveLength(1);
		expect(h.calls[0]?.stdin).toBe(typo);
		expect(h.attempts).toHaveLength(1);
	});

	test("exit code 2 is wrong, and the target is not started", async () => {
		const h = harness({ cryptsetupCode: 2 });
		const r = await createOpenHandler(h.deps).handle(req());
		expect(r).toEqual({ result: "wrong" });
		expect(h.calls.map((c) => c.cmd)).toEqual(["/usr/sbin/cryptsetup"]);
	});

	test("another cryptsetup failure is an error that says the code and not more", async () => {
		const h = harness({ cryptsetupCode: 4 });
		const r = await createOpenHandler(h.deps).handle(req());
		expect(r.result).toBe("error");
		expect(r.message).toBe("cryptsetup failed (exit 4)");
		expect(h.calls.map((c) => c.cmd)).toEqual(["/usr/sbin/cryptsetup"]);
	});

	test("an open volume answers already-open and still starts the target, without touching cryptsetup", async () => {
		const h = harness({ mapperExists: true });
		const r = await createOpenHandler(h.deps).handle(req());
		expect(r).toEqual({ result: "already-open" });
		expect(h.calls.map((c) => c.cmd)).toEqual(["/usr/bin/systemctl"]);
	});

	test("exit code 5 with the mapper there now means already-open (a race with another path)", async () => {
		let n = 0;
		const h = harness({
			cryptsetupCode: 5,
			mapperExists: () => ++n > 1,
		});
		const r = await createOpenHandler(h.deps).handle(req());
		expect(r).toEqual({ result: "already-open" });
		expect(h.calls.map((c) => c.cmd)).toEqual([
			"/usr/sbin/cryptsetup",
			"/usr/bin/systemctl",
		]);
	});

	test("a target that does not start after a good open is an error, so the owner knows to retry", async () => {
		const h = harness({ systemctlCode: 1 });
		const r = await createOpenHandler(h.deps).handle(req());
		expect(r.result).toBe("error");
		expect(r.message).toContain("target did not start");
	});

	test("one open at a time: a second request while the first runs is busy", async () => {
		let release: () => void = () => {};
		const hold = new Promise<void>((res) => {
			release = res;
		});
		const h = harness({ hold });
		const handler = createOpenHandler(h.deps);
		const first = handler.handle(req());
		await new Promise((r) => setTimeout(r, 5));
		const second = await handler.handle(req({ source: "10.0.0.2" }));
		expect(second).toEqual({ result: "busy" });
		release();
		expect(await first).toEqual({ result: "opened" });
		// only one cryptsetup ran
		expect(h.calls.filter((c) => c.cmd.endsWith("cryptsetup"))).toHaveLength(1);
		// and a request after the first finished is served again
		expect((await handler.handle(req())).result).toBe("opened");
	});

	test("no config: error 'state lock not configured' and nothing is run", async () => {
		const h = harness({ config: null });
		const r = await createOpenHandler(h.deps).handle(req());
		expect(r).toEqual({
			result: "error",
			message: "state lock not configured",
		});
		expect(h.calls).toHaveLength(0);
	});

	test("a broken config is an error, never 'not configured', and nothing is run", async () => {
		const h = harness({ config: new Error("INVALID") });
		const r = await createOpenHandler(h.deps).handle(req());
		expect(r.result).toBe("error");
		expect(r.message).toBe("state lock config is invalid");
		expect(h.calls).toHaveLength(0);
	});

	test.each([
		["no secret", { secret: undefined }],
		["empty secret", { secret: "" }],
		["secret too long", { secret: "x".repeat(513) }],
		["wrong op", { op: "close" }],
		["source with a newline", { source: "1.2.3.4\nfake" }],
		["source with a quote", { source: 'a"b' }],
		["source too long", { source: "a".repeat(65) }],
		["no source", { source: undefined }],
	])(
		"a bad request (%s) runs nothing and records nothing",
		async (_n, extra) => {
			const h = harness();
			const r = await createOpenHandler(h.deps).handle(req(extra));
			expect(r.result).toBe("error");
			expect(h.calls).toHaveLength(0);
			expect(h.attempts).toHaveLength(0);
		},
	);

	test("a non-object request is refused", async () => {
		const h = harness();
		for (const raw of [null, "open", 5, []]) {
			expect((await createOpenHandler(h.deps).handle(raw)).result).toBe(
				"error",
			);
		}
		expect(h.calls).toHaveLength(0);
	});

	test("every request that names a source writes one attempt line: time, source, result, nothing else", async () => {
		const h = harness({ cryptsetupCode: 2 });
		await createOpenHandler(h.deps).handle(req({ source: "ssh:10.0.0.5" }));
		expect(h.attempts.map((l) => JSON.parse(l))).toEqual([
			{
				at: "2026-11-26T10:00:00.000Z",
				source: "ssh:10.0.0.5",
				result: "wrong",
			},
		]);
		const h2 = harness({ config: null });
		await createOpenHandler(h2.deps).handle(req({ source: "console" }));
		expect(h2.attempts.map((l) => JSON.parse(l).result)).toEqual(["error"]);
	});

	test("a failing attempts file does not change the answer", async () => {
		const h = harness();
		h.deps.appendAttempt = async () => {
			throw new Error("disk full");
		};
		expect(await createOpenHandler(h.deps).handle(req())).toEqual({
			result: "opened",
		});
	});
});

// ---- the socket ----

describe("the socket server", () => {
	let dir: string | undefined;
	let sockets: Socket[] = [];
	let closer: (() => Promise<void>) | undefined;

	afterEach(async () => {
		for (const s of sockets) s.destroy();
		sockets = [];
		await closer?.();
		closer = undefined;
		if (dir) await rm(dir, { recursive: true, force: true });
		dir = undefined;
	});

	async function start(h: ReturnType<typeof harness>, readTimeoutMs?: number) {
		dir = await mkdtemp(join(tmpdir(), "neo-unlock-"));
		const path = join(dir, "open.sock");
		const srv = createOpenServer(h.deps, { readTimeoutMs });
		await new Promise<void>((res) => srv.server.listen(path, res));
		closer = () => new Promise((res) => srv.server.close(() => res()));
		return path;
	}

	function send(path: string, payload: Buffer | string, end = false) {
		return new Promise<{ response: OpenResponse | null; closed: boolean }>(
			(resolve) => {
				const s = connect(path);
				sockets.push(s);
				let buf = "";
				s.on("data", (d) => {
					buf += d.toString();
				});
				s.on("error", () => {});
				s.on("close", () =>
					resolve({
						response: buf.trim() ? (JSON.parse(buf) as OpenResponse) : null,
						closed: true,
					}),
				);
				s.write(payload, () => {
					if (end) s.end();
				});
			},
		);
	}

	test("one JSON line gets one JSON answer", async () => {
		const h = harness();
		const path = await start(h);
		const { response } = await send(path, `${JSON.stringify(req())}\n`);
		expect(response).toEqual({ result: "opened" });
	});

	test("a request ended by EOF without a newline is served", async () => {
		const h = harness();
		const path = await start(h);
		const { response } = await send(path, JSON.stringify(req()), true);
		expect(response).toEqual({ result: "opened" });
	});

	test("an oversize request is closed without an answer and nothing is run", async () => {
		const h = harness();
		const path = await start(h);
		const big = JSON.stringify(req({ secret: "x".repeat(2000) }));
		const { response } = await send(path, `${big}\n`);
		expect(response).toBeNull();
		expect(h.calls).toHaveLength(0);
	});

	test("a request of exactly the limit is still served, one byte more is not", async () => {
		const h = harness();
		const path = await start(h);
		const line = (n: number) => {
			const pad = "x".repeat(n);
			return JSON.stringify(req({ pad }));
		};
		const overhead = line(0).length;
		const fit = `${line(1024 - overhead - 1)}\n`;
		expect(Buffer.byteLength(fit)).toBe(1024);
		expect((await send(path, fit)).response).toEqual({ result: "opened" });
		const over = `${line(1024 - overhead)}\n`;
		expect(Buffer.byteLength(over)).toBe(1025);
		expect((await send(path, over)).response).toBeNull();
	});

	test("garbage is closed without running anything", async () => {
		const h = harness();
		const path = await start(h);
		const { response } = await send(path, "not json\n");
		expect(response).toBeNull();
		expect(h.calls).toHaveLength(0);
	});

	test("a client that never finishes its line is dropped after the read timeout", async () => {
		const h = harness();
		const path = await start(h, 50);
		const { response } = await send(path, '{"op":"open"');
		expect(response).toBeNull();
		expect(h.calls).toHaveLength(0);
	});
});
