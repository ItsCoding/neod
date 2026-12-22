import { mkdtempSync, rmSync, statSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UnlockResult } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	formatRecoveryKey,
	newRecoveryKey,
	recoveryPassphrase,
} from "../statelock/recovery.js";
import {
	codeMatches,
	createOpener,
	hashCode,
	type OpenAnswer,
	type OpenedInfo,
	type OpenerDeps,
	type OpenResult,
	startOpener,
} from "./opener.js";

// Every answer of the opener is a name of the unlock log (compile-time check).
const _sameNames: UnlockResult = "rate-limited" as OpenResult;
void _sameNames;

const DEVICE = "/dev/disk/by-partuuid/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const SECRET = "correct horse battery staple";
const WRONG = "wrong horse battery staple";

interface Fake {
	deps: OpenerDeps;
	calls: { args: string[]; stdin: string }[];
	attempts: string[];
	resumeKeys: string[];
	opened: OpenedInfo[];
	clock: { t: number };
	reencrypting: { on: boolean };
	exitFor: (stdin: string) => number;
	gate: { hold?: Promise<void> };
}

function fake(over: Partial<OpenerDeps> = {}): Fake {
	const f: Fake = {
		calls: [],
		attempts: [],
		resumeKeys: [],
		opened: [],
		clock: { t: Date.parse("2026-12-21T10:00:00Z") },
		reencrypting: { on: false },
		exitFor: (stdin) => (stdin === SECRET ? 0 : 2),
		gate: {},
		deps: undefined as never,
	};
	f.deps = {
		device: DEVICE,
		mapper: "neo-root",
		cryptsetup: async (args, stdin) => {
			f.calls.push({ args, stdin });
			if (f.gate.hold) await f.gate.hold;
			return f.exitFor(stdin);
		},
		appendAttempt: async (line) => {
			f.attempts.push(line);
		},
		now: () => f.clock.t,
		isReencrypting: async () => f.reencrypting.on,
		writeResumeKey: async (s) => {
			f.resumeKeys.push(s);
		},
		writeOpened: async (i) => {
			f.opened.push(i);
		},
		global: { max: 20, windowMs: 900_000 },
		...over,
	};
	return f;
}

const open = (secret: string, source = "192.168.1.20", id?: number) =>
	JSON.stringify({ op: "open", secret, source, ...(id ? { id } : {}) });

