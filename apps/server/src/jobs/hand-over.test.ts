import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { handOver, takeHandedOver } from "./hand-over.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-hand-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function jobs() {
	const listeners = new Set<(view: JobView) => void>();
	const cancelled: string[] = [];
	return {
		cancelled,
		end: (state: JobView["state"]) => {
			for (const l of [...listeners]) l({ state } as JobView);
		},
		port: {
			dirOf: () => dir,
			cancel: async (id: string) => void cancelled.push(id),
			watch: (_id: string, listener: (view: JobView) => void) => {
				listeners.add(listener);
				listener({ state: "running" } as JobView);
				return () => void listeners.delete(listener);
			},
		} as unknown as Parameters<typeof handOver>[0],
	};
}

describe("a secret for a job", () => {
	test("lies in a file only its owner can read, is read once and is gone then", async () => {
		await handOver(jobs().port, "job", "first-start", () => "secret");
		expect(readdirSync(dir)).toEqual(["first-start"]);
		expect(statSync(join(dir, "first-start")).mode & 0o777).toBe(0o600);
		expect(await takeHandedOver(dir, "first-start", "the user")).toBe("secret");
		expect(readdirSync(dir)).toEqual([]);
	});

	test.each(["succeeded", "failed", "cancelled", "interrupted"] as const)(
		"goes when the job is over (%s), also if it was never read",
		async (state) => {
			const j = jobs();
			await handOver(j.port, "job", "first-start", () => "secret");
			j.end(state);
			await expect.poll(() => readdirSync(dir)).toEqual([]);
		},
	);

	test("is waited for a while, then the job says what never arrived", async () => {
		await expect(
			takeHandedOver(dir, "first-start", "the user", 50),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "The user never arrived",
		});
		setTimeout(() => writeFileSync(join(dir, "first-start"), "late"), 50);
		expect(await takeHandedOver(dir, "first-start", "the user", 5000)).toBe(
			"late",
		);
	});

	test("a job that is cancelled stops waiting for it at once", async () => {
		const cancel = new AbortController();
		const began = Date.now();
		const waiting = takeHandedOver(
			dir,
			"first-start",
			"the user",
			60_000,
			cancel.signal,
		);
		setTimeout(() => cancel.abort(), 20);
		await expect(waiting).rejects.toThrow(/cancelled/);
		expect(Date.now() - began).toBeLessThan(5000);
	});

	test("one that cannot be made cancels the job, which would only wait", async () => {
		const j = jobs();
		await expect(
			handOver(j.port, "job", "first-start", () => {
				throw new Error("no");
			}),
		).rejects.toThrow("no");
		expect(j.cancelled).toEqual(["job"]);
		expect(existsSync(join(dir, "first-start"))).toBe(false);
	});
});
