import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunScriptOptions } from "@neo/host";
import { describe, expect, it, vi } from "vitest";
import { encodeProjectDir } from "./locate.js";
import {
	PROBE_SCRIPT,
	parseProbe,
	probeSession,
	resolveProbe,
	siblingTranscript,
	transcriptOf,
} from "./probe.js";

const UUID = "11111111-1111-4111-8111-111111111111";
const out = (lines: string[]) => [...lines, "end", ""].join("\n");
const reg = (over: Record<string, unknown> = {}) =>
	`reg ${JSON.stringify({ pid: 102, sessionId: UUID, cwd: "/work/demo", startedAt: 1, status: "busy", version: "2.1.349", ...over })}`;

describe("pane id and transcript path", () => {
	it("reads the tmux server pid after the pane id", () => {
		expect(parseProbe(out(["pane 100 %3 4242"])).panes).toEqual([
			{ id: "%3", pid: 100, serverPid: 4242 },
		]);
		expect(parseProbe(out(["pane 100 %3"])).panes[0]).toMatchObject({
			serverPid: null,
		});
		expect(parseProbe(out(["pane 100 %3 abc"])).panes[0]).toMatchObject({
			id: "%3",
			serverPid: null,
		});
		expect(PROBE_SCRIPT).toContain("#{pane_pid} #{pane_id} #{pid}");
	});

	it("reads the pane id and still reads the old pane line", () => {
		expect(parseProbe(out(["pane 100 %3"])).panes).toMatchObject([
			{ pid: 100, id: "%3" },
		]);
		expect(parseProbe(out(["pane 100"])).panes).toMatchObject([
			{ pid: 100, id: null },
		]);
		// a pane id that is there but is none, and a pid that is none, make the line no pane
		expect(parseProbe(out(["pane 100 3"])).panes).toEqual([]);
		expect(parseProbe(out(["pane 100 %1234567"])).panes).toEqual([]);
		expect(PROBE_SCRIPT).toContain("#{pane_pid} #{pane_id}");
		const r = resolveProbe(
			parseProbe(out(["pane 100 %3", reg(), "ps 100 1", "ps 102 100"])),
		);
		expect(r).toMatchObject({ ok: true, paneId: "%3" });
	});

	it("transcriptOf builds the path only for a UUID and a plain cwd", () => {
		expect(transcriptOf("/work/demo", UUID)).toBe(
			`.claude/projects/-work-demo/${UUID}.jsonl`,
		);
		expect(transcriptOf("/w", "../x")).toBeNull();
		expect(transcriptOf("relative", UUID)).toBe(
			`.claude/projects/relative/${UUID}.jsonl`,
		);
		expect(transcriptOf("/work/demo", `${UUID}/../..`)).toBeNull();
	});
});

