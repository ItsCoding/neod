import { createMockVmApt } from "@neo/host";
import { describe, expect, test } from "vitest";
import { createRemoteExec } from "./remote-exec.js";

describe("createRemoteExec", () => {
	test("runs one command in a VM and gives its code, output and error text", async () => {
		const exec = createRemoteExec(createMockVmApt({ stepMs: 1 }));
		const ok = await exec("vm1", ["id", "-nG"]);
		expect(ok).toMatchObject({ code: 0, stdout: "neo adm sudo\n" });
		const unknown = await exec("vm1", ["nope"]);
		expect(unknown.code).toBe(127);
		expect(unknown.stderr).toContain("not available");
	});

	test("an ssh failure throws with the message of the failure", async () => {
		const exec = createRemoteExec({
			async spawnRemote() {
				return {
					stdin: { end() {}, write() {} },
					stdout: Object.assign(
						new (await import("node:stream")).PassThrough(),
						{},
					),
					exited: Promise.resolve({
						code: 255,
						stderr: "",
						failure: new Error("the host key changed"),
					}),
					kill() {},
				} as never;
			},
		});
		await expect(exec("vm1", ["true"])).rejects.toThrow("the host key changed");
	});

	test("a call can ask for its own timeout (a package list refresh is slower than the default)", async () => {
		const slow = {
			async spawnRemote() {
				return {
					stdin: { end() {}, write() {} },
					stdout: new (await import("node:stream")).PassThrough(),
					exited: new Promise<{ code: number; stderr: string }>((resolve) =>
						setTimeout(() => resolve({ code: 0, stderr: "" }), 60),
					),
					kill() {},
				} as never;
			},
		};
		const exec = createRemoteExec(slow, 20);
		await expect(exec("vm1", ["apt-get", "update"])).rejects.toThrow(
			/did not answer/,
		);
		expect(
			await exec("vm1", ["apt-get", "update"], { timeoutMs: 1000 }),
		).toMatchObject({ code: 0 });
	});

	test("a command that does not end in time is killed and reported", async () => {
		let killed = false;
		const exec = createRemoteExec(
			{
				async spawnRemote() {
					return {
						stdin: { end() {}, write() {} },
						stdout: new (await import("node:stream")).PassThrough(),
						exited: new Promise(() => {}),
						kill() {
							killed = true;
						},
					} as never;
				},
			},
			20,
		);
		await expect(exec("vm1", ["sleep", "9"])).rejects.toThrow(/did not answer/);
		expect(killed).toBe(true);
	});
});
