import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

/** While true, a file handle reads at most 3 bytes and then reports the end of the file: a file that shrank. */
const state = vi.hoisted(() => ({ shrink: false }));
vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	return {
		...real,
		open: async (...args: Parameters<typeof real.open>) => {
			const handle = await real.open(...args);
			const read = handle.read.bind(handle) as (
				...a: unknown[]
			) => Promise<unknown>;
			(handle as unknown as { read: unknown }).read = (
				buffer: Buffer,
				offset: number,
				length: number,
				position: number,
			) =>
				state.shrink
					? position >= 3
						? Promise.resolve({ bytesRead: 0, buffer })
						: read(buffer, offset, Math.min(length, 3 - position), position)
					: read(buffer, offset, length, position);
			return handle;
		},
	};
});

const { createLocalExecutor } = await import("./executor.js");
const { FilesFailure, FilesService } = await import("./service.js");

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-shrink-"));
});
afterEach(() => {
	state.shrink = false;
	rmSync(dir, { recursive: true, force: true });
});

test("a file that shrinks while it is read says so, and hands out nothing", async () => {
	writeFileSync(join(dir, "f.txt"), "0123456789");
	const service = new FilesService({
		executor: createLocalExecutor(),
		user: "me",
		maxUploadBytes: 1 << 20,
	});
	expect(await service.read(join(dir, "f.txt"))).toMatchObject({
		kind: "text",
		content: "0123456789",
	});
	state.shrink = true;
	const error = await service.read(join(dir, "f.txt")).then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(FilesFailure);
	expect((error as InstanceType<typeof FilesFailure>).filesCode).toBe(
		"INCOMPLETE",
	);
	expect((error as Error).message).toBe("The file changed while it was read");
});
