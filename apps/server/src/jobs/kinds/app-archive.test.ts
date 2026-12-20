import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { appArchiveJob } from "./app-archive.js";

// The job unit has RestrictSUIDSGID=yes: a chmod whose mode holds setuid, setgid or the sticky bit must never be asked for.
// Here it fails like the unit does (EPERM) for setuid and setgid, and the sticky bit is refused as well.
const asked = vi.hoisted(() => [] as number[]);
vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	return {
		...real,
		chmod: async (path: string, mode: number | string) => {
			asked.push(Number(mode));
			if ((Number(mode) & 0o7000) !== 0)
				throw Object.assign(
					new Error(`EPERM: operation not permitted, chmod '${path}'`),
					{ code: "EPERM" },
				);
			return real.chmod(path, mode);
		},
	};
});

// The job that writes an app's archive to a share, reads it back and deletes the local copies. The share, the app folder and the
// repository home are folders of a temporary tree; the real tar of this machine does the archiving.

let base: string;
let share: string;
let folder: string;
let home: string;
beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-archive-")));
	share = join(base, "mnt", "nas");
	folder = join(base, "apps", "hello");
	home = join(base, "state", ".images", "abc123def456");
	mkdirSync(share, { recursive: true });
	mkdirSync(join(folder, "src"), { recursive: true });
	mkdirSync(join(folder, "node_modules"));
	writeFileSync(join(folder, "package.json"), '{"name":"hello"}\n');
	writeFileSync(join(folder, "src", "App.tsx"), "export default 1;\n");
	writeFileSync(join(folder, "run.sh"), "#!/bin/sh\necho hi\n", {
		mode: 0o755,
	});
	chmodSync(join(folder, "run.sh"), 0o755);
	mkdirSync(join(home, "files.git", "objects"), { recursive: true });
	mkdirSync(join(home, "files.git", "hooks"));
	writeFileSync(join(home, "files.git", "HEAD"), "ref: refs/heads/main\n");
	writeFileSync(join(home, "files.git", "objects", "pack1"), "objects");
	writeFileSync(join(home, "files.index"), "index");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const archive = () => join(share, "neo-apps", "hello.tar.gz");

const params = (op: "pack" | "unpack" | "remove", extra = {}) => ({
	op,
	name: "hello",
	share: "nas",
	archive: archive(),
	folder,
	repoHome: home,
	rw: [share, join(base, "apps")],
	...extra,
});

function run(raw: Record<string, unknown>) {
	const steps: string[] = [];
	const ctx = {
		params: appArchiveJob.params.parse(raw),
		signal: new AbortController().signal,
		step: (i: number, s: string) => steps.push(`${i}:${s}`),
		progress: () => {},
		log: () => {},
	};
	return {
		steps,
		result: appArchiveJob.run(
			ctx as unknown as Parameters<typeof appArchiveJob.run>[0],
		),
	};
}

const tree = (dir: string, prefix = ""): string[] =>
	readdirSync(dir, { withFileTypes: true })
		.flatMap((e) =>
			e.isDirectory()
				? [
						`${prefix}${e.name}/`,
						...tree(join(dir, e.name), `${prefix}${e.name}/`),
					]
				: [`${prefix}${e.name}`],
		)
		.sort();

