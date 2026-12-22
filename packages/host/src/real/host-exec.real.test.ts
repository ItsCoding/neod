import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, test } from "vitest";
import {
	container,
	run,
	skipRealHost,
} from "../../../../tests/integration-real/helpers.js";
import { createRealHostShell, type HostShellConnection } from "./host-exec.js";

// The host shell's wrapper on a real Debian (the dev target, arm64): Debian's dash as `sh`, its bash for the command, util-linux and
// procps. The transport here is `docker exec` as the login user, not ssh: the dev target's sshd path is not driven from a test (the
// key lives in the vault and `from=` pins it to loopback inside the container). What this checks is the part that differs between hosts:
// the wrapper, the process group and the signals. The ssh arguments themselves are the terminal's (`sshArgs`, tested in terminal.test.ts).

// The dev target's login user, which every container has. It used to be `neo`, the service account, which exists only after some
// earlier test file has installed neod (a leftover on a developer's long-lived container, not there on a fresh one).
const LOGIN_USER = "user";
/** An odd sleep time that names this test's processes (pgrep -f). */
const SLEEP = "sleep 94711";

const connect = async (remote: string): Promise<HostShellConnection> => ({
	child: spawn(
		"docker",
		["exec", "-u", LOGIN_USER, container, "sh", "-c", remote],
		{
			stdio: ["ignore", "pipe", "pipe"],
		},
	),
	async done() {},
});

const shell = () =>
	createRealHostShell({
		loginUser: LOGIN_USER,
		identity: undefined as never,
		connect,
		// The default pid folder, ~/.cache/neo-assistant of the login user: made private by the wrapper on the way.
	});

const call = (command: string, signal = new AbortController().signal) => ({
	id: randomUUID(),
	command,
	timeoutMs: 30_000,
	maxOutputBytes: 64 * 1024,
	signal,
});

const sleepers = () => run(["pgrep", "-f", SLEEP]).out.trim();

describe.skipIf(skipRealHost)("the host shell on a real host", () => {
	afterAll(() => {
		run(["pkill", "-f", SLEEP]);
	});

	test("echo ok", async () => {
		const result = await shell().run(call("echo ok"));
		expect(result).toMatchObject({
			status: "exited",
			exitCode: 0,
			output: "ok\n",
		});
	});

	test("the exit code of the command", async () => {
		const result = await shell().run(call("exit 3"));
		expect(result).toMatchObject({ status: "exited", exitCode: 3 });
	});

	test("the command's own exit 255 is an exit, not an ssh failure", async () => {
		const result = await shell().run(call("echo said; exit 255"));
		expect(result).toMatchObject({ status: "exited", exitCode: 255 });
		expect(result.output).toBe("said\n");
	});

	test("a sleeping command is stopped with its group", async () => {
		const controller = new AbortController();
		const running = shell().run(
			call(`${SLEEP} & ${SLEEP}; wait`, controller.signal),
		);
		const end = Date.now() + 10_000;
		while (sleepers() === "" && Date.now() < end)
			await new Promise((resolve) => setTimeout(resolve, 200));
		expect(sleepers()).not.toBe("");
		const began = Date.now();
		controller.abort();
		const result = await running;
		expect(result).toMatchObject({ status: "stopped", ended: true });
		expect(Date.now() - began).toBeLessThan(8000);
		expect(sleepers()).toBe("");
	});
});
