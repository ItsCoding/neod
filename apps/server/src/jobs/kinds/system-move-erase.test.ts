import type { SystemMoveEraseArgs } from "@neo/shared";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { JobContext } from "../service.js";
import { systemMoveEraseJob } from "./system-move-erase.js";

const PARAMS: SystemMoveEraseArgs = {
	driveId: "old-id",
	serial: "NEOSSD000001",
	tableId: "aaaa-1",
};

function ctx(
	answer: unknown,
	reports: { step: string; bytes: number; total: number }[] = [],
) {
	const steps: string[] = [];
	const logs: string[] = [];
	const progress: [number | null, string | undefined][] = [];
	const calls: [string, unknown][] = [];
	const c = {
		id: "j",
		params: PARAMS,
		signal: new AbortController().signal,
		host: {
			helper: {
				call: async (
					op: string,
					args: unknown,
					opts: { onProgress?: (p: unknown) => void },
				) => {
					calls.push([op, args]);
					for (const r of reports) opts.onProgress?.(r);
					if (answer instanceof Error) throw answer;
					return answer;
				},
			},
		},
		progress: (p: number | null, m?: string) => progress.push([p, m]),
		step: (i: number, s: string) => steps.push(`${i}:${s}`),
		log: (l: string) => logs.push(l),
	} as unknown as JobContext<SystemMoveEraseArgs>;
	return { c, steps, logs, progress, calls };
}

describe("the system-move.erase job", () => {
	test("is one step, takes exactly the three names and no more", () => {
		expect(systemMoveEraseJob.kind).toBe("system-move.erase");
		expect(systemMoveEraseJob.steps(PARAMS)).toHaveLength(1);
		expect(systemMoveEraseJob.params.safeParse(PARAMS).success).toBe(true);
		expect(
			systemMoveEraseJob.params.safeParse({ ...PARAMS, path: "/dev/sda" })
				.success,
		).toBe(false);
	});

	test("calls the helper with the names, shows the bytes and returns the method", async () => {
		const t = ctx(
			{ ok: true, method: "zero-fill", note: "Erased with zeros only." },
			[
				{ step: "Writing zeros", bytes: 512 * 2 ** 20, total: 2 ** 30 },
				{ step: "Clearing the signatures", bytes: 2 ** 30, total: 2 ** 30 },
			],
		);
		const out = await systemMoveEraseJob.run(t.c);
		expect(out).toMatchObject({ ok: true, method: "zero-fill" });
		expect(t.calls).toEqual([["system-move.erase-old", PARAMS]]);
		expect(t.progress[1]).toEqual([50, "Writing zeros: 512 MB of 1 GB"]);
		expect(t.progress.at(-1)?.[0]).toBe(100);
		expect(t.progress.at(-1)?.[1]).toBe(
			"Erased with zeros only: remapped blocks may keep old data",
		);
		expect(t.logs).toEqual(["Erased with zeros only."]);
		expect(t.steps).toEqual(["0:running", "0:done"]);
	});

	test("a step with no byte count is shown as a step", async () => {
		const t = ctx(
			{ ok: true, method: "ata-secure-erase-enhanced", note: "x" },
			[
				{
					step: "Trying: firmware secure erase (enhanced)",
					bytes: 0,
					total: 2 ** 30,
				},
			],
		);
		await systemMoveEraseJob.run(t.c);
		expect(t.progress[1]).toEqual([
			null,
			"Trying: firmware secure erase (enhanced)",
		]);
	});

	test("a refusal of the helper fails the job with its sentence", async () => {
		const t = ctx(
			new NeoError(
				"CONFLICT",
				"The old system disk is the way back until 2026-12-28",
			),
		);
		await expect(systemMoveEraseJob.run(t.c)).rejects.toThrow(
			/way back until 2026-12-28/,
		);
		expect(t.steps.at(-1)).toBe("0:failed");
	});

	test("any other failure says only that the disk could not be erased", async () => {
		const t = ctx(new Error("EPIPE /dev/sda secret detail"));
		await expect(systemMoveEraseJob.run(t.c)).rejects.toThrow(
			"The old system disk could not be erased",
		);
	});

	test("an answer that is not a result fails the job", async () => {
		const t = ctx({ ok: true });
		await expect(systemMoveEraseJob.run(t.c)).rejects.toThrow();
	});
});
