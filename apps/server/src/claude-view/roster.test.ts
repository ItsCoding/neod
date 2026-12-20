import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunScriptOptions } from "@neo/host";
import { describe, expect, it, vi } from "vitest";
import {
	parseRoster,
	ROSTER_SCRIPT,
	ROSTER_TTL_MS,
	Roster,
	resolveRoster,
} from "./roster.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const reg = (pid: number, sessionId: string) =>
	`reg ${JSON.stringify({ pid, sessionId, cwd: "/work/demo", startedAt: 1, status: "busy", version: "2.1.353" })}`;
const answer = (extra: string[] = []) =>
	[
		"tpane neo-aaaaaaaaaa 100 %1 4242",
		"tpane neo-bbbbbbbbbb 200 %2 4242",
		"tpane other 300 %3 4242",
		reg(102, A),
		reg(202, B),
		"ps 100 1",
		"ps 102 100",
		"ps 200 1",
		"ps 202 200",
		...extra,
		"end",
		"",
	].join("\n");

describe("parseRoster and resolveRoster", () => {
	it("reads every neo pane and resolves each terminal id against one registry", () => {
		const r = parseRoster(answer());
		expect([...r.panes.keys()]).toEqual(["aaaaaaaaaa", "bbbbbbbbbb"]);
		expect(resolveRoster(r, "aaaaaaaaaa")).toMatchObject({
			ok: true,
			session: { sessionId: A },
			paneId: "%1",
			serverPid: 4242,
		});
		expect(resolveRoster(r, "bbbbbbbbbb")).toMatchObject({
			ok: true,
			session: { sessionId: B },
		});
		expect(resolveRoster(r, "cccccccccc")).toEqual({
			ok: false,
			reason: "no-pane",
		});
	});

	it("keeps every pane of a session: a teammate's split pane does not hide the lead", () => {
		const r = parseRoster(
			[
				"tpane neo-aaaaaaaaaa 100 %1 4242",
				"tpane neo-aaaaaaaaaa 110 %2 4242",
				reg(102, A),
				reg(112, B),
				"ps 100 1",
				"ps 102 100",
				"ps 110 1",
				"ps 112 110",
				"end",
			].join("\n"),
		);
		expect(r.panes.get("aaaaaaaaaa")).toHaveLength(2);
		expect(resolveRoster(r, "aaaaaaaaaa")).toMatchObject({
			ok: true,
			session: { sessionId: A },
			others: [{ pane: "%2", session: { sessionId: B } }],
		});
	});

	it("ignores a session name that is not neo-<id>, a bad pane line and long names that are no id", () => {
		const r = parseRoster(
			[
				"tpane neo-ABCDEFGHIJ 1 %1 1",
				"tpane neo-abc 1 %1 1",
				"tpane neo-aaaaaaaaaa x %1 1",
				"tpane neo-aaaaaaaaaa 1 pane 1",
				"tpane neo-aaaaaaaaaa 1 %1 1 extra",
				"end",
			].join("\n"),
		);
		expect(r.panes.size).toBe(0);
		expect(r.complete).toBe(true);
	});

	it("reads at most 256 panes", () => {
		const lines = Array.from(
			{ length: 300 },
			(_, i) => `tpane neo-a${String(i).padStart(9, "0")} ${i + 1} %${i} 1`,
		);
		expect(parseRoster(`${lines.join("\n")}\nend\n`).panes.size).toBe(256);
	});

	it("reads the long folders the way the probe does", () => {
		const long = "a".repeat(201);
		expect(parseRoster(answer([`long ${long}`, "long a b"])).long).toEqual([
			long,
		]);
	});
});

describe("Roster", () => {
	const make = (
		impl: (o: RunScriptOptions) => Promise<{
			code: number;
			stdout: string;
			stderr: string;
		}>,
	) => {
		const run = vi.fn(impl);
		const clock = { now: 1_000 };
		const roster = new Roster({ run: () => run, clock: () => clock.now });
		return { run, clock, roster };
	};
	const ok = async () => ({ code: 0, stdout: answer(), stderr: "" });

	it("one ssh per machine per 10 s, shared by concurrent callers, not cached on failure", async () => {
		const { run, clock, roster } = make(ok);
		await Promise.all(Array.from({ length: 5 }, () => roster.get("host")));
		expect(run).toHaveBeenCalledTimes(1);
		clock.now += ROSTER_TTL_MS - 1;
		await roster.get("host");
		expect(run).toHaveBeenCalledTimes(1);
		clock.now += 1;
		await roster.get("host");
		expect(run).toHaveBeenCalledTimes(2);
		await roster.get("dev-box");
		expect(run).toHaveBeenCalledTimes(3);
		expect(run.mock.calls[0]?.[0]).toMatchObject({ script: ROSTER_SCRIPT });
		expect(run.mock.calls[0]?.[0].target).toBeUndefined();
		expect(run.mock.calls[2]?.[0].target).toBe("dev-box");

		const failing = make(async () => {
			throw new Error("ssh: no route");
		});
		await expect(failing.roster.get("host")).rejects.toThrow("no route");
		await expect(failing.roster.get("host")).rejects.toThrow("no route");
		expect(failing.run).toHaveBeenCalledTimes(2);
	});

	it("a fresh look skips the cache, and what it finds is what the next plain look gets", async () => {
		const { run, roster } = make(ok);
		await roster.get("host");
		await roster.get("host", { fresh: true });
		expect(run).toHaveBeenCalledTimes(2);
		await roster.get("host");
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("an answer without the end line is a failed look", async () => {
		const { roster, run } = make(async () => ({
			code: 0,
			stdout: "tpane neo-aaaaaaaaaa 100 %1 4242\nps 100 1\n",
			stderr: "",
		}));
		await expect(roster.get("host")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(roster.get("host")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(run).toHaveBeenCalledTimes(2);
	});
});

describe("ROSTER_SCRIPT", () => {
	it("runs under sh and prints its sections in order", () => {
		const home = mkdtempSync(join(tmpdir(), "neo-roster-"));
		try {
			mkdirSync(join(home, ".claude/sessions"), { recursive: true });
			writeFileSync(
				join(home, ".claude/sessions/1.json"),
				`{\n  "pid": ${process.pid},\n  "sessionId": "${A}",\n  "cwd": "/work/demo",\n  "status": "idle"\n}\n`,
			);
			mkdirSync(join(home, ".claude/projects", "a".repeat(201)), {
				recursive: true,
			});
			const stdout = execFileSync("/bin/sh", ["-c", ROSTER_SCRIPT, "sh"], {
				env: { PATH: process.env.PATH, HOME: home },
				encoding: "utf8",
			});
			const kinds = stdout
				.split("\n")
				.filter(Boolean)
				.map((l) => l.split(" ")[0]);
			expect(kinds.indexOf("reg")).toBeLessThan(kinds.indexOf("long"));
			expect(kinds.indexOf("long")).toBeLessThan(kinds.indexOf("ps"));
			expect(kinds.at(-1)).toBe("end");
			const parsed = parseRoster(stdout);
			expect(parsed.complete).toBe(true);
			expect(parsed.registry).toHaveLength(1);
			expect(parsed.long).toEqual(["a".repeat(201)]);
			expect(parsed.ps.length).toBeGreaterThan(0);
			expect(parsed.panes.size).toBe(0);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("takes no argument and lists the panes of every neo session at most 256", () => {
		expect(ROSTER_SCRIPT).toContain("list-panes -a -F");
		expect(ROSTER_SCRIPT).toContain("head -n 256");
		expect(ROSTER_SCRIPT).not.toContain("$1");
	});
});