describe("the opener", () => {
	test("runs cryptsetup with the secret only on stdin", async () => {
		const f = fake();
		const o = createOpener(f.deps);
		const a = (await o.handle(open(SECRET), false)) as OpenAnswer;
		expect(a.result).toBe("opened");
		expect(f.calls).toHaveLength(1);
		expect(f.calls[0]?.args).toEqual([
			"open",
			"--type",
			"luks2",
			"--allow-discards",
			"--key-file=-",
			DEVICE,
			"neo-root",
		]);
		expect(f.calls[0]?.stdin).toBe(SECRET);
		for (const arg of f.calls[0]?.args ?? []) expect(arg).not.toContain(SECRET);
		o.close();
	});

	test("exit 2 is `wrong`, logged as an attempt line without the secret", async () => {
		const f = fake();
		const o = createOpener(f.deps);
		const a = (await o.handle(
			open(WRONG, "192.168.1.20"),
			false,
		)) as OpenAnswer;
		expect(a).toEqual({ result: "wrong" });
		expect(f.attempts).toHaveLength(1);
		expect(JSON.parse(f.attempts[0] as string)).toEqual({
			at: "2026-12-21T10:00:00.000Z",
			source: "192.168.1.20",
			result: "wrong",
		});
		expect(f.attempts.join("\n")).not.toContain(WRONG);
		expect(o.state()).toBe("locked");
		o.close();
	});

	test("another exit code is `error`, with no text of any kind", async () => {
		const f = fake();
		f.exitFor = () => 5;
		const o = createOpener(f.deps);
		const a = await o.handle(open(SECRET), false);
		expect(a).toEqual({ result: "error" });
		expect(JSON.stringify(a) + f.attempts.join("")).not.toContain(SECRET);
		o.close();
	});

	test("a cryptsetup that cannot run is `error` and the opener goes on", async () => {
		const f = fake({
			cryptsetup: async () => {
				throw new Error(`spawn failed for ${SECRET}`);
			},
		});
		const o = createOpener(f.deps);
		expect(await o.handle(open(SECRET), false)).toEqual({ result: "error" });
		expect(o.state()).toBe("locked");
		expect(f.attempts.join("")).not.toContain(SECRET);
		o.close();
	});

	test("after 20 wrong network tries in 15 minutes every network try is refused, the console is not", async () => {
		const f = fake();
		const o = createOpener(f.deps);
		for (let i = 0; i < 20; i++) {
			// different addresses: the per-address limit is the page's business
			const a = (await o.handle(
				open(WRONG, `192.168.1.${i + 10}`),
				true,
			)) as OpenAnswer;
			expect(a.result).toBe("wrong");
			f.clock.t += 1000;
		}
		const callsBefore = f.calls.length;
		const blocked = (await o.handle(
			open(SECRET, "192.168.1.99"),
			true,
		)) as OpenAnswer;
		expect(blocked.result).toBe("rate-limited");
		expect(blocked.retryAfterS).toBeGreaterThan(800);
		expect(blocked.retryAfterS).toBeLessThanOrEqual(900);
		const ssh = (await o.handle(
			open(SECRET, "ssh:192.168.1.5"),
			false,
		)) as OpenAnswer;
		expect(ssh.result).toBe("rate-limited");
		// not even a correct secret reached cryptsetup
		expect(f.calls.length).toBe(callsBefore);
		expect(
			f.attempts.some((l) => JSON.parse(l).result === "rate-limited"),
		).toBe(true);
		const console_ = (await o.handle(
			open(SECRET, "console"),
			false,
		)) as OpenAnswer;
		expect(console_.result).toBe("opened");
		o.close();
	});

	test("the block ends 15 minutes after the last wrong try", async () => {
		const f = fake();
		const o = createOpener(f.deps);
		for (let i = 0; i < 20; i++) await o.handle(open(WRONG), true);
		expect(((await o.handle(open(SECRET), true)) as OpenAnswer).result).toBe(
			"rate-limited",
		);
		f.clock.t += 900_001;
		expect(((await o.handle(open(SECRET), true)) as OpenAnswer).result).toBe(
			"opened",
		);
		o.close();
	});

	test("wrong tries of the console never count towards the limit", async () => {
		const f = fake();
		const o = createOpener(f.deps);
		for (let i = 0; i < 30; i++) await o.handle(open(WRONG, "console"), false);
		expect(((await o.handle(open(SECRET), true)) as OpenAnswer).result).toBe(
			"opened",
		);
		o.close();
	});

	test("a connection that carries network tries cannot claim to be the console", async () => {
		const f = fake();
		const o = createOpener(f.deps);
		const a = (await o.handle(open(SECRET, "console"), true)) as OpenAnswer;
		expect(a.result).toBe("error");
		expect(f.calls).toHaveLength(0);
		o.close();
	});

	test("a second request while one runs is `busy`", async () => {
		const f = fake();
		let release: () => void = () => {};
		f.gate.hold = new Promise<void>((r) => {
			release = r;
		});
		const o = createOpener(f.deps);
		const first = o.handle(open(SECRET, "192.168.1.20"), true);
		await Promise.resolve();
		const second = (await o.handle(
			open(SECRET, "192.168.1.21"),
			true,
		)) as OpenAnswer;
		expect(second.result).toBe("busy");
		expect(o.state()).toBe("opening");
		release();
		expect(((await first) as OpenAnswer).result).toBe("opened");
		expect(f.calls).toHaveLength(1);
		o.close();
	});

	test("a recovery key with dashes and lower case opens with the 56-character form", async () => {
		const key = newRecoveryKey();
		const f = fake();
		f.exitFor = (stdin) => (stdin === recoveryPassphrase(key) ? 0 : 2);
		const o = createOpener(f.deps);
		const typed = formatRecoveryKey(key).toLowerCase();
		expect(typed).toContain("-");
		const a = (await o.handle(open(typed), true)) as OpenAnswer;
		expect(a.result).toBe("opened");
		expect(f.calls[0]?.stdin).toBe(recoveryPassphrase(key));
		expect(f.calls[0]?.stdin).toHaveLength(56);
		expect(f.opened[0]?.recovered).toBe(true);
		expect(f.attempts.join("")).not.toContain(recoveryPassphrase(key));
		o.close();
	});

	test("an opened volume resolves `done`, writes the marker, and answers already-open afterwards", async () => {
		const f = fake();
		const o = createOpener(f.deps);
		await o.handle(open(SECRET, "ssh:192.168.1.5"), false);
		await expect(o.done).resolves.toEqual({
			at: "2026-12-21T10:00:00.000Z",
			source: "ssh:192.168.1.5",
			recovered: false,
		});
		expect(f.opened).toHaveLength(1);
		expect(o.state()).toBe("opened");
		const again = (await o.handle(open(SECRET), true)) as OpenAnswer;
		expect(again.result).toBe("already-open");
		expect(f.calls).toHaveLength(1);
		o.close();
	});

	test("during an encryption pass the password is kept once, after the open", async () => {
		const f = fake();
		f.reencrypting.on = true;
		const o = createOpener(f.deps);
		await o.handle(open(WRONG), true);
		expect(f.resumeKeys).toEqual([]);
		await o.handle(open(SECRET), true);
		expect(f.resumeKeys).toEqual([SECRET]);
		o.close();
	});

	test("outside a pass nothing is kept", async () => {
		const f = fake();
		const o = createOpener(f.deps);
		await o.handle(open(SECRET), true);
		expect(f.resumeKeys).toEqual([]);
		o.close();
	});

	test("a resume key that cannot be written does not undo the open", async () => {
		const f = fake({
			isReencrypting: async () => true,
			writeResumeKey: async () => {
				throw new Error(`disk full ${SECRET}`);
			},
		});
		const log = vi.fn();
		f.deps.log = log;
		const o = createOpener(f.deps);
		const a = (await o.handle(open(SECRET), true)) as OpenAnswer;
		expect(a.result).toBe("opened");
		expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
		o.close();
	});

	test("a request that is not valid never reaches cryptsetup", async () => {
		const f = fake();
		const o = createOpener(f.deps);
		for (const bad of [
			"not json",
			"[]",
			JSON.stringify({ op: "open", secret: "", source: "x" }),
			JSON.stringify({ op: "open", secret: "a".repeat(2049), source: "x" }),
			JSON.stringify({ op: "open", secret: SECRET, source: "bad source!" }),
			JSON.stringify({ op: "open", secret: SECRET, source: "a".repeat(65) }),
			JSON.stringify({ op: "open", secret: 5, source: "x" }),
			JSON.stringify({ op: "format", secret: SECRET, source: "x" }),
		])
			expect(await o.handle(bad, true)).toEqual({ result: "error" });
		expect(f.calls).toHaveLength(0);
		o.close();
	});

	test("status says locked, opening and opened; ids are echoed", async () => {
		const f = fake();
		const o = createOpener(f.deps);
		expect(
			await o.handle(JSON.stringify({ op: "status", id: 7 }), true),
		).toEqual({
			state: "locked",
			mode: "unlock",
			id: 7,
		});
		const a = (await o.handle(
			open(SECRET, "192.168.1.20", 9),
			true,
		)) as OpenAnswer;
		expect(a).toEqual({ result: "opened", id: 9 });
		expect(await o.handle(JSON.stringify({ op: "status" }), true)).toEqual({
			state: "opened",
			mode: "unlock",
		});
		o.close();
	});

	test("noise lines (busy, rate-limited) are capped; opened and wrong are not", async () => {
		const f = fake({ global: { max: 1, windowMs: 900_000 } });
		const o = createOpener(f.deps);
		await o.handle(open(WRONG), true);
		for (let i = 0; i < 700; i++) await o.handle(open(WRONG), true);
		const noise = f.attempts.filter(
			(l) => JSON.parse(l).result === "rate-limited",
		);
		expect(noise).toHaveLength(500);
		f.clock.t += 1_000_000;
		await o.handle(open(SECRET), true);
		expect(JSON.parse(f.attempts.at(-1) as string).result).toBe("opened");
		o.close();
	});

	test("a mapper that appears by another way resolves `done`", async () => {
		vi.useFakeTimers();
		try {
			let exists = false;
			const f = fake({ mapperExists: async () => exists });
			const o = createOpener(f.deps);
			await vi.advanceTimersByTimeAsync(1500);
			expect(o.state()).toBe("locked");
			exists = true;
			await vi.advanceTimersByTimeAsync(1500);
			expect(o.state()).toBe("opened");
			await expect(o.done).resolves.toMatchObject({ source: "other" });
			o.close();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("the sockets", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "neo-opener-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const ask = (path: string, line: string): Promise<OpenAnswer> =>
		new Promise((resolve, reject) => {
			const c = connect(path);
			c.setEncoding("utf8");
			let got = "";
			c.on("data", (d: string) => {
				got += d;
				if (got.includes("\n")) {
					c.end();
					resolve(JSON.parse(got.trim()));
				}
			});
			c.on("error", reject);
			c.on("connect", () => c.write(`${line}\n`));
		});

	test("the socket is 0600 and answers one line per request", async () => {
		const f = fake({ socketPath: join(dir, "open.sock") });
		const s = startOpener(f.deps);
		await new Promise((r) => s.server.once("listening", r));
		await new Promise((r) => setTimeout(r, 50));
		expect(statSync(join(dir, "open.sock")).mode & 0o777).toBe(0o600);
		expect(
			await ask(join(dir, "open.sock"), open(WRONG, "ssh:192.168.1.5")),
		).toEqual({ result: "wrong" });
		expect(
			await ask(join(dir, "open.sock"), open(SECRET, "ssh:192.168.1.5")),
		).toEqual({ result: "opened" });
		await expect(s.done).resolves.toMatchObject({ source: "ssh:192.168.1.5" });
		await s.close();
	});

	test("an attached stream (the page's socket pair) serves several requests and may not be the console", async () => {
		const f = fake({ socketPath: join(dir, "open.sock") });
		const s = startOpener(f.deps);
		const pair = join(dir, "pair.sock");
		let serverSide: Socket | undefined;
		const helper = createServer((sock) => {
			serverSide = sock;
			s.attach(sock);
		});
		await new Promise<void>((r) => helper.listen(pair, r));
		const client = connect(pair);
		client.setEncoding("utf8");
		const lines: string[] = [];
		client.on("data", (d: string) =>
			lines.push(...d.split("\n").filter(Boolean)),
		);
		await new Promise((r) => client.once("connect", r));
		client.write(
			`${open(SECRET, "console", 1)}\n${open(WRONG, "192.168.1.20", 2)}\n`,
		);
		await vi.waitFor(() => expect(lines).toHaveLength(2));
		const byId = Object.fromEntries(
			lines.map((l) => [JSON.parse(l).id ?? "none", JSON.parse(l)]),
		);
		expect(byId[1]).toMatchObject({ result: "error" });
		expect(byId[2]).toMatchObject({ result: "wrong" });
		client.destroy();
		serverSide?.destroy();
		helper.close();
		await s.close();
	});
});

describe("set-password mode (in-place encryption)", () => {
	const PW = "a-new-disk-password";
	const CODE = "K7QM-2XRD-9HWT-5BCF";
	const setPw = (
		secret: string,
		source = "console",
		id?: number,
		code?: string,
	) =>
		JSON.stringify({
			op: "set-password",
			secret,
			source,
			...(id ? { id } : {}),
			...(code !== undefined ? { code } : {}),
		});
	function pwFake(ok = true) {
		const got: string[] = [];
		const f = fake({
			mode: "set-password",
			codeHash: hashCode(CODE),
			setPassword: async (pw) => {
				got.push(pw);
				return ok;
			},
		});
		return { f, got };
	}
	test("status names the mode", async () => {
		const { f } = pwFake();
		const o = createOpener(f.deps);
		expect(await o.handle(JSON.stringify({ op: "status" }), true)).toEqual({
			state: "locked",
			mode: "set-password",
		});
		o.close();
	});
	test("takes one valid password: opening, then opened with the marker, and never opens by cryptsetup", async () => {
		const { f, got } = pwFake();
		const o = createOpener(f.deps);
		const a = (await o.handle(
			setPw(PW, "192.168.1.20", 4, CODE),
			true,
		)) as OpenAnswer;
		expect(a).toEqual({ result: "opened", id: 4 });
		expect(got).toEqual([PW]);
		expect(f.opened).toHaveLength(1);
		expect(f.calls).toEqual([]);
		expect(o.state()).toBe("opened");
		expect((await o.done).source).toBe("192.168.1.20");
		o.close();
	});
	test("a second request is busy, whatever the first one did", async () => {
		const { f, got } = pwFake(false);
		const o = createOpener(f.deps);
		expect(await o.handle(setPw(PW), false)).toMatchObject({ result: "error" });
		expect(o.state()).toBe("locked");
		expect(await o.handle(setPw(PW), false)).toMatchObject({ result: "busy" });
		expect(got).toEqual([PW]);
		o.close();
	});
	test("a password that breaks a rule is refused with the rule, and never reaches setPassword", async () => {
		const { f, got } = pwFake();
		const o = createOpener(f.deps);
		expect(await o.handle(setPw("short"), false)).toEqual({
			result: "error",
			reason: "too-short",
		});
		expect(got).toEqual([]);
		// the try is not used up: a valid one still goes through
		expect(await o.handle(setPw(PW), false)).toMatchObject({
			result: "opened",
		});
		o.close();
	});
	test("a throwing setPassword is an error, not a crash", async () => {
		const f = fake({
			mode: "set-password",
			setPassword: async () => {
				throw new Error("boom");
			},
		});
		const o = createOpener(f.deps);
		expect(await o.handle(setPw(PW), false)).toMatchObject({ result: "error" });
		expect(o.state()).toBe("locked");
		o.close();
	});
	test("a script that ended without an answer of its own is an error that says the program starts again (review minor 1)", async () => {
		const f = fake({
			mode: "set-password",
			setPassword: async () => "restart",
		});
		const o = createOpener(f.deps);
		const a = await o.handle(setPw(PW), false);
		expect(a).toEqual({ result: "error", restart: true });
		expect(o.state()).toBe("locked");
		// a plain refusal says nothing of the kind
		const g = createOpener(
			fake({ mode: "set-password", setPassword: async () => false }).deps,
		);
		expect(await g.handle(setPw(PW), false)).toEqual({ result: "error" });
		o.close();
		g.close();
	});
	test("a plain open is an error in this mode, and set-password is an error in the unlock mode", async () => {
		const { f } = pwFake();
		const o = createOpener(f.deps);
		expect(await o.handle(open(SECRET), false)).toMatchObject({
			result: "error",
		});
		expect(f.calls).toEqual([]);
		o.close();
		const u = createOpener(fake().deps);
		expect(await u.handle(setPw(PW), false)).toMatchObject({ result: "error" });
		u.close();
	});
	test("the password is not written to the attempts file", async () => {
		const { f } = pwFake();
		const o = createOpener(f.deps);
		await o.handle(setPw(PW), false);
		expect(f.attempts.join("\n")).not.toContain(PW);
		o.close();
	});
});

describe("the one-time code of an in-place encryption request", () => {
	const CODE = "K7QM-2XRD-9HWT-5BCF";
	const PW = "a-new-disk-password";
	const NET = "192.168.1.20";
	const setPw = (source: string, code?: string, secret = PW) =>
		JSON.stringify({
			op: "set-password",
			secret,
			source,
			...(code !== undefined ? { code } : {}),
		});
	function rig(over: Partial<OpenerDeps> = {}) {
		const got: string[] = [];
		const f = fake({
			mode: "set-password",
			codeHash: hashCode(CODE),
			setPassword: async (pw) => {
				got.push(pw);
				return true;
			},
			...over,
		});
		return { f, got };
	}

	test("hashCode is sha256 of the 16 characters, in any case and with or without the dash", () => {
		expect(hashCode("K7QM2XRD9HWT5BCF")).toBe(hashCode("k7qm-2xrd-9hwt-5bcf"));
		expect(hashCode(" K7QM 2XRD 9HWT 5BCF ")).toBe(
			hashCode("K7QM2XRD9HWT5BCF"),
		);
		expect(hashCode("K7QM2XRD9HWT5BCF")).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(hashCode("K7QM2XRD9HWT5BCF")).not.toBe(hashCode("K7QM2XRD9HWT5BCG"));
		expect(codeMatches(hashCode(CODE), "k7qm2xrd9hwt5bcf")).toBe(true);
		expect(codeMatches(hashCode(CODE), "K7QM2XRD9HWT5BCG")).toBe(false);
		expect(codeMatches(hashCode(CODE), "")).toBe(false);
		// a malformed expected value never matches
		expect(codeMatches("sha256:nope", CODE)).toBe(false);
	});

	test("the page and ssh need the code: without it, or with a wrong one, nothing is set", async () => {
		const { f, got } = rig();
		const o = createOpener(f.deps);
		for (const source of [NET, "ssh:192.168.1.30"]) {
			expect(await o.handle(setPw(source), true)).toMatchObject({
				result: "wrong",
			});
			expect(await o.handle(setPw(source, "AAAA-BBBB"), true)).toMatchObject({
				result: "wrong",
			});
		}
		expect(got).toEqual([]);
		expect(o.state()).toBe("locked");
		o.close();
	});

	test("a wrong code does not use up the one request of the boot: the right code still sets the password", async () => {
		const { f, got } = rig();
		const o = createOpener(f.deps);
		expect(await o.handle(setPw(NET, "AAAA-BBBB"), true)).toMatchObject({
			result: "wrong",
		});
		expect(
			await o.handle(setPw(NET, "k7qm-2xrd-9hwt-5bcf"), true),
		).toMatchObject({
			result: "opened",
		});
		expect(got).toEqual([PW]);
		o.close();
	});

	test("the right code with a password that breaks a rule gives the rule, and the code stays valid", async () => {
		const { f, got } = rig();
		const o = createOpener(f.deps);
		expect(await o.handle(setPw(NET, CODE, "short"), true)).toEqual({
			result: "error",
			reason: "too-short",
		});
		expect(await o.handle(setPw(NET, CODE), true)).toMatchObject({
			result: "opened",
		});
		expect(got).toEqual([PW]);
		o.close();
	});

	test("the console is the keyboard at the machine: no code needed, with a hash or without", async () => {
		const withHash = rig();
		const a = createOpener(withHash.f.deps);
		expect(await a.handle(setPw("console"), false)).toMatchObject({
			result: "opened",
		});
		a.close();
		const without = rig({ codeHash: null });
		const b = createOpener(without.f.deps);
		expect(await b.handle(setPw("console"), false)).toMatchObject({
			result: "opened",
		});
		b.close();
	});

	test("no hash (none was left, or it was malformed): the page and ssh are refused outright, the console still works", async () => {
		const { f, got } = rig({ codeHash: null });
		const o = createOpener(f.deps);
		expect(await o.handle(setPw(NET, CODE), true)).toMatchObject({
			result: "error",
		});
		expect(await o.handle(setPw("ssh:192.168.1.30", CODE), true)).toMatchObject(
			{ result: "error" },
		);
		expect(got).toEqual([]);
		expect(await o.handle(setPw("console"), false)).toMatchObject({
			result: "opened",
		});
		o.close();
	});

	test("wrong codes count against the global limit of the network, like wrong unlock passwords; the console is exempt", async () => {
		const { f, got } = rig({ global: { max: 3, windowMs: 900_000 } });
		const o = createOpener(f.deps);
		for (let i = 0; i < 3; i++) {
			expect(await o.handle(setPw(NET, `WRONG-${i}`), true)).toMatchObject({
				result: "wrong",
			});
		}
		// the limit is reached: even the right code is refused from the network now
		const limited = (await o.handle(setPw(NET, CODE), true)) as OpenAnswer;
		expect(limited.result).toBe("rate-limited");
		expect(limited.retryAfterS).toBeGreaterThan(0);
		expect(got).toEqual([]);
		// after the window it works again
		f.clock.t += 900_001;
		expect(await o.handle(setPw(NET, CODE), true)).toMatchObject({
			result: "opened",
		});
		o.close();
		// and the console is never locked out by them
		const again = rig({ global: { max: 1, windowMs: 900_000 } });
		const c = createOpener(again.f.deps);
		await c.handle(setPw(NET, "WRONG"), true);
		expect(await c.handle(setPw("console"), false)).toMatchObject({
			result: "opened",
		});
		c.close();
	});

	test("neither the code nor the password is written to the attempts file, and a try is logged as `wrong`", async () => {
		const { f } = rig();
		const o = createOpener(f.deps);
		await o.handle(setPw(NET, "AAAA-BBBB"), true);
		await o.handle(setPw(NET, CODE), true);
		const text = f.attempts.join("\n");
		expect(text).not.toContain("AAAA");
		expect(text).not.toContain(CODE);
		expect(text).not.toContain(PW);
		expect(f.attempts.map((l) => JSON.parse(l).result)).toEqual([
			"wrong",
			"opened",
		]);
		o.close();
	});

	test("a code that is not a string, or too long, makes the request an error", async () => {
		const { f } = rig();
		const o = createOpener(f.deps);
		for (const code of [5, null, "x".repeat(65)]) {
			expect(
				await o.handle(
					JSON.stringify({
						op: "set-password",
						secret: PW,
						source: NET,
						code,
					}),
					true,
				),
			).toEqual({ result: "error" });
		}
		o.close();
	});
});
