import * as childProcess from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createOps } from "./ops.js";

// A recursive delete must not be redirectable: a folder that is swapped for a symlink while the tree is walked (a NAS
// client, a container writing its bind mount) must not make the helper empty another folder. A walk by path cannot
// promise that; GNU `rm -r --one-file-system` walks with openat and does.
vi.mock("node:child_process", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:child_process")>();
	return { ...original, execFile: vi.fn(original.execFile) };
});

const isGnu = (() => {
	try {
		return /GNU coreutils/.test(
			childProcess.execFileSync("rm", ["--version"], {
				encoding: "utf8",
				// BSD rm (macOS) complains on stderr; the answer is "not GNU", not noise in the test output.
				stdio: ["ignore", "pipe", "ignore"],
			}),
		);
	} catch {
		return false;
	}
})();

let base = "";
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-files-rm-"));
	vi.mocked(childProcess.execFile).mockClear();
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const tree = () => {
	mkdirSync(join(base, "victim", "a", "b"), { recursive: true });
	writeFileSync(join(base, "victim", "a", "b", "f.txt"), "x");
	mkdirSync(join(base, "other"));
	writeFileSync(join(base, "other", "precious.txt"), "keep");
	symlinkSync(join(base, "other"), join(base, "victim", "a", "to-other"));
};
// The delete itself: the first `rm` call is the probe `rm --version` (is this GNU?), which a GNU host answers before it
// deletes, so the call is picked by what it deletes with.
const rmCall = () =>
	vi
		.mocked(childProcess.execFile)
		.mock.calls.find(
			(call) =>
				call[0] === "rm" && (call[1] as string[]).includes("--one-file-system"),
		)?.[1] as string[] | undefined;

describe("a recursive delete", () => {
	test.skipIf(!isGnu)(
		"is done by rm -r --one-file-system, which cannot be redirected by a swapped link",
		async () => {
			tree();
			const ops = createOps({ user: "neo" });
			await ops.run(
				{ op: "remove", path: join(base, "victim"), recursive: true },
				(async function* () {})(),
			);
			expect(rmCall()).toEqual([
				"-r",
				"--one-file-system",
				"--",
				join(base, "victim"),
			]);
			expect(existsSync(join(base, "victim"))).toBe(false);
			// the link inside was removed as a link: what it pointed at is still there
			expect(existsSync(join(base, "other", "precious.txt"))).toBe(true);
		},
	);

	test("a replaced tree walker is used when one is given (the seam of the tests)", async () => {
		tree();
		const seen: string[] = [];
		const ops = createOps({
			user: "neo",
			removeTree: async (path) => {
				seen.push(path);
				rmSync(path, { recursive: true });
			},
		});
		await ops.run(
			{ op: "remove", path: join(base, "victim"), recursive: true },
			(async function* () {})(),
		);
		// rm gets the resolved path of the folder, not the one that was named (a swapped ancestor cannot redirect it)
		expect(seen).toEqual([join(realpathSync(base), "victim")]);
		expect(rmCall()).toBeUndefined();
	});

	test("a plain delete of a folder needs it empty and deletes nothing", async () => {
		tree();
		const ops = createOps({ user: "neo" });
		await expect(
			ops.run(
				{ op: "remove", path: join(base, "victim"), recursive: false },
				(async function* () {})(),
			),
		).rejects.toMatchObject({ code: "NOT_EMPTY" });
		expect(existsSync(join(base, "victim", "a", "b", "f.txt"))).toBe(true);
	});

	test("a folder that is not there is not found", async () => {
		const ops = createOps({ user: "neo" });
		await expect(
			ops.run(
				{ op: "remove", path: join(base, "nope"), recursive: true },
				(async function* () {})(),
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});
