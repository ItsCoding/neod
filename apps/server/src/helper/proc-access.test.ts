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

// The helper is root and holds CAP_SYS_PTRACE: the sandbox does not stop it reading the memory or the environment of any
// process. This test is what keeps `proc.sample` to the files of the design (section 6).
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

const { createProcModule, defaultProcDeps } = await import("./proc.js");

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-helper-proc-access-"));
	touched.length = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("proc.sample opens only stat, io, cmdline, cgroup and the owner of a process, and three fixed files", async () => {
	const proc = join(root, "proc");
	const dir = join(proc, "7");
	mkdirSync(join(dir, "fd"), { recursive: true });
	for (const secret of ["mem", "environ", "maps", "status", "smaps"])
		writeFileSync(join(dir, secret), "SECRET");
	writeFileSync(join(dir, "stat"), `7 (bash) S 1 ${"0 ".repeat(48).trim()}\n`);
	writeFileSync(join(dir, "io"), "read_bytes: 1\nwrite_bytes: 2\n");
	writeFileSync(join(dir, "cmdline"), "bash\0");
	writeFileSync(join(dir, "cgroup"), "0::/\n");
	for (const link of ["cwd", "root", "exe"])
		symlinkSync("/mnt/neo/photos", join(dir, link));
	symlinkSync("/mnt/neo/photos/a", join(dir, "fd", "3"));
	const passwd = join(root, "passwd");
	writeFileSync(passwd, "root:x:0:0::/root:/bin/sh\n");

	const sample = createProcModule({
		...defaultProcDeps(),
		procRoot: proc,
		passwdFile: passwd,
	}).ops["proc.sample"];
	const out = await sample({ describe: [7] });

	expect(out.details).toHaveLength(1);
	expect(JSON.stringify(out)).not.toContain("SECRET");
	expect([...new Set(touched)].sort()).toEqual(
		[
			proc,
			passwd,
			join(proc, "meminfo"),
			join(proc, "self", "smaps"),
			dir,
			join(dir, "stat"),
			join(dir, "io"),
			join(dir, "cmdline"),
			join(dir, "cgroup"),
		].sort(),
	);
});
