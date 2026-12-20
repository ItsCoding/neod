import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

// The helper holds CAP_SYS_PTRACE so the holder scan can read the links of every process. The sandbox does not stop
// `/proc/<pid>/mem` (plain file I/O); this test is what keeps the scan to cwd, root, fd/* and comm.
const touched: string[] = [];
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	const wrapped: Record<string, unknown> = { ...real };
	for (const [key, value] of Object.entries(real)) {
		if (typeof value !== "function") continue;
		wrapped[key] = (...args: unknown[]) => {
			if (typeof args[0] === "string") touched.push(args[0]);
			return (value as (...a: unknown[]) => unknown)(...args);
		};
	}
	return { ...wrapped, default: wrapped };
});

const { findHolders } = await import("./mounts.js");

let proc: string;
beforeEach(() => {
	proc = mkdtempSync(join(tmpdir(), "neo-helper-holders-"));
	touched.length = 0;
});
afterEach(() => rmSync(proc, { recursive: true, force: true }));

test("findHolders opens only cwd, root, fd/* and comm of a process", async () => {
	const point = "/mnt/neo/nas";
	const dir = join(proc, "7");
	mkdirSync(join(dir, "fd"), { recursive: true });
	for (const secret of ["mem", "environ", "maps", "stat", "status", "cmdline"])
		writeFileSync(join(dir, secret), "x");
	writeFileSync(join(dir, "comm"), "bash\n");
	symlinkSync("/", join(dir, "cwd"));
	symlinkSync("/", join(dir, "root"));
	symlinkSync("/dev/null", join(dir, "exe"));
	symlinkSync("/dev/null", join(dir, "fd", "3"));
	symlinkSync(`${point}/f`, join(dir, "fd", "4"));
	const found = await findHolders(proc, point);
	expect(found).toEqual([{ pid: 7, comm: "bash" }]);
	const names = new Set(
		touched
			.filter((path) => path.startsWith(proc))
			.map((path) => path.slice(proc.length + 1)),
	);
	expect([...names].sort()).toEqual(
		["", "7/comm", "7/cwd", "7/fd", "7/fd/3", "7/fd/4", "7/root"].sort(),
	);
});
