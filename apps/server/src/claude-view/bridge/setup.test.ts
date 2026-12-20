import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { RunScriptOptions, RunScriptResult } from "@neo/host";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { parseConfig } from "../mod/hooks/register.js";
import type { RunScript } from "../probe.js";
import {
	BRIDGE_CONFIG_SCRIPT,
	BridgeSetup,
	bridgeConfig,
	REMOTE_BRIDGE_SOCKET,
} from "./setup.js";
import { verifyBridgeToken, writeOwnerCommands } from "./tokens.js";

// BRIDGE_CONFIG_SCRIPT runs for real under /bin/sh with a HOME of its own.

let home: string;
let db: Db;
let runs: RunScriptOptions[];
let ssh: { down: boolean };

beforeEach(() => {
	home = mkdtempSync("/tmp/cv-");
	db = openDb(":memory:");
	runMigrations(db);
	runs = [];
	ssh = { down: false };
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

function sh(
	script: string,
	stdin: string,
): Promise<{ code: number | null; stdout: string }> {
	return new Promise((resolve) => {
		const child = spawn("/bin/sh", ["-c", script, "neo-script"], {
			env: { PATH: "/usr/bin:/bin", HOME: home },
		});
		let stdout = "";
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.stdin.on("error", () => {});
		child.on("close", (code) => resolve({ code, stdout }));
		child.stdin.end(stdin);
	});
}

const run: RunScript = async (options) => {
	runs.push(options);
	if (ssh.down) throw new Error("ssh: no route to host");
	const r = await sh(options.script, options.stdin ?? "");
	return { code: r.code ?? 0, stdout: r.stdout, stderr: "" } as RunScriptResult;
};
const file = () => join(home, ".config/neo/claude-bridge.json");
const mk = () => new BridgeSetup({ db, now: () => 1_000, run });

describe("BridgeSetup", () => {
	it("writes the config file 600 in a 700 directory, and the token never in argv", async () => {
		expect(await mk().configure("host")).toBe("configured");
		expect(statSync(file()).mode & 0o777).toBe(0o600);
		expect(statSync(dirname(file())).mode & 0o777).toBe(0o700);
		const config = JSON.parse(readFileSync(file(), "utf8"));
		expect(config).toMatchObject({
			v: 1,
			socket: "~/.local/state/neo/claude/bridge.sock",
			commands: [],
		});
		expect(REMOTE_BRIDGE_SOCKET).toBe("~/.local/state/neo/claude/bridge.sock");
		expect(verifyBridgeToken(db, "host", config.token)).toBe(true);
		expect(JSON.stringify(runs.map((r) => [r.script, r.args]))).not.toContain(
			config.token,
		);
		expect(runs[0]?.script).toBe(BRIDGE_CONFIG_SCRIPT);
		expect(runs[0]).not.toHaveProperty("target");
		expect(runs[0]?.args ?? []).toEqual([]);
		// the mod accepts the file's shape
		expect(
			parseConfig({ ...config, socket: "/abs/bridge.sock" }),
		).toBeDefined();
		expect(parseConfig(config)?.socket).toBe(REMOTE_BRIDGE_SOCKET);
	});

	it("a VM is addressed by its name and gets the owner's list", async () => {
		writeOwnerCommands(db, ["forecast"], 1);
		expect(await mk().configure("dev-box")).toBe("configured");
		expect(runs[0]).toMatchObject({ target: "dev-box" });
		expect(JSON.parse(readFileSync(file(), "utf8")).commands).toEqual([
			"forecast",
		]);
	});

	it("the script refuses a multi-line or non-object input and leaves the old file", async () => {
		await mk().configure("host");
		const before = readFileSync(file(), "utf8");
		for (const bad of [
			'{"v":1}\n{"v":2}\n',
			"[1]\n",
			'{"v":\n1}\n',
			`{"x":"${"a".repeat(5000)}"}\n`,
			"",
		]) {
			const r = await sh(BRIDGE_CONFIG_SCRIPT, bad);
			expect(r.code).toBe(3);
			expect(r.stdout.trim()).toBe("neo-cv:fail=config");
			expect(readFileSync(file(), "utf8")).toBe(before);
		}
		expect(existsSync(join(home, ".config/neo/.claude-bridge.json.tmp"))).toBe(
			false,
		);
		const ok = await sh(BRIDGE_CONFIG_SCRIPT, '{"v":1}\n');
		expect(ok.stdout.trim()).toBe("neo-cv:ok");
	});

	it("a refused file keeps the token the machine still has", async () => {
		const setup = mk();
		await setup.configure("host");
		const old = JSON.parse(readFileSync(file(), "utf8")).token;
		// a folder the script cannot use (a file where it wants the folder) makes the write fail
		rmSync(join(home, ".config/neo"), { recursive: true });
		writeFileSync(join(home, ".config/neo"), "in the way");
		expect(await setup.configure("host")).toBe("failed");
		expect(verifyBridgeToken(db, "host", old)).toBe(true);
	});

	it("an unreachable machine is reported; the old token and the new one both work until the new one is used (the script may have run before the link broke)", async () => {
		const setup = mk();
		await setup.configure("host");
		const old = JSON.parse(readFileSync(file(), "utf8")).token;
		ssh.down = true;
		expect(await setup.configure("host")).toBe("unreachable");
		const fresh = JSON.parse(runs.at(-1)?.stdin ?? "{}").token as string;
		expect(verifyBridgeToken(db, "host", old)).toBe(true);
		expect(verifyBridgeToken(db, "host", fresh)).toBe(true);
		// the first poll with the new token ends the old one
		expect(verifyBridgeToken(db, "host", old)).toBe(false);
		expect(verifyBridgeToken(db, "host", fresh)).toBe(true);
	});

	it("two configures of one machine at once leave the file and the database with the same token", async () => {
		let first = true;
		const slow: RunScript = async (options) => {
			const delay = first;
			first = false;
			if (delay) await new Promise((r) => setTimeout(r, 80));
			return run(options);
		};
		const setup = new BridgeSetup({ db, now: () => 1_000, run: slow });
		await Promise.all([setup.configure("host"), setup.configure("host")]);
		const written = JSON.parse(readFileSync(file(), "utf8")).token;
		expect(verifyBridgeToken(db, "host", written)).toBe(true);
	});

	it("configureAll rewrites every machine with the owner's new list", async () => {
		const setup = mk();
		mkdirSync(join(home, ".config/neo"), { recursive: true });
		writeOwnerCommands(db, ["forecast", "fc:run"], 1);
		const out = await setup.configureAll(["host", "dev-box"]);
		expect(out).toEqual({ host: "configured", "dev-box": "configured" });
		expect(runs.map((r) => r.target)).toEqual([undefined, "dev-box"]);
		for (const r of runs)
			expect(JSON.parse(r.stdin ?? "{}").commands).toEqual([
				"forecast",
				"fc:run",
			]);
	});

	it("forget drops the token", async () => {
		const setup = mk();
		await setup.configure("host");
		const token = JSON.parse(readFileSync(file(), "utf8")).token;
		setup.forget("host");
		expect(verifyBridgeToken(db, "host", token)).toBe(false);
	});

	it("the config line is one JSON line with the token", () => {
		const line = bridgeConfig("t".repeat(43), ["a"]);
		expect(line).not.toContain("\n");
		expect(JSON.parse(line)).toEqual({
			v: 1,
			socket: REMOTE_BRIDGE_SOCKET,
			token: "t".repeat(43),
			commands: ["a"],
		});
	});

	it("an old file is replaced even when a stale temp file lies there", async () => {
		mkdirSync(join(home, ".config/neo"), { recursive: true });
		writeFileSync(join(home, ".config/neo/.claude-bridge.json.tmp"), "junk");
		expect(await mk().configure("host")).toBe("configured");
	});
});
