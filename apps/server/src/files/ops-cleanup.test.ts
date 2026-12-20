import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

/** Runs right after the temporary file of an upload was created on disk, before the helper's code goes on. */
const state = vi.hoisted(() => ({
	afterCreate: undefined as undefined | (() => void),
}));
vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	return {
		...real,
		open: async (...args: Parameters<typeof real.open>) => {
			const handle = await real.open(...args);
			if (String(args[0]).endsWith(".part")) state.afterCreate?.();
			return handle;
		},
	};
});

const { createOps } = await import("./ops.js");

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-cleanup-"));
});
afterEach(() => {
	state.afterCreate = undefined;
	rmSync(dir, { recursive: true, force: true });
});

test("a stop signal that arrives as the upload's temporary file is created still removes it", async () => {
	const ops = createOps();
	// What the helper's SIGTERM / SIGHUP handler does (helper-main.ts), at the worst moment: the file exists, the
	// helper's code has not yet moved on from the `open` that made it.
	let leftAtSignal: string[] | undefined;
	state.afterCreate = () => {
		ops.cleanupSync();
		leftAtSignal = readdirSync(dir);
	};
	const body = (async function* () {
		yield new Uint8Array(0);
		throw new Error("the connection dropped");
	})();
	await ops
		.run(
			{
				op: "upload",
				dir,
				name: "x.bin",
				size: 10,
				overwrite: false,
				maxBytes: 1 << 20,
			},
			body,
		)
		.catch(() => {});
	expect(leftAtSignal).toEqual([]);
	expect(readdirSync(dir)).toEqual([]);
});
