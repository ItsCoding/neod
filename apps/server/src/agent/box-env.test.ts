import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";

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
