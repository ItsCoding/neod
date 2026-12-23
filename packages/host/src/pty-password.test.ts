import { describe, expect, test } from "vitest";
import { runWithPassword } from "./pty-password.js";
import type { TextPty } from "./pty-text.js";

const PASSWORD = "planted-password-for-a-test";

/** A program that prints these steps, one after the start and one after each write. */
function fake(steps: string[], exitCode: number | null = 0) {
	const record = {
		typed: [] as string[],
		env: {} as Record<string, string>,
		killed: false,
	};
	const spawnPty = (_f: string, _a: string[], env: Record<string, string>) => {
		record.env = env;
		let onData: (text: string) => void = () => {};
		let onExit: (code: number | null) => void = () => {};
		let next = 0;
		const show = () => {
			const step = steps[next++];
			if (step !== undefined) onData(step);
			if (next >= steps.length && !record.killed)
				queueMicrotask(() => onExit(exitCode));
		};
		const pty: TextPty = {
			onData(cb) {
				onData = cb;
				queueMicrotask(show);
			},
			onExit(cb) {
				onExit = cb;
			},
			write(text) {
				record.typed.push(text);
				queueMicrotask(show);
			},
			kill() {
				record.killed = true;
				onExit(null);
			},
		};
		return pty;
	};
	return { spawnPty, record };
}

const run = (steps: string[], exitCode: number | null = 0) => {
	const { spawnPty, record } = fake(steps, exitCode);
	return {
		record,
		done: runWithPassword({
			spawnPty,
			file: "ssh",
			args: [],
			password: PASSWORD,
			timeoutMs: 1000,
		}),
	};
};

describe("runWithPassword", () => {
	test("answers the first prompt once, with nothing secret in the environment", async () => {
		const { done, record } = run(["x's password: ", "ok\r\n"]);
		const result = await done;
		expect(record.typed).toEqual([`${PASSWORD}\n`]);
		expect(Object.values(record.env).join("\n")).not.toContain(PASSWORD);
		expect(result).toMatchObject({ code: 0, sawPrompt: true, rejected: false });
		expect(result.text).toBe("ok\n");
	});

	test("an echo of the password does not leave the module", async () => {
		const { done } = run([
			"password: ",
			`${PASSWORD}\r\nsaid ${PASSWORD} twice ${PASSWORD}\r\n`,
		]);
		const result = await done;
		expect(result.text).not.toContain(PASSWORD);
		expect(result.text).toContain("said  twice ");
	});

	test("a second prompt is a wrong password and is never answered", async () => {
		const { done, record } = run(["password: ", "denied\r\nPassword: "]);
		const result = await done;
		expect(result.rejected).toBe(true);
		expect(record.typed).toEqual([`${PASSWORD}\n`]);
		expect(record.killed).toBe(true);
	});

	// ssh's own prompt never ends its line; a finished line that talks of a password is somebody else's text
	test("a finished line that ends in 'password:' is not a prompt: nothing is typed", async () => {
		const { done, record } = run(
			[
				"Received disconnect from 192.168.1.50 port 22:2: password:\r\n",
				"Disconnected from 192.168.1.50 port 22\r\n",
			],
			255,
		);
		const result = await done;
		expect(record.typed).toEqual([]);
		expect(result.sawPrompt).toBe(false);
	});

	test("no prompt: nothing is typed", async () => {
		const { done, record } = run(["Permission denied (publickey).\r\n"], 255);
		const result = await done;
		expect(record.typed).toEqual([]);
		expect(result).toMatchObject({ code: 255, sawPrompt: false });
	});
});
