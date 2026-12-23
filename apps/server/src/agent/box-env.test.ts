import { spawn } from "node:child_process";
import {
	existsSync,
	lutimesSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { keepSweepingLogins, loginDir, removeLeftLogins } from "./box-env.js";

const AGENT = fileURLToPath(
	new URL("../../dist/agent/main.js", import.meta.url),
);

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

test("a control session removes the registry logins a killed pull left behind", async () => {
	const runtime = mkdtempSync(join(tmpdir(), "neo-runtime-"));
	made.push(runtime);
	const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
	const folder = (name: string, age: number): string => {
		const path = join(runtime, name);
		mkdirSync(path);
		writeFileSync(join(path, "config.json"), "{}");
		utimesSync(path, hoursAgo(age), hoursAgo(age));
		return path;
	};
	const left = folder("neo-docker-left", 7);
	const running = folder("neo-docker-running", 5);
	const other = folder("something-else", 7);

	// NEO_AGENT_MOCK: no Docker and no libvirt of the machine that runs the test is asked
	const child = spawn(process.execPath, [AGENT], {
		env: {
			PATH: process.env.PATH,
			NEO_AGENT_MOCK: "1",
			NEO_AGENT_RELEASE: "1.0.0",
			NEO_AGENT_MACHINE_ID: "test",
			XDG_RUNTIME_DIR: runtime,
		},
		stdio: ["pipe", "ignore", "ignore"],
	});
	child.stdin?.end(`${JSON.stringify({ kind: "control" })}\n`);
	await new Promise((resolve) => child.on("close", resolve));

	expect([left, running, other].map((path) => existsSync(path))).toEqual([
		false,
		true,
		true,
	]);
}, 30_000);

/** A login folder of a killed pull, `hours` old. */
function leftLogin(runtime: string, hours: number): string {
	const path = mkdtempSync(join(runtime, "neo-docker-"));
	writeFileSync(join(path, "config.json"), "{}");
	const at = new Date(Date.now() - hours * 3_600_000);
	utimesSync(path, at, at);
	return path;
}

const runtimeFolder = (): string => {
	const runtime = mkdtempSync(join(tmpdir(), "neo-runtime-"));
	made.push(runtime);
	return runtime;
};

test("without a runtime folder the logins are looked for where the pull wrote them", () => {
	expect(loginDir({ XDG_RUNTIME_DIR: "/run/user/900" })).toBe("/run/user/900");
	expect(loginDir({})).toBe(tmpdir());
	// a dev-mode box is a child of the mock host: the temporary folder of this machine is not its own
	expect(loginDir({ NEO_AGENT_MOCK: "1" })).toBeNull();
});

test("only folders of this user are removed, never a link or a file with the name", async () => {
	const runtime = runtimeFolder();
	const elsewhere = runtimeFolder();
	writeFileSync(join(elsewhere, "keep"), "x");
	const link = join(runtime, "neo-docker-link");
	symlinkSync(elsewhere, link);
	const old = new Date(Date.now() - 7 * 3_600_000);
	lutimesSync(link, old, old);
	const file = join(runtime, "neo-docker-file");
	writeFileSync(file, "x");
	utimesSync(file, old, old);
	const left = leftLogin(runtime, 7);
	await removeLeftLogins(runtime);
	expect(existsSync(left)).toBe(false);
	expect(existsSync(join(elsewhere, "keep"))).toBe(true);
	expect([existsSync(link), existsSync(file)]).toEqual([true, true]);
});

test("a session that stays open sweeps again every hour, without a new one", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	try {
		const runtime = runtimeFolder();
		const stop = keepSweepingLogins(runtime);
		const left = leftLogin(runtime, 7);
		await vi.advanceTimersByTimeAsync(3_600_000);
		await vi.waitFor(() => expect(existsSync(left)).toBe(false));
		stop();
		const after = leftLogin(runtime, 7);
		await vi.advanceTimersByTimeAsync(2 * 3_600_000);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(existsSync(after)).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});