describe("probe output", () => {
	it("resolves the pane to the live registry entry below it and builds the transcript path", () => {
		const r = resolveProbe(
			parseProbe(
				out(["pane 100", reg(), "ps 100 1", "ps 101 100", "ps 102 101"]),
			),
		);
		expect(r).toEqual({
			ok: true,
			ambiguous: false,
			paneId: null,
			serverPid: null,
			others: [],
			transcript: `.claude/projects/-work-demo/${UUID}.jsonl`,
			session: expect.objectContaining({ pid: 102, status: "busy" }),
		});
	});

	it("says no-pane, pane-process-gone and no-claude-in-pane", () => {
		expect(resolveProbe(parseProbe(out(["pane "])))).toEqual({
			ok: false,
			reason: "no-pane",
		});
		expect(
			resolveProbe(parseProbe(out(["pane 100", reg(), "ps 5 1"]))),
		).toEqual({ ok: false, reason: "pane-process-gone" });
		expect(
			resolveProbe(parseProbe(out(["pane 100", "ps 100 1", "ps 101 100"]))),
		).toEqual({ ok: false, reason: "no-claude-in-pane" });
		expect(
			resolveProbe(
				parseProbe(
					out(["pane 100", reg({ pid: 999 }), "ps 100 1", "ps 999 1"]),
				),
			),
		).toEqual({ ok: false, reason: "no-claude-in-pane" });
	});

	it("ignores broken registry lines and a registry entry of a dead pid", () => {
		const parsed = parseProbe(
			out([
				"pane 100",
				"reg {not json",
				'reg {"pid":-1}',
				reg({ pid: 555 }),
				"ps 100 1",
			]),
		);
		expect(parsed.registry.map((s) => s.pid)).toEqual([555]);
		expect(resolveProbe(parsed)).toEqual({
			ok: false,
			reason: "no-claude-in-pane",
		});
	});

	it("refuses a project folder name the reader would not accept", () => {
		const r = resolveProbe(
			parseProbe(
				out([
					"pane 100",
					reg({ cwd: `/${"a".repeat(300)}` }),
					"ps 100 1",
					"ps 102 100",
				]),
			),
		);
		expect(r).toEqual({ ok: false, reason: "bad-session" });
	});

	it("marks an output without the end line as incomplete", () => {
		expect(parseProbe("pane 1\nps 1 0\n").complete).toBe(false);
		expect(parseProbe("pane 1\nps 1 0\nend\n").complete).toBe(true);
	});

	it("flags two sessions below one pane", () => {
		const r = resolveProbe(
			parseProbe(
				out([
					"pane 100",
					reg({ pid: 101, startedAt: 5 }),
					reg({
						pid: 102,
						startedAt: 9,
						sessionId: "22222222-2222-4222-8222-222222222222",
					}),
					"ps 100 1",
					"ps 101 100",
					"ps 102 101",
				]),
			),
		);
		expect(r).toMatchObject({ ok: true, ambiguous: true });
	});
});

