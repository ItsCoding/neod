import { describe, expect, test } from "vitest";
import type { JobContext } from "../service.js";
import { prebootRefreshJob } from "./preboot-refresh.js";

function ctx(answer: unknown) {
	const steps: string[] = [];
	const logs: string[] = [];
	const progress: (number | null)[] = [];
	const calls: [string, unknown][] = [];
	const c = {
		id: "j",
		params: {},
		signal: new AbortController().signal,
		host: {
			helper: {
				call: async (op: string, args: unknown) => {
					calls.push([op, args]);
					if (answer instanceof Error) throw answer;
					return answer;
				},
			},
		},
		progress: (p: number | null) => progress.push(p),
		step: (i: number, s: string) => steps.push(`${i}:${s}`),
		log: (l: string) => logs.push(l),
	} as unknown as JobContext<Record<string, never>>;
	return { c, steps, logs, progress, calls };
}

describe("the preboot.refresh job", () => {
	test("is one step with no parameters", () => {
		expect(prebootRefreshJob.kind).toBe("preboot.refresh");
		expect(prebootRefreshJob.steps({})).toHaveLength(1);
		expect(
			prebootRefreshJob.params.safeParse({ device: "/dev/sda" }).success,
		).toBe(false);
	});

	test("calls the helper's refresh and logs what it printed", async () => {
		const t = ctx({ ok: true, lines: ["ok 6.12.1", "pinned 6.12.1"] });
		expect(await prebootRefreshJob.run(t.c)).toEqual({ ok: true });
		expect(t.calls).toEqual([["preboot.refresh", {}]]);
		expect(t.logs).toEqual(["ok 6.12.1", "pinned 6.12.1"]);
		expect(t.steps).toEqual(["0:running", "0:done"]);
		expect(t.progress.at(-1)).toBe(100);
	});

	test("a run that did not succeed fails the job with the last line", async () => {
		const t = ctx({ ok: false, lines: ["update-initramfs failed"] });
		await expect(prebootRefreshJob.run(t.c)).rejects.toThrow(
			"update-initramfs failed",
		);
		expect(t.steps).toEqual(["0:running", "0:failed"]);
	});

	test("a helper that fails or answers nonsense fails the job without leaking its message", async () => {
		const down = ctx(new Error("socket /run/neo-helper at /secret/path"));
		await expect(prebootRefreshJob.run(down.c)).rejects.toThrow(
			"could not be rebuilt",
		);
		const odd = ctx({ nope: 1 });
		await expect(prebootRefreshJob.run(odd.c)).rejects.toThrow();
		expect(odd.steps.at(-1)).toBe("0:failed");
	});
});
