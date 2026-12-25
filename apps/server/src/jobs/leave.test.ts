import { counted, pendingLooks } from "@neo/host";
import { describe, expect, test } from "vitest";
import { leave } from "./leave.js";

function process_() {
	const ended: string[] = [];
	const self = {
		pid: 42,
		stdout: { write: (_text: string, done: () => void) => done() },
		exit: (code: number) => ended.push(`exit ${code}`),
		kill: (pid: number, signal: string) => ended.push(`${signal} ${pid}`),
	};
	return { ended, self: self as unknown as Parameters<typeof leave>[1] };
}

describe("ending a job's process", () => {
	test("by its code when every look has answered", () => {
		const { ended, self } = process_();
		leave(1, self, () => 0);
		expect(ended).toEqual(["exit 1"]);
	});

	test("by a signal while a look hangs: an exit would wait for its thread", async () => {
		const before = pendingLooks();
		let answer = () => {};
		const look = counted(
			new Promise<void>((done) => {
				answer = done;
			}),
		);
		const { ended, self } = process_();
		leave(0, self);
		expect(ended).toEqual(["SIGKILL 42"]);
		answer();
		await look;
		expect(pendingLooks()).toBe(before);
	});
});