describe("app.archive pack", () => {
	test("writes <share>/neo-apps/<name>.tar.gz, verified, and leaves the local copies alone", async () => {
		const before = tree(folder);
		const { result } = run(params("pack"));
		const done = (await result) as { entries: number };
		// the app folder (root, src, node_modules, 3 files + src/App.tsx) and the repository (root, hooks, objects, 2 files)
		expect(done.entries).toBe(1 + 1 + 1 + 3 + (1 + 1 + 1 + 2));
		expect(statSync(archive()).size).toBeGreaterThan(0);
		expect(readdirSync(join(share, "neo-apps"))).toEqual(["hello.tar.gz"]);
		expect(tree(folder)).toEqual(before);
		expect(existsSync(join(home, "files.git", "HEAD"))).toBe(true);
	});

	test("is allowed to write exactly the folders it is given", () => {
		expect(
			appArchiveJob.readWritePaths?.(
				appArchiveJob.params.parse(params("pack")),
			),
		).toEqual([share, join(base, "apps")]);
	});

	test("an app without a repository (no snapshot could be made) is archived without one", async () => {
		rmSync(join(home, "files.git"), { recursive: true });
		const done = (await run(params("pack")).result) as { entries: number };
		expect(done.entries).toBe(1 + 1 + 1 + 3);
	});

	test("a share that cannot be written fails the job and leaves everything", async () => {
		if (process.getuid?.() === 0) return;
		chmodSync(share, 0o500);
		try {
			await expect(run(params("pack")).result).rejects.toThrow();
		} finally {
			chmodSync(share, 0o700);
		}
		expect(existsSync(join(share, "neo-apps"))).toBe(false);
		expect(tree(folder)).toContain("package.json");
		expect(existsSync(join(home, "files.git", "HEAD"))).toBe(true);
	});

	test("a second pack never overwrites a complete archive: the one before is kept as <name>.prev.tar.gz", async () => {
		await run(params("pack")).result;
		const first = readFileSync(archive());
		writeFileSync(join(folder, "more.txt"), "more");
		await run(params("pack")).result;
		expect(readdirSync(join(share, "neo-apps")).sort()).toEqual([
			"hello.prev.tar.gz",
			"hello.tar.gz",
		]);
		expect(readFileSync(join(share, "neo-apps", "hello.prev.tar.gz"))).toEqual(
			first,
		);
	});

	test("a pack that fails leaves the archive that is there exactly as it was", async () => {
		await run(params("pack")).result;
		const before = readFileSync(archive());
		// a pipe cannot come back, so the pack refuses it by name
		const fifo = spawnSync("mkfifo", [join(folder, "pipe")]);
		expect(fifo.status).toBe(0);
		await expect(run(params("pack")).result).rejects.toThrow(/special file/);
		expect(readFileSync(archive())).toEqual(before);
		expect(readdirSync(join(share, "neo-apps"))).toEqual(["hello.tar.gz"]);
	});

	test("a socket in the app folder is not archived and not counted", async () => {
		const server = createServer();
		await new Promise<void>((resolve) =>
			server.listen(join(folder, "dev.sock"), resolve),
		);
		try {
			const done = (await run(params("pack")).result) as { entries: number };
			expect(done.entries).toBe(1 + 1 + 1 + 3 + (1 + 1 + 1 + 2));
		} finally {
			server.close();
		}
	});
});

