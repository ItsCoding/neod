import { afterEach, describe, expect, test } from "vitest";
import { InplaceHost, spawned } from "./preboot-inplace-fixture.js";

// The fixture of the in-place tests must say when a process could not be run at all. A spawn that fails (EAGAIN, ETIMEDOUT on a loaded machine)
// returns `status: null` and an `error`; reporting only the null status hid the cause of a flake as "expected null to be 0".

let h: InplaceHost | undefined;
afterEach(() => {
	h?.cleanup();
	h = undefined;
});

describe("the in-place fixture reports a failed spawn", () => {
	test("spawned() throws with the error of a spawn that failed", () => {
		const error = Object.assign(new Error("spawnSync dash EAGAIN"), {
			code: "EAGAIN",
		});
		expect(() =>
			spawned({
				error,
				status: null,
				signal: null,
				stdout: "",
				stderr: "",
				pid: 0,
				output: [],
			}),
		).toThrow(/could not be run or finished: spawnSync dash EAGAIN/);
	});

	test("a script killed by a signal is a result, not a failed spawn", () => {
		const r = spawned({
			status: null,
			signal: "SIGKILL",
			stdout: "",
			stderr: "",
			pid: 1,
			output: [],
		});
		expect(r.status).toBeNull();
		expect(r.signal).toBe("SIGKILL");
	});

	test("sh() throws when the shell cannot be found", () => {
		h = new InplaceHost();
		expect(() =>
			h?.sh("/nonexistent-script", [], { env: { PATH: "/nonexistent-bin" } }),
		).toThrow(/could not be run or finished/);
	});
});