describe("probeSession", () => {
	it("sends only the terminal id and refuses a bad one without running anything", async () => {
		const run = vi.fn(async () => ({
			code: 0,
			stdout: out(["pane "]),
			stderr: "",
		}));
		await probeSession(run, "dev-box", "abcdefghij");
		expect(run).toHaveBeenCalledWith(
			expect.objectContaining({
				target: "dev-box",
				script: PROBE_SCRIPT,
				args: ["abcdefghij"],
				timeoutMs: 10_000,
			}),
		);
		await expect(probeSession(run, undefined, "../x")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			probeSession(run, undefined, "abcdefghi; id"),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("leaves the target out for the host", async () => {
		const run = vi.fn(async (_options: RunScriptOptions) => ({
			code: 0,
			stdout: out([]),
			stderr: "",
		}));
		await probeSession(run, undefined, "abcdefghij");
		expect(run.mock.calls[0]?.[0]).not.toHaveProperty("target");
	});
});

describe("the probe script", () => {
	it("runs under sh and prints the sections in order", () => {
		const home = mkdtempSync(join(tmpdir(), "neo-probe-"));
		try {
			mkdirSync(join(home, ".claude/sessions"), { recursive: true });
			writeFileSync(
				join(home, ".claude/sessions/1.json"),
				`{\n  "pid": ${process.pid},\n  "sessionId": "${UUID}",\n  "cwd": "/work/demo",\n  "status": "idle"\n}\n`,
			);
			const stdout = execFileSync(
				"/bin/sh",
				["-c", PROBE_SCRIPT, "neo-script", "abcdefghij"],
				{ env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" },
			);
			const kinds = stdout
				.split("\n")
				.filter(Boolean)
				.map((l) => l.split(" ")[0]);
			// no neo tmux server here: no pane line, the registry first
			expect(kinds[0]).toBe("reg");
			expect(kinds.lastIndexOf("reg")).toBeLessThan(kinds.indexOf("ps"));
			expect(kinds.at(-1)).toBe("end");
			const parsed = parseProbe(stdout);
			expect(parsed.complete).toBe(true);
			expect(parsed.registry).toHaveLength(1);
			expect(parsed.registry[0]).toMatchObject({
				pid: process.pid,
				status: "idle",
			});
			expect(parsed.ps.length).toBeGreaterThan(0);
			expect(parsed.panes).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("refuses an id with anything but lowercase letters and digits", () => {
		for (const bad of ["", "ab cd", "AB", "a;id", "a$(id)"]) {
			let code = 0;
			try {
				execFileSync("/bin/sh", ["-c", PROBE_SCRIPT, "neo-script", bad], {
					stdio: "pipe",
				});
			} catch (error) {
				code = (error as { status: number }).status;
			}
			expect(code).toBe(2);
		}
	});

	it("lists every pane of the session (`-s`), at most 32", () => {
		expect(PROBE_SCRIPT).toContain("list-panes -s -t");
		expect(PROBE_SCRIPT).toContain("head -n 32");
	});

	it("targets the session with the trailing colon real tmux needs for a pane (`=neo-x` alone finds no pane)", () => {
		expect(PROBE_SCRIPT).toContain('-t "=neo-$id:"');
		expect(PROBE_SCRIPT).not.toMatch(/-t "=neo-\$id"/);
	});
});

describe("the panes of an agent team", () => {
	const A = UUID;
	const B = "22222222-2222-4222-8222-222222222222";
	const rows = ["ps 100 1", "ps 101 100", "ps 200 1", "ps 201 200", "ps 300 1"];
	const team = () =>
		parseProbe(
			out([
				"pane 100 %1 9",
				"pane 200 %2 9",
				"pane 300 %3 9",
				reg({ pid: 101, sessionId: A, status: "idle", startedAt: 1 }),
				reg({
					pid: 201,
					sessionId: B,
					status: "waiting",
					waitingFor: "permission prompt",
					startedAt: 9,
				}),
				...rows,
			]),
		);

	it("picks the lowest pane that runs Claude and lists the other panes' sessions", () => {
		const r = resolveProbe(team());
		expect(r).toMatchObject({
			ok: true,
			paneId: "%1",
			serverPid: 9,
			session: { sessionId: A },
			others: [{ pane: "%2", session: { sessionId: B, status: "waiting" } }],
		});
	});

	it("stays on the followed pane when another pane becomes active", () => {
		// the teammate's entry is the newer one, and still the lead's pane wins when it is the followed one
		expect(resolveProbe(team(), "%1")).toMatchObject({
			paneId: "%1",
			session: { sessionId: A },
		});
		expect(resolveProbe(team(), "%2")).toMatchObject({
			paneId: "%2",
			session: { sessionId: B },
			others: [{ pane: "%1" }],
		});
		// a followed pane that is gone: the lowest pane with Claude
		expect(resolveProbe(team(), "%9")).toMatchObject({ paneId: "%1" });
	});

	it("moves to another pane only when the followed pane runs no Claude any more", () => {
		const parsed = parseProbe(
			out([
				"pane 100 %1 9",
				"pane 200 %2 9",
				reg({ pid: 201, sessionId: B, startedAt: 9 }),
				"ps 100 1",
				"ps 200 1",
				"ps 201 200",
			]),
		);
		expect(resolveProbe(parsed, "%1")).toMatchObject({
			paneId: "%2",
			session: { sessionId: B },
		});
	});

	it("says no-pane, pane-process-gone and no-claude-in-pane", () => {
		expect(resolveProbe(parseProbe(out([])))).toEqual({
			ok: false,
			reason: "no-pane",
		});
		expect(
			resolveProbe(
				parseProbe(out(["pane 100 %1 9", "pane 200 %2 9", "ps 5 1"])),
			),
		).toEqual({ ok: false, reason: "pane-process-gone" });
		expect(
			resolveProbe(
				parseProbe(
					out(["pane 100 %1 9", "pane 200 %2 9", "ps 100 1", "ps 200 1"]),
				),
			),
		).toEqual({ ok: false, reason: "no-claude-in-pane" });
	});

	it("ignores a malformed pane line", () => {
		expect(
			resolveProbe(
				parseProbe(out(["pane 5 100", "pane %x 1", "pane -3 %1", "pane 1 %x"])),
			),
		).toEqual({ ok: false, reason: "no-pane" });
	});

	it("probeSession refuses a bad prefer value without running anything", async () => {
		const run = vi.fn(async () => ({ code: 0, stdout: out([]), stderr: "" }));
		for (const bad of ["%1;x", "1", "%", "%1234567", "$(id)"])
			await expect(
				probeSession(run, undefined, "abcdefghij", bad),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(run).not.toHaveBeenCalled();
		await probeSession(run, undefined, "abcdefghij", "%3");
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("keeps at most 32 panes", () => {
		const lines = Array.from(
			{ length: 40 },
			(_, i) => `pane ${100 + i} %${i} 9`,
		);
		expect(parseProbe(out(lines)).panes).toHaveLength(32);
	});
});

describe("a project folder over 200 characters", () => {
	const longCwd = `/work/${"deep-folder/".repeat(25)}x`; // encodes to 308 characters
	const enc = encodeProjectDir(longCwd);
	const folder = `${enc.slice(0, 200)}-1k3j9x`;

	it("finds the folder of a cwd whose encoded name is over 200 characters", () => {
		expect(enc.length).toBeGreaterThan(255);
		expect(transcriptOf(longCwd, UUID, [folder, "z".repeat(201)])).toBe(
			`.claude/projects/${folder}/${UUID}.jsonl`,
		);
	});

	it("says bad-session for no or several long candidates", () => {
		expect(transcriptOf(longCwd, UUID, [])).toBeNull();
		expect(transcriptOf(longCwd, UUID, ["z".repeat(201)])).toBeNull();
		expect(
			transcriptOf(longCwd, UUID, [folder, `${enc.slice(0, 200)}-other`]),
		).toBeNull();
		const bad = parseProbe(
			out([
				"pane 100 %1",
				reg({ cwd: longCwd }),
				"ps 100 1",
				"ps 102 100",
				...[`long ${folder}`, `long ${enc.slice(0, 200)}-other`],
			]),
		);
		expect(resolveProbe(bad)).toEqual({ ok: false, reason: "bad-session" });
		const good = parseProbe(
			out([
				"pane 100 %1",
				reg({ cwd: longCwd }),
				"ps 100 1",
				"ps 102 100",
				`long ${folder}`,
			]),
		);
		expect(resolveProbe(good)).toMatchObject({
			ok: true,
			transcript: `.claude/projects/${folder}/${UUID}.jsonl`,
		});
	});

	it("a short cwd keeps its own folder and a short name is never a long candidate", () => {
		expect(transcriptOf("/work/demo", UUID, [folder])).toBe(
			`.claude/projects/-work-demo/${UUID}.jsonl`,
		);
	});

	it("reads long lines and ignores a bad one", () => {
		const parsed = parseProbe(
			`pane 1 %1\nlong ${"a".repeat(201)}\nlong a b\nlong ${"a".repeat(256)}\nend\n`,
		);
		expect(parsed.long).toEqual(["a".repeat(201)]);
		const many = parseProbe(
			`${Array.from({ length: 80 }, (_, i) => `long ${String(i).padStart(3, "0").repeat(70)}`).join("\n")}\nend\n`,
		);
		expect(many.long).toHaveLength(64);
	});

	it("finds the folder of a second session by the folder of the first (a switch by event)", () => {
		const known = `.claude/projects/${folder}/${UUID}.jsonl`;
		const other = "22222222-2222-4222-8222-222222222222";
		expect(siblingTranscript(known, longCwd, other)).toBe(
			`.claude/projects/${folder}/${other}.jsonl`,
		);
		expect(siblingTranscript(known, "/work/demo", other)).toBeNull();
		expect(siblingTranscript(known, `/other${longCwd}`, other)).toBeNull();
	});

	it("the probe script lists long project folders under sh", () => {
		const home = mkdtempSync(join(tmpdir(), "neo-probe-long-"));
		try {
			const name = "a".repeat(201);
			mkdirSync(join(home, ".claude/projects", name), { recursive: true });
			mkdirSync(join(home, ".claude/projects/short"), { recursive: true });
			const stdout = execFileSync(
				"/bin/sh",
				["-c", PROBE_SCRIPT, "neo-script", "abcdefghij"],
				{ env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" },
			);
			const parsed = parseProbe(stdout);
			expect(parsed.complete).toBe(true);
			expect(parsed.long).toEqual([name]);
			const kinds = stdout
				.split("\n")
				.filter(Boolean)
				.map((l) => l.split(" ")[0]);
			expect(kinds.indexOf("long")).toBeLessThan(kinds.indexOf("ps"));
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