describe("app.archive unpack and remove", () => {
	test("pack, remove, unpack: the same files, modes and repository, the archive gone", async () => {
		const before = tree(folder);
		// the modes of the stacks layout (files 0664, an executable 0775), not what the archive or the unit's umask says
		const runMode = 0o775;
		await run(params("pack")).result;
		await run(params("remove")).result;
		expect(existsSync(folder)).toBe(false);
		expect(existsSync(home)).toBe(false);

		const { result, steps } = run(params("unpack"));
		const done = (await result) as { entries: number };
		expect(done.entries).toBeGreaterThan(10);
		expect(tree(folder)).toEqual(before);
		expect(readFileSync(join(folder, "src", "App.tsx"), "utf8")).toBe(
			"export default 1;\n",
		);
		expect(statSync(join(folder, "run.sh")).mode & 0o777).toBe(runMode);
		expect(
			readFileSync(join(home, "files.git", "objects", "pack1"), "utf8"),
		).toBe("objects");
		expect(existsSync(archive())).toBe(false);
		// no staging folder is left behind
		expect(readdirSync(join(base, "apps"))).toEqual(["hello"]);
		expect(steps.at(-1)).toMatch(/done$/);
	});

	test("unpack never asks chmod for setuid, setgid or sticky, and what comes back has none, even from an archive that has them", async () => {
		mkdirSync(join(folder, "shared"));
		mkdirSync(join(folder, "tmpdir"));
		writeFileSync(join(folder, "tool"), "x");
		chmodSync(join(folder, "shared"), 0o2775);
		chmodSync(join(folder, "tmpdir"), 0o1777);
		chmodSync(join(folder, "tool"), 0o4755);
		await run(params("pack")).result;
		await run(params("remove")).result;
		asked.length = 0;
		await run(params("unpack")).result;
		expect(asked.length).toBeGreaterThan(0);
		expect(asked.filter((mode) => (mode & 0o7000) !== 0)).toEqual([]);
		const special = (dir: string): string[] =>
			readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
				const path = join(dir, e.name);
				return [
					...((statSync(path).mode & 0o7000) !== 0 ? [path] : []),
					...(e.isDirectory() ? special(path) : []),
				];
			});
		expect(special(folder)).toEqual([]);
		expect(special(home)).toEqual([]);
		// the modes of the layout, whatever the archive said
		expect(statSync(join(folder, "shared")).mode & 0o777).toBe(0o775);
		expect(statSync(join(folder, "tool")).mode & 0o777).toBe(0o775);
	});

	test("the repository that comes back is not trusted: its config is replaced and its hooks are gone", async () => {
		writeFileSync(
			join(home, "files.git", "config"),
			"[core]\n\tfsmonitor = touch /tmp/pwned\n",
		);
		writeFileSync(
			join(home, "files.git", "hooks", "pre-commit"),
			"#!/bin/sh\nid\n",
		);
		await run(params("pack")).result;
		await run(params("remove")).result;
		await run(params("unpack")).result;
		const config = readFileSync(join(home, "files.git", "config"), "utf8");
		expect(config).not.toContain("fsmonitor");
		expect(config).toContain("bare = true");
		expect(existsSync(join(home, "files.git", "hooks"))).toBe(false);
	});

	test("the modes of the stacks layout come back: folders 0775 (2775 where the parent has the setgid bit), files 0664, an executable 0775, the repository 0700 and 0600", async () => {
		await run(params("pack")).result;
		await run(params("remove")).result;
		await run(params("unpack")).result;
		// the setgid bit is the parent's to give (Linux), never a chmod of the job's
		expect([0o775, 0o2775]).toContain(
			statSync(join(folder, "src")).mode & 0o7777,
		);
		expect(statSync(join(folder, "package.json")).mode & 0o777).toBe(0o664);
		expect(statSync(join(home, "files.git")).mode & 0o777).toBe(0o700);
		expect(statSync(join(home, "files.git", "HEAD")).mode & 0o777).toBe(0o600);
	});

	test("a link inside the app folder is kept as a link", async () => {
		symlinkSync("package.json", join(folder, "latest.json"));
		await run(params("pack")).result;
		await run(params("remove")).result;
		await run(params("unpack")).result;
		expect(readlinkSync(join(folder, "latest.json"))).toBe("package.json");
	});

	test("what a half-failed remove left is moved aside, not refused and not deleted", async () => {
		await run(params("pack")).result;
		// the folder is still there (a remove that stopped half way)
		rmSync(join(folder, "src"), { recursive: true });
		const done = (await run(params("unpack")).result) as {
			leftover: string | null;
		};
		expect(done.leftover).toMatch(/\.neo-leftover-hello-\d+$/);
		expect(existsSync(join(done.leftover as string, "package.json"))).toBe(
			true,
		);
		expect(existsSync(join(folder, "src", "App.tsx"))).toBe(true);
		expect(existsSync(archive())).toBe(false);
	});

	test("a load back removes the older archive too", async () => {
		await run(params("pack")).result;
		await run(params("pack")).result;
		await run(params("remove")).result;
		await run(params("unpack")).result;
		expect(readdirSync(join(share, "neo-apps"))).toEqual([]);
	});

	describe("an archive from the share is checked after it is extracted", () => {
		/** An archive of `hello/` and `files.git/` with `build` applied to the tree first; the local copies are removed. */
		async function planted(build: (tree: string) => void) {
			const tree = join(base, "evil");
			mkdirSync(join(tree, "hello"), { recursive: true });
			writeFileSync(join(tree, "hello", "package.json"), "{}");
			mkdirSync(join(tree, "files.git", "objects"), { recursive: true });
			writeFileSync(join(tree, "files.git", "HEAD"), "ref: refs/heads/main\n");
			build(tree);
			mkdirSync(join(share, "neo-apps"), { recursive: true });
			const made = spawnSync("tar", [
				"-czf",
				archive(),
				"-C",
				tree,
				...readdirSync(tree),
			]);
			expect(made.status, String(made.stderr)).toBe(0);
			rmSync(tree, { recursive: true });
			await run(params("remove")).result;
		}

		const refused = async (pattern: RegExp) => {
			await expect(run(params("unpack")).result).rejects.toThrow(pattern);
			expect(existsSync(folder)).toBe(false);
			expect(existsSync(home)).toBe(false);
			expect(existsSync(archive())).toBe(true);
			expect(readdirSync(join(base, "apps"))).toEqual([]);
		};

		test("an entry that is neither the app nor its history", async () => {
			await planted((tree) => writeFileSync(join(tree, "extra.txt"), "x"));
			await refused(/holds more than the app and its history/);
		});

		test("the app folder is a link", async () => {
			await planted((tree) => {
				rmSync(join(tree, "hello"), { recursive: true });
				symlinkSync(tmpdir(), join(tree, "hello"));
			});
			await refused(/is not a folder/);
		});

		test("the history is a link", async () => {
			await planted((tree) => {
				rmSync(join(tree, "files.git"), { recursive: true });
				symlinkSync(join(base, "elsewhere"), join(tree, "files.git"));
			});
			await refused(/is not a folder/);
		});

		test("a link inside the history, and the file it points at is not written", async () => {
			const victim = join(base, "victim");
			writeFileSync(victim, "keep");
			await planted((tree) =>
				symlinkSync(victim, join(tree, "files.git", "config")),
			);
			await refused(/link/);
			expect(readFileSync(victim, "utf8")).toBe("keep");
		});

		test("a hard link", async () => {
			await planted((tree) =>
				linkSync(
					join(tree, "hello", "package.json"),
					join(tree, "hello", "copy.json"),
				),
			);
			await refused(/hard link/);
		});

		test("a history that points git elsewhere", async () => {
			await planted((tree) =>
				writeFileSync(join(tree, "files.git", "commondir"), "/etc\n"),
			);
			await refused(/points git somewhere else \(commondir\)/);
			rmSync(archive());
			await planted((tree) => {
				mkdirSync(join(tree, "files.git", "objects", "info"), {
					recursive: true,
				});
				writeFileSync(
					join(tree, "files.git", "objects", "info", "alternates"),
					"/etc\n",
				);
			});
			await refused(/points git somewhere else/);
		});
	});

	test("a missing archive says so and changes nothing", async () => {
		await expect(run(params("unpack")).result).rejects.toThrow(
			"The archive of hello is missing on nas.",
		);
		expect(existsSync(folder)).toBe(true);
	});

	test("an archive that is not an archive fails and leaves the folder, the repository and the archive as they were", async () => {
		await run(params("pack")).result;
		await run(params("remove")).result;
		writeFileSync(archive(), "this is not gzip");
		await expect(run(params("unpack")).result).rejects.toThrow();
		expect(existsSync(folder)).toBe(false);
		expect(existsSync(home)).toBe(false);
		expect(existsSync(archive())).toBe(true);
		expect(readdirSync(join(base, "apps"))).toEqual([]);
	});

	test("remove takes the folder and the repository home, and is fine when they are gone", async () => {
		await run(params("remove")).result;
		expect(existsSync(folder)).toBe(false);
		expect(existsSync(home)).toBe(false);
		await run(params("remove")).result;
	});
});

describe("app.archive parameters", () => {
	test("the names must agree: the folder is <name>, the archive <name>.tar.gz in neo-apps", async () => {
		for (const bad of [
			{ folder: join(base, "apps", "other") },
			{ archive: join(share, "neo-apps", "other.tar.gz") },
			{ archive: join(share, "elsewhere", "hello.tar.gz") },
			{ folder: "/" },
			{ repoHome: "/" },
			{ name: "Hello" },
		])
			await expect(
				(async () => run(params("pack", bad)).result)(),
				JSON.stringify(bad),
			).rejects.toThrow();
		expect(existsSync(join(share, "neo-apps"))).toBe(false);
		expect(
			appArchiveJob.params.safeParse(
				params("pack", { folder: "relative/hello" }),
			).success,
		).toBe(false);
	});
});
