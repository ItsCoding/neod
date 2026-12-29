import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_OPS } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createAutoUpdateModule } from "./autoupdate.js";
import { type ChildCall, type RunChild, runChild } from "./limits.js";

// The host bundle of auto-update: the safety copy taken before a host update. The helper writes it as root into a folder of
// its own (never into neo's tree) and removes the old ones on request.

const RUN = "6f1c1d0e-5b7a-4c1e-9d55-0a1b2c3d4e5f";
const OTHER = "0a0a0a0a-1111-4222-8333-444444444444";
const THIRD = "0b0b0b0b-1111-4222-8333-444444444444";

const DPKG = [
	"curl\t8.14.1-1\tamd64",
	"libc6\t2.41-12\tamd64",
	"libc6:i386\t2.41-12\ti386",
	"tzdata\t2025b-5\tall",
	"bad name\t1\tamd64",
	"",
].join("\n");

let base: string;
let root: string;
let etcRoot: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-bundle-"));
	root = join(base, "auto-update");
	mkdirSync(root, { mode: 0o700 });
	chmodSync(root, 0o700);
	etcRoot = join(base, "rootfs");
	mkdirSync(join(etcRoot, "etc/apt/sources.list.d"), { recursive: true });
	writeFileSync(join(etcRoot, "etc/apt/sources.list"), "# empty\n");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** A pretend tar and dpkg-query: tar writes the file named by `--file`, dpkg-query prints a canned list. */
function fakeRun(over: { tarCode?: number; dpkg?: string } = {}) {
	const calls: ChildCall[] = [];
	const run: RunChild = async (call) => {
		calls.push(call);
		if (call.file === "/usr/bin/tar") {
			if (over.tarCode !== undefined && over.tarCode > 1)
				return { code: over.tarCode, stdout: "" };
			const at = call.args.indexOf("--file");
			writeFileSync(call.args[at + 1] as string, "archive");
			return { code: over.tarCode ?? 0, stdout: "" };
		}
		if (call.file === "/usr/bin/dpkg-query")
			return { code: 0, stdout: over.dpkg ?? DPKG };
		throw new Error(`unexpected program ${call.file}`);
	};
	return { run, calls };
}

function setup(over: Parameters<typeof fakeRun>[0] = {}, max?: number) {
	const fake = fakeRun(over);
	const mod = createAutoUpdateModule({
		run: fake.run,
		root,
		etcRoot,
		ownerUid: process.getuid?.() ?? 0,
		...(max !== undefined ? { maxBundles: max } : {}),
	});
	return { ...mod, ...fake };
}

describe("autoupdate.bundle.create", () => {
	test("it is in the allow-list with a timer", () => {
		expect(HELPER_OPS["autoupdate.bundle.create"].timeoutMs).toBeGreaterThan(0);
		expect(HELPER_OPS["autoupdate.bundle.prune"].timeoutMs).toBeGreaterThan(0);
	});

	test("it makes a 0700 directory with etc.tar.gz, packages.tsv and apt-sources.tar.gz, and returns the packages", async () => {
		const m = setup();
		const out = await m.ops["autoupdate.bundle.create"]({ runId: RUN });
		expect(out.dir).toBe(join(root, RUN));
		expect(statSync(out.dir).mode & 0o777).toBe(0o700);
		expect(readdirSync(out.dir).sort()).toEqual([
			"apt-sources.tar.gz",
			"etc.tar.gz",
			"packages.tsv",
		]);
		// the invalid line is dropped from the list and from the file
		expect(out.packages).toEqual([
			{ name: "curl", version: "8.14.1-1" },
			{ name: "libc6", version: "2.41-12" },
			{ name: "libc6:i386", version: "2.41-12" },
			{ name: "tzdata", version: "2025b-5" },
		]);
		const tsv = readFileSync(join(out.dir, "packages.tsv"), "utf8");
		expect(tsv).toContain("curl\t8.14.1-1\tamd64\n");
		expect(tsv).not.toContain("bad name");
		expect(statSync(join(out.dir, "packages.tsv")).mode & 0o077).toBe(0);
	});

	test("it runs tar and dpkg-query with fixed argv: no shell, the paths are the helper's", async () => {
		const m = setup();
		await m.ops["autoupdate.bundle.create"]({ runId: RUN });
		const tars = m.calls.filter((c) => c.file === "/usr/bin/tar");
		expect(tars).toHaveLength(2);
		expect(tars[0]?.args).toEqual([
			"--create",
			"--gzip",
			"--one-file-system",
			"--file",
			join(root, RUN, "etc.tar.gz"),
			"-C",
			etcRoot,
			"--anchored",
			"--exclude=etc/neo/disk-keys",
			"etc",
		]);
		expect(tars[1]?.args).toEqual([
			"--create",
			"--gzip",
			"--one-file-system",
			"--file",
			join(root, RUN, "apt-sources.tar.gz"),
			"-C",
			etcRoot,
			"etc/apt/sources.list",
			"etc/apt/sources.list.d",
		]);
		const dpkg = m.calls.find((c) => c.file === "/usr/bin/dpkg-query");
		expect(dpkg?.args).toEqual([
			"-W",
			"-f=${binary:Package}\\t${Version}\\t${Architecture}\\n",
		]);
		for (const call of m.calls) expect(call.timeoutMs).toBeGreaterThan(0);
	});

	test("it leaves the keys of the data disks out, and nothing else", async () => {
		const etc = join(etcRoot, "etc");
		mkdirSync(join(etc, "neo", "disk-keys", "recovery"), { recursive: true });
		mkdirSync(join(etc, "other", "etc", "neo", "disk-keys"), {
			recursive: true,
		});
		for (const path of [
			"neo/neo.env",
			"neo/disk-keys/disk1.key",
			"neo/disk-keys/recovery/disk1",
			"other/etc/neo/disk-keys/mine",
		])
			writeFileSync(join(etc, path), "x");
		const fake = fakeRun();
		const mod = createAutoUpdateModule({
			run: (call) =>
				call.file === "/usr/bin/tar" ? runChild(call) : fake.run(call),
			root,
			etcRoot,
			ownerUid: process.getuid?.() ?? 0,
		});
		const { dir } = await mod.ops["autoupdate.bundle.create"]({ runId: RUN });
		const names = execFileSync("/usr/bin/tar", [
			"-tzf",
			join(dir, "etc.tar.gz"),
		]).toString();
		expect(names).toContain("etc/neo/neo.env\n");
		expect(names).toContain("etc/other/etc/neo/disk-keys/mine\n");
		expect(names).not.toMatch(/^etc\/neo\/disk-keys/m);
	});

	test("the apt sources archive names only the entries that exist", async () => {
		rmSync(join(etcRoot, "etc/apt/sources.list"));
		const m = setup();
		await m.ops["autoupdate.bundle.create"]({ runId: RUN });
		const tars = m.calls.filter((c) => c.file === "/usr/bin/tar");
		expect(tars[1]?.args.at(-1)).toBe("etc/apt/sources.list.d");
		expect(tars[1]?.args).toContain("etc/apt/sources.list.d");
		expect(tars[1]?.args).not.toContain("etc/apt/sources.list");
	});

	test("tar's exit status 1 (a file changed while it was read) is not a failure", async () => {
		const m = setup({ tarCode: 1 });
		await expect(
			m.ops["autoupdate.bundle.create"]({ runId: RUN }),
		).resolves.toMatchObject({ dir: join(root, RUN) });
	});

	test("a failing tar leaves nothing behind", async () => {
		const m = setup({ tarCode: 2 });
		await expect(
			m.ops["autoupdate.bundle.create"]({ runId: RUN }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(readdirSync(root)).toEqual([]);
	});

	test("an empty package list is a failure, and leaves nothing behind", async () => {
		const m = setup({ dpkg: "\n" });
		await expect(
			m.ops["autoupdate.bundle.create"]({ runId: RUN }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(readdirSync(root)).toEqual([]);
	});

	test.each(["", "..", "../x", "x", RUN.toUpperCase(), `${RUN}/x`, `${RUN}\n`])(
		"it refuses the run id %j",
		async (runId) => {
			const m = setup();
			await expect(
				m.ops["autoupdate.bundle.create"]({ runId }),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(readdirSync(root)).toEqual([]);
			expect(m.calls).toEqual([]);
		},
	);

	test("it refuses a bundle that exists already", async () => {
		const m = setup();
		await m.ops["autoupdate.bundle.create"]({ runId: RUN });
		await expect(
			m.ops["autoupdate.bundle.create"]({ runId: RUN }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(existsSync(join(root, RUN, "etc.tar.gz"))).toBe(true);
	});

	test("it refuses to fill the disk: at most maxBundles directories", async () => {
		const m = setup({}, 2);
		await m.ops["autoupdate.bundle.create"]({ runId: RUN });
		await m.ops["autoupdate.bundle.create"]({ runId: OTHER });
		await expect(
			m.ops["autoupdate.bundle.create"]({ runId: THIRD }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("it refuses a root that is a link, not 0700, or owned by someone else", async () => {
		const real = join(base, "real");
		mkdirSync(real, { mode: 0o700 });
		rmSync(root, { recursive: true });
		symlinkSync(real, root);
		await expect(
			setup().ops["autoupdate.bundle.create"]({ runId: RUN }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(readdirSync(real)).toEqual([]);

		rmSync(root);
		mkdirSync(root);
		chmodSync(root, 0o755);
		await expect(
			setup().ops["autoupdate.bundle.create"]({ runId: RUN }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });

		chmodSync(root, 0o700);
		const other = createAutoUpdateModule({
			run: fakeRun().run,
			root,
			etcRoot,
			ownerUid: (process.getuid?.() ?? 0) + 1,
		});
		await expect(
			other.ops["autoupdate.bundle.create"]({ runId: RUN }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("a missing root is a refusal, not a directory made on the spot", async () => {
		rmSync(root, { recursive: true });
		await expect(
			setup().ops["autoupdate.bundle.create"]({ runId: RUN }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(existsSync(root)).toBe(false);
	});
});

describe("autoupdate.bundle.prune", () => {
	test("it keeps the runs in `keep`, removes the other bundles and ignores names that are not uuids", async () => {
		const m = setup();
		for (const id of [RUN, OTHER, THIRD]) {
			mkdirSync(join(root, id), { mode: 0o700 });
			writeFileSync(join(root, id, "etc.tar.gz"), "x");
		}
		mkdirSync(join(root, "lost+found"));
		writeFileSync(join(root, "notes.txt"), "keep me");
		const out = await m.ops["autoupdate.bundle.prune"]({ keep: [RUN] });
		expect(out).toEqual({ removed: 2 });
		expect(readdirSync(root).sort()).toEqual([RUN, "lost+found", "notes.txt"]);
	});

	test("it does not follow a link: the target of a link named like a bundle stays", async () => {
		const m = setup();
		const outside = join(base, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "precious"), "x");
		symlinkSync(outside, join(root, OTHER));
		mkdirSync(join(root, THIRD), { mode: 0o700 });
		symlinkSync(join(base, "nowhere"), join(root, RUN));
		const out = await m.ops["autoupdate.bundle.prune"]({ keep: [] });
		expect(out).toEqual({ removed: 1 });
		expect(existsSync(join(outside, "precious"))).toBe(true);
		expect(existsSync(join(root, THIRD))).toBe(false);
	});

	test("it does not follow a link inside a bundle either", async () => {
		const m = setup();
		const outside = join(base, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "precious"), "x");
		mkdirSync(join(root, OTHER), { mode: 0o700 });
		symlinkSync(outside, join(root, OTHER, "link"));
		await m.ops["autoupdate.bundle.prune"]({ keep: [] });
		expect(existsSync(join(root, OTHER))).toBe(false);
		expect(existsSync(join(outside, "precious"))).toBe(true);
	});

	test("a root that is not the installer's is refused", async () => {
		chmodSync(root, 0o755);
		await expect(
			setup().ops["autoupdate.bundle.prune"]({ keep: [] }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("it answers 0 when there is nothing to remove", async () => {
		await expect(
			setup().ops["autoupdate.bundle.prune"]({ keep: [] }),
		).resolves.toEqual({ removed: 0 });
	});
});

describe("the module", () => {
	test("it writes no unit files", () => {
		expect(setup().unitNames).toEqual([]);
	});
});
