import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_OPS, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createFirmwareModule, type FirmwareDeps } from "./firmware.js";
import { runSwapRace } from "./firmware-race.js";
import { runOp } from "./ops.js";

const UUID = "0c6f3a52-9d41-4a4e-8d57-3f6e7b1c2a10";
const NAME = "win11";

let root: string;
/** The helper's clock: the sets of older files are named by it. */
let clock: number;
let chowns: { path: string; uid: number; gid: number }[];

const deps = (over: Partial<FirmwareDeps> = {}): FirmwareDeps => ({
	nvramDir: join(root, "nvram"),
	swtpmDir: join(root, "swtpm"),
	keptDir: join(root, "kept"),
	now: () => clock,
	qemuRunDir: join(root, "run"),
	swtpmRunDir: join(root, "run", "swtpm"),
	qemuConf: join(root, "qemu.conf"),
	passwd: join(root, "passwd"),
	group: join(root, "group"),
	fchown: async (_handle, uid, gid) =>
		void chowns.push({ path: "(file)", uid, gid }),
	// No /proc on the development machine: the path of an open descriptor is found by its inode in the two directories.
	resolveFd: async (fd) => {
		const open = fstatSync(fd);
		for (const dir of [join(root, "nvram"), tpmDir()]) {
			if (!existsSync(dir)) continue;
			for (const name of readdirSync(dir)) {
				const st = lstatSync(join(dir, name));
				if (st.ino === open.ino && st.dev === open.dev) return join(dir, name);
			}
		}
		return "";
	},
	// No /proc on the development machine: the folder is used by the path it was opened with.
	dirPath: (_handle, opened) => opened,
	rootUid: process.getuid?.() ?? 0,
	maxBytes: 1024 * 1024,
	...over,
});

const handlers = (d = deps()) => {
	const module = createFirmwareModule(d);
	return module.ops as unknown as Record<
		string,
		(a: unknown) => Promise<Record<string, unknown>>
	>;
};
const call = async (
	op: "vm.firmware.read" | "vm.firmware.write",
	args: unknown,
) => runOp(handlers() as never, op, args).then((r) => r.result as never);

const b64 = (text: string) => Buffer.from(text).toString("base64");
const tpmDir = () => join(root, "swtpm", UUID, "tpm2");
/** The text of every file in neod's folder for older files. */
const asideContents = (dir = join(root, "kept")): string[] =>
	existsSync(dir)
		? readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
				e.isDirectory()
					? asideContents(join(dir, e.name))
					: [readFileSync(join(dir, e.name), "utf8")],
			)
		: [];

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "neo-fw-")));
	chowns = [];
	clock = Date.UTC(2026, 11, 23, 14, 0, 0);
	for (const dir of ["nvram", "swtpm", "run/swtpm"])
		mkdirSync(join(root, dir), { recursive: true });
	mkdirSync(join(root, "kept"), { mode: 0o700 });
	writeFileSync(join(root, "qemu.conf"), '# libvirt\nswtpm_user = "tss"\n');
	writeFileSync(
		join(root, "passwd"),
		"root:x:0:0:r:/root:/bin/sh\ntss:x:106:107::/:/bin/false\n",
	);
	writeFileSync(join(root, "group"), "root:x:0:\ntss:x:107:\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const seedTpm = () => {
	mkdirSync(tpmDir(), { recursive: true });
	writeFileSync(join(tpmDir(), "tpm2-00.permall"), "TPMSTATE-OLD");
};

describe("vm.firmware.read", () => {
	test("returns the NVRAM and the regular files of the swtpm directory", async () => {
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-BYTES");
		seedTpm();
		const out = (await call("vm.firmware.read", {
			name: NAME,
			uuid: UUID,
		})) as {
			nvram: string;
			tpm: { name: string; data: string }[];
			skipped: string[];
		};
		expect(Buffer.from(out.nvram, "base64").toString()).toBe("NVRAM-BYTES");
		expect(
			out.tpm.map((f) => [f.name, Buffer.from(f.data, "base64").toString()]),
		).toEqual([["tpm2-00.permall", "TPMSTATE-OLD"]]);
	});

	test("a BIOS machine without a TPM gives nulls", async () => {
		expect(await call("vm.firmware.read", { name: NAME, uuid: UUID })).toEqual({
			nvram: null,
			tpm: null,
			skipped: [],
		});
	});

	test("refuses a symlinked nvram file", async () => {
		writeFileSync(join(root, "victim"), "secret");
		symlinkSync(
			join(root, "victim"),
			join(root, "nvram", `${NAME}_VARS.qcow2`),
		);
		await expect(
			call("vm.firmware.read", { name: NAME, uuid: UUID }),
		).rejects.toThrow(NeoError);
	});

	test("a symlink or a directory in the tpm2 directory is skipped and reported", async () => {
		seedTpm();
		writeFileSync(join(root, "victim"), "secret");
		symlinkSync(join(root, "victim"), join(tpmDir(), "link.bin"));
		mkdirSync(join(tpmDir(), "sub"));
		writeFileSync(join(tpmDir(), ".hidden"), "x");
		const out = (await call("vm.firmware.read", {
			name: NAME,
			uuid: UUID,
		})) as {
			tpm: { name: string }[];
			skipped: string[];
		};
		expect(out.tpm.map((f) => f.name)).toEqual(["tpm2-00.permall"]);
		expect(out.skipped.sort()).toEqual([".hidden", "link.bin", "sub"]);
	});

	test("a tpm2 directory that is a symlink is refused", async () => {
		mkdirSync(join(root, "swtpm", UUID), { recursive: true });
		mkdirSync(join(root, "elsewhere"));
		writeFileSync(join(root, "elsewhere", "a"), "x");
		symlinkSync(join(root, "elsewhere"), tpmDir());
		await expect(
			call("vm.firmware.read", { name: NAME, uuid: UUID }),
		).rejects.toThrow(NeoError);
	});

	test("state over the size limit is refused", async () => {
		writeFileSync(
			join(root, "nvram", `${NAME}_VARS.qcow2`),
			Buffer.alloc(900 * 1024),
		);
		seedTpm();
		writeFileSync(join(tpmDir(), "big"), Buffer.alloc(200 * 1024));
		await expect(
			call("vm.firmware.read", { name: NAME, uuid: UUID }),
		).rejects.toThrow(/too large/);
	});

	test("hostile names and uuids do not pass the schema", () => {
		for (const bad of [
			{ name: "../x", uuid: UUID },
			{ name: "a/b", uuid: UUID },
			{ name: NAME, uuid: "../../etc" },
			{ name: NAME, uuid: UUID, extra: 1 },
		])
			expect(HELPER_OPS["vm.firmware.read"].args.safeParse(bad).success).toBe(
				false,
			);
	});
});

describe("vm.firmware.write", () => {
	const write = (step: string, extra: object = {}) =>
		call("vm.firmware.write", { name: NAME, uuid: UUID, step, ...extra });

	test("is refused while the domain runs", async () => {
		writeFileSync(join(root, "run", `${NAME}.xml`), "<domain/>");
		await expect(write("stage", { nvram: b64("N") })).rejects.toThrow(
			/running/,
		);
		rmSync(join(root, "run", `${NAME}.xml`));
		await write("stage", { nvram: b64("N") });
		writeFileSync(join(root, "run", "swtpm", `3-${NAME}-swtpm.pid`), "123");
		await expect(write("commit")).rejects.toThrow(/TPM is running/);
		await expect(write("revert")).rejects.toThrow(/TPM is running/);
	});

	test("settle and discard do not wait for a running machine, and a commit that has nothing to do says so first (m-3)", async () => {
		seedTpm();
		await write("stage", {
			tpm: [{ name: "tpm2-00.permall", data: b64("NEW") }],
		});
		await write("commit", { keep: true });
		writeFileSync(join(root, "run", `${NAME}.xml`), "<domain/>");
		await expect(write("commit")).rejects.toThrow(/Nothing is staged/);
		await write("settle");
		await write("discard");
		expect(readdirSync(tpmDir())).toEqual(["tpm2-00.permall"]);
	});

	test("stage writes .neo-new files 0600 owned by the swtpm user and changes nothing else", async () => {
		seedTpm();
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-OLD");
		await write("stage", {
			nvram: b64("NVRAM-NEW"),
			tpm: [{ name: "tpm2-00.permall", data: b64("TPMSTATE-NEW") }],
		});
		const staged = join(tpmDir(), "tpm2-00.permall.neo-new");
		expect(readFileSync(staged, "utf8")).toBe("TPMSTATE-NEW");
		expect(statSync(staged).mode & 0o777).toBe(0o600);
		expect(
			statSync(join(root, "nvram", `${NAME}_VARS.qcow2.neo-new-${UUID}`)).mode &
				0o777,
		).toBe(0o600);
		expect(readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8")).toBe(
			"TPMSTATE-OLD",
		);
		expect(
			readFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "utf8"),
		).toBe("NVRAM-OLD");
	});

	test("a new uuid gets its tpm2 directory 0700 with the swtpm owner", async () => {
		await write("stage", {
			tpm: [{ name: "tpm2-00.permall", data: b64("S") }],
		});
		expect(statSync(tpmDir()).mode & 0o777).toBe(0o700);
		// The machine's folder, the tpm2 folder and the staged file, each by descriptor.
		const owned = chowns.filter((c) => c.uid === 106 && c.gid === 107);
		expect(owned).toHaveLength(3);
	});

	test("commit swaps the new files in, removes state the new set lacks and leaves no .neo-prev", async () => {
		seedTpm();
		writeFileSync(join(tpmDir(), "tpm2-00.volatilestate"), "STALE");
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-OLD");
		await write("stage", {
			nvram: b64("NVRAM-NEW"),
			tpm: [{ name: "tpm2-00.permall", data: b64("TPMSTATE-NEW") }],
		});
		await write("commit");
		expect(readdirSync(tpmDir())).toEqual(["tpm2-00.permall"]);
		expect(readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8")).toBe(
			"TPMSTATE-NEW",
		);
		expect(
			readFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "utf8"),
		).toBe("NVRAM-NEW");
		expect(readdirSync(join(root, "nvram"))).toEqual([`${NAME}_VARS.qcow2`]);
	});

	test("a stage that fails half way (the owner cannot be set) leaves no .neo-new file behind", async () => {
		seedTpm();
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-OLD");
		const failing = handlers(
			deps({
				fchown: async () => {
					throw new Error("EPERM");
				},
			}),
		);
		await expect(
			runOp(failing as never, "vm.firmware.write", {
				name: NAME,
				uuid: UUID,
				step: "stage",
				nvram: b64("NVRAM-NEW"),
				tpm: [{ name: "tpm2-00.permall", data: b64("TPMSTATE-NEW") }],
			}),
		).rejects.toThrow();
		expect(readdirSync(tpmDir())).toEqual(["tpm2-00.permall"]);
		expect(readdirSync(join(root, "nvram"))).toEqual([`${NAME}_VARS.qcow2`]);
	});

	test("revert leaves no .neo-new file and the old state in place", async () => {
		seedTpm();
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-OLD");
		await write("stage", {
			nvram: b64("NVRAM-NEW"),
			tpm: [{ name: "tpm2-00.permall", data: b64("TPMSTATE-NEW") }],
		});
		await write("revert");
		expect(readdirSync(tpmDir())).toEqual(["tpm2-00.permall"]);
		expect(readdirSync(join(root, "nvram"))).toEqual([`${NAME}_VARS.qcow2`]);
		expect(readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8")).toBe(
			"TPMSTATE-OLD",
		);
	});

	test("revert puts .neo-prev files back after a commit that stopped half way", async () => {
		seedTpm();
		writeFileSync(join(tpmDir(), "tpm2-00.permall.neo-prev"), "TPMSTATE-OLD2");
		await write("revert");
		expect(readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8")).toBe(
			"TPMSTATE-OLD2",
		);
		expect(existsSync(join(tpmDir(), "tpm2-00.permall.neo-prev"))).toBe(false);
	});

	test("commit with keep leaves the old state beside the new one; revert after it puts the old state back, also for files that were new", async () => {
		seedTpm();
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-OLD");
		writeFileSync(join(tpmDir(), "tpm2-00.volatilestate"), "STALE");
		await write("stage", {
			nvram: b64("NVRAM-NEW"),
			tpm: [
				{ name: "tpm2-00.permall", data: b64("TPMSTATE-NEW") },
				{ name: "tpm2-01.brandnew", data: b64("ONLY-IN-THE-BACKUP") },
			],
		});
		await write("commit", { keep: true });
		expect(readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8")).toBe(
			"TPMSTATE-NEW",
		);
		expect(existsSync(join(tpmDir(), "tpm2-00.permall.neo-prev"))).toBe(true);
		expect(existsSync(join(tpmDir(), "tpm2-01.brandnew.neo-none"))).toBe(true);
		// a repeated commit (its answer was lost) has nothing staged and changes nothing
		await expect(write("commit", { keep: true })).rejects.toThrow(
			/Nothing is staged/,
		);
		await write("revert");
		expect(readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8")).toBe(
			"TPMSTATE-OLD",
		);
		expect(readFileSync(join(tpmDir(), "tpm2-00.volatilestate"), "utf8")).toBe(
			"STALE",
		);
		expect(readdirSync(tpmDir()).sort()).toEqual([
			"tpm2-00.permall",
			"tpm2-00.volatilestate",
		]);
		expect(
			readFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "utf8"),
		).toBe("NVRAM-OLD");
		expect(readdirSync(join(root, "nvram"))).toEqual([`${NAME}_VARS.qcow2`]);
	});

	test("a machine that had no firmware state has none again after a revert of a kept commit", async () => {
		await write("stage", {
			nvram: b64("NVRAM-NEW"),
			tpm: [{ name: "tpm2-00.permall", data: b64("TPMSTATE-NEW") }],
		});
		await write("commit", { keep: true });
		await write("revert");
		expect(readdirSync(tpmDir())).toEqual([]);
		expect(readdirSync(join(root, "nvram"))).toEqual([]);
	});

	test("settle deletes what a kept commit left, of this machine only, and a revert after it changes nothing", async () => {
		seedTpm();
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-OLD");
		// another machine's kept copy in the shared NVRAM folder is not this machine's to settle
		writeFileSync(join(root, "nvram", "other_VARS.qcow2.neo-prev"), "OTHER");
		await write("stage", {
			nvram: b64("NVRAM-NEW"),
			tpm: [{ name: "tpm2-00.permall", data: b64("TPMSTATE-NEW") }],
		});
		await write("commit", { keep: true });
		await write("settle");
		expect(readdirSync(tpmDir())).toEqual(["tpm2-00.permall"]);
		expect(readdirSync(join(root, "nvram")).sort()).toEqual([
			"other_VARS.qcow2.neo-prev",
			`${NAME}_VARS.qcow2`,
		]);
		await write("revert");
		expect(readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8")).toBe(
			"TPMSTATE-NEW",
		);
		// settling twice, or when nothing was kept, is fine
		await write("settle");
	});

	test("stage never replays the kept state of an earlier restore: it is refused and nothing changes (review I-A)", async () => {
		seedTpm();
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-OLD");
		await write("stage", {
			nvram: b64("NVRAM-1"),
			tpm: [{ name: "tpm2-00.permall", data: b64("TPM-1") }],
		});
		await write("commit", { keep: true });
		// the machine ran for a month: its TPM state moved on; nobody settled the first restore
		writeFileSync(join(tpmDir(), "tpm2-00.permall"), "TPM-LIVE-NOW");
		await expect(
			write("stage", {
				nvram: b64("NVRAM-2"),
				tpm: [{ name: "tpm2-00.permall", data: b64("TPM-2") }],
			}),
		).rejects.toThrow(/earlier restore/);
		expect(readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8")).toBe(
			"TPM-LIVE-NOW",
		);
		expect(
			readFileSync(join(tpmDir(), "tpm2-00.permall.neo-prev"), "utf8"),
		).toBe("TPMSTATE-OLD");
		expect(existsSync(join(tpmDir(), "tpm2-00.permall.neo-new"))).toBe(false);
		expect(
			existsSync(join(root, "nvram", `${NAME}_VARS.qcow2.neo-new-${UUID}`)),
		).toBe(false);
		// once the first restore is settled, the next one may stage
		await write("settle");
		await write("stage", { nvram: b64("NVRAM-2") });
	});

	test("a kept .neo-none marker of an earlier restore also refuses a stage, and the live files stay", async () => {
		await write("stage", {
			tpm: [{ name: "tpm2-00.permall", data: b64("T1") }],
		});
		await write("commit", { keep: true });
		await expect(
			write("stage", { tpm: [{ name: "tpm2-00.permall", data: b64("T2") }] }),
		).rejects.toThrow(/earlier restore/);
		expect(readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8")).toBe("T1");
	});

	test("stage replaces the .neo-new leftovers of an abandoned stage and touches nothing else", async () => {
		seedTpm();
		writeFileSync(join(tpmDir(), "tpm2-00.permall.neo-new"), "ABANDONED");
		await write("stage", {
			tpm: [{ name: "tpm2-00.permall", data: b64("TPM-NEW") }],
		});
		expect(
			readFileSync(join(tpmDir(), "tpm2-00.permall.neo-new"), "utf8"),
		).toBe("TPM-NEW");
		expect(readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8")).toBe(
			"TPMSTATE-OLD",
		);
	});

	test("discard removes the staged files only: live files and kept copies stay", async () => {
		seedTpm();
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-OLD");
		await write("stage", {
			nvram: b64("NVRAM-NEW"),
			tpm: [{ name: "tpm2-00.permall", data: b64("TPMSTATE-NEW") }],
		});
		await write("discard");
		expect(readdirSync(tpmDir())).toEqual(["tpm2-00.permall"]);
		expect(readdirSync(join(root, "nvram"))).toEqual([`${NAME}_VARS.qcow2`]);
		// a kept copy of an earlier restore is not the business of a discard
		writeFileSync(join(tpmDir(), "tpm2-00.permall.neo-prev"), "KEPT");
		writeFileSync(join(tpmDir(), "tpm2-01.x.neo-none"), "");
		await write("discard");
		expect(readdirSync(tpmDir()).sort()).toEqual([
			"tpm2-00.permall",
			"tpm2-00.permall.neo-prev",
			"tpm2-01.x.neo-none",
		]);
		expect(readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8")).toBe(
			"TPMSTATE-OLD",
		);
	});

	test("a TPM file name that ends like a kept-copy marker is refused", async () => {
		await expect(
			write("stage", {
				tpm: [{ name: "tpm2-00.neo-none", data: b64("S") }],
			}),
		).rejects.toThrow(/ends like a staging file/);
	});

	test("a symlink planted at the staging path is replaced, not followed", async () => {
		writeFileSync(join(root, "victim"), "VICTIM");
		symlinkSync(
			join(root, "victim"),
			join(root, "nvram", `${NAME}_VARS.qcow2.neo-new-${UUID}`),
		);
		await write("stage", { nvram: b64("NVRAM-NEW") });
		expect(readFileSync(join(root, "victim"), "utf8")).toBe("VICTIM");
		expect(
			lstatSync(
				join(root, "nvram", `${NAME}_VARS.qcow2.neo-new-${UUID}`),
			).isSymbolicLink(),
		).toBe(false);
	});

	test("a symlink planted at the nvram path is swapped out by commit, not followed", async () => {
		writeFileSync(join(root, "victim"), "VICTIM");
		symlinkSync(
			join(root, "victim"),
			join(root, "nvram", `${NAME}_VARS.qcow2`),
		);
		await write("stage", { nvram: b64("NVRAM-NEW") });
		await write("commit");
		expect(readFileSync(join(root, "victim"), "utf8")).toBe("VICTIM");
		expect(
			readFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "utf8"),
		).toBe("NVRAM-NEW");
	});

	test("a tpm2 directory that is a symlink is refused", async () => {
		mkdirSync(join(root, "swtpm", UUID), { recursive: true });
		mkdirSync(join(root, "elsewhere"));
		symlinkSync(join(root, "elsewhere"), tpmDir());
		await expect(
			write("stage", { tpm: [{ name: "tpm2-00.permall", data: b64("S") }] }),
		).rejects.toThrow(NeoError);
		expect(readdirSync(join(root, "elsewhere"))).toEqual([]);
	});

	test("commit with nothing staged is NOT_FOUND; an empty stage is INVALID", async () => {
		await expect(write("commit")).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(write("stage")).rejects.toMatchObject({ code: "INVALID" });
	});

	test("stage of a path outside the two directories is impossible by construction", () => {
		const schema = HELPER_OPS["vm.firmware.write"].args;
		for (const name of ["../../etc/passwd", "a/b", "x\0y"])
			expect(
				schema.safeParse({ name, uuid: UUID, step: "stage", nvram: "AA==" })
					.success,
			).toBe(false);
		for (const file of ["../x", "a/b", ".hidden", "a b", "x".repeat(65), ""])
			expect(
				schema.safeParse({
					name: NAME,
					uuid: UUID,
					step: "stage",
					tpm: [{ name: file, data: "AA==" }],
				}).success,
			).toBe(false);
		expect(
			schema.safeParse({ name: NAME, uuid: "not-a-uuid", step: "stage" })
				.success,
		).toBe(false);
	});

	test("two tpm files of one name and state over the limit are refused", async () => {
		await expect(
			write("stage", {
				tpm: [
					{ name: "a", data: b64("1") },
					{ name: "a", data: b64("2") },
				],
			}),
		).rejects.toThrow(/one name/);
		await expect(
			write("stage", {
				nvram: Buffer.alloc(2 * 1024 * 1024).toString("base64"),
			}),
		).rejects.toThrow(/too large/);
	});

	test("an unknown swtpm user is UNAVAILABLE", async () => {
		writeFileSync(join(root, "qemu.conf"), 'swtpm_user = "ghost"\n');
		await expect(
			write("stage", { tpm: [{ name: "a", data: b64("1") }] }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("state a guest wrote is never replaced, and two steps never interleave (fix round 3)", () => {
	const UUID2 = "7d1e0b6a-2f4c-4b8e-9a3d-5c6b7a8f9e01";
	const sha = (text: string) => createHash("sha256").update(text).digest("hex");
	const write = (step: string, extra: object = {}, uuid = UUID) =>
		call("vm.firmware.write", { name: NAME, uuid, step, ...extra });
	const nvramOf = () =>
		readFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "utf8");
	const permall = () => readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8");

	test("a commit whose live files are not the expected ones changes nothing (I-1 forward)", async () => {
		seedTpm();
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-OLD");
		await write("stage", {
			nvram: b64("NVRAM-NEW"),
			tpm: [{ name: "tpm2-00.permall", data: b64("TPMSTATE-NEW") }],
		});
		const before = {
			nvram: sha("NVRAM-OLD"),
			"tpm/tpm2-00.permall": sha("TPMSTATE-OLD"),
		};
		// the machine ran: its TPM state moved on
		writeFileSync(join(tpmDir(), "tpm2-00.permall"), "TPM-WRITTEN-BY-GUEST");
		await expect(
			write("commit", { keep: true, expect: before }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("has changed since"),
		});
		expect(permall()).toBe("TPM-WRITTEN-BY-GUEST");
		expect(nvramOf()).toBe("NVRAM-OLD");
		expect(readdirSync(tpmDir()).sort()).toEqual([
			"tpm2-00.permall",
			"tpm2-00.permall.neo-new",
		]);
		// a file the guest made is a change too
		writeFileSync(join(tpmDir(), "tpm2-00.permall"), "TPMSTATE-OLD");
		writeFileSync(join(tpmDir(), "tpm2-00.volatilestate"), "V");
		await expect(write("commit", { expect: before })).rejects.toThrow(
			/has changed since/,
		);
		rmSync(join(tpmDir(), "tpm2-00.volatilestate"));
		// unchanged: the commit goes through
		await write("commit", { keep: true, expect: before });
		expect(permall()).toBe("TPMSTATE-NEW");
	});

	test("a revert of a kept commit over live files the guest has written since changes nothing (I-1 backward)", async () => {
		seedTpm();
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-OLD");
		await write("stage", {
			nvram: b64("NVRAM-NEW"),
			tpm: [{ name: "tpm2-00.permall", data: b64("TPMSTATE-NEW") }],
		});
		await write("commit", { keep: true });
		const after = {
			nvram: sha("NVRAM-NEW"),
			"tpm/tpm2-00.permall": sha("TPMSTATE-NEW"),
		};
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-USED");
		await expect(write("revert", { expect: after })).rejects.toThrow(
			/has changed since/,
		);
		expect(nvramOf()).toBe("NVRAM-USED");
		expect(permall()).toBe("TPMSTATE-NEW");
		expect(
			readFileSync(
				join(root, "nvram", `${NAME}_VARS.qcow2.neo-prev-${UUID}`),
				"utf8",
			),
		).toBe("NVRAM-OLD");
		expect(
			readFileSync(join(tpmDir(), "tpm2-00.permall.neo-prev"), "utf8"),
		).toBe("TPMSTATE-OLD");
		// unchanged: the old state comes back
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-NEW");
		await write("revert", { expect: after });
		expect(nvramOf()).toBe("NVRAM-OLD");
		expect(permall()).toBe("TPMSTATE-OLD");
	});

	test("two commits at once for one machine run one after the other: the state is never lost (I-2)", async () => {
		seedTpm();
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-OLD");
		// one helper (one process), and a pause at every point where two calls could interleave
		const module = handlers(
			deps({
				hook: () => new Promise((r) => setTimeout(r, 5)),
			}),
		);
		const step = (s: string, extra: object = {}) =>
			runOp(module as never, "vm.firmware.write", {
				name: NAME,
				uuid: UUID,
				step: s,
				...extra,
			});
		await step("stage", {
			nvram: b64("NVRAM-NEW"),
			tpm: [{ name: "tpm2-00.permall", data: b64("TPMSTATE-NEW") }],
		});
		const results = await Promise.allSettled([step("commit"), step("commit")]);
		expect(results.map((r) => r.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect(nvramOf()).toBe("NVRAM-NEW");
		expect(permall()).toBe("TPMSTATE-NEW");
		// two reverts after a kept commit: the old state comes back once and stays
		await step("stage", { nvram: b64("NVRAM-2") });
		await step("commit", { keep: true });
		await Promise.all([step("revert"), step("revert")]);
		expect(nvramOf()).toBe("NVRAM-NEW");
	});

	test("a machine made again under the same name neither sees nor deletes the kept files of the earlier one (m-1)", async () => {
		writeFileSync(join(root, "nvram", `${NAME}_VARS.qcow2`), "NVRAM-OLD");
		await write("stage", { nvram: b64("NVRAM-1") });
		await write("commit", { keep: true });
		// the owner deletes the machine (libvirt removes its NVRAM file) and makes a new one of that name
		rmSync(join(root, "nvram", `${NAME}_VARS.qcow2`));
		await write("stage", { nvram: b64("NVRAM-OF-THE-NEW-ONE") }, UUID2);
		await write("commit", {}, UUID2);
		await write("settle", {}, UUID2);
		expect(
			readFileSync(
				join(root, "nvram", `${NAME}_VARS.qcow2.neo-prev-${UUID}`),
				"utf8",
			),
		).toBe("NVRAM-OLD");
		// the earlier machine's own settle removes only its own kept file
		await write("settle");
		expect(readdirSync(join(root, "nvram"))).toEqual([`${NAME}_VARS.qcow2`]);
		expect(nvramOf()).toBe("NVRAM-OF-THE-NEW-ONE");
	});
});

describe("a step cut off between any two file operations is finished by running it again (fix round 4, N-1)", () => {
	const DIED = new Error("the helper process died");
	const sha = (text: string) => createHash("sha256").update(text).digest("hex");
	const NV = `${NAME}_VARS.qcow2`;
	const TAG = `-${UUID}`;
	/** The machine as it is: NVRAM, a TPM state and a volatile state the backup does not have. */
	const OLD: Record<string, string> = {
		nvram: "NVRAM-OLD",
		"tpm2-00.permall": "TPM-OLD",
		"tpm2-00.volatilestate": "STALE",
	};
	/** The backup: NVRAM, the TPM state, and a TPM file the machine does not have. */
	const NEW: Record<string, string> = {
		nvram: "NVRAM-NEW",
		"tpm2-00.permall": "TPM-NEW",
		"tpm2-01.brandnew": "ONLY-IN-THE-BACKUP",
	};
	const fingerprint = (state: Record<string, string>) =>
		Object.fromEntries(
			Object.entries(state).map(([k, v]) => [
				k === "nvram" ? "nvram" : `tpm/${k}`,
				sha(v),
			]),
		);
	const before = fingerprint(OLD);
	const after = fingerprint(NEW);
	/** What the restore's undo and the check send with a revert. */
	const BACK = { expect: after, was: before };
	/** Where a file of the machine is: `nvram/<file>` or `tpm/<file>`, with a helper suffix. */
	const at = (key: string, suffix = "") =>
		key === "nvram"
			? `nvram/${NV}${suffix}${suffix ? TAG : ""}`
			: `tpm/${key}${suffix}`;
	/** Every file of the machine and every helper file beside it, by content. */
	const files = (): Record<string, string> => {
		const out: Record<string, string> = {};
		for (const e of readdirSync(join(root, "nvram")))
			out[`nvram/${e}`] = readFileSync(join(root, "nvram", e), "utf8");
		if (existsSync(tpmDir()))
			for (const e of readdirSync(tpmDir()))
				out[`tpm/${e}`] = readFileSync(join(tpmDir(), e), "utf8");
		return out;
	};
	/** Exactly this state live, and no helper file left. */
	const only = (state: Record<string, string>) =>
		Object.fromEntries(Object.entries(state).map(([k, v]) => [at(k), v]));
	/** The backup's state live, and the old one kept beside it. */
	const KEPT = {
		...only(NEW),
		[at("nvram", ".neo-prev")]: OLD.nvram,
		[at("tpm2-00.permall", ".neo-prev")]: OLD["tpm2-00.permall"],
		[at("tpm2-00.volatilestate", ".neo-prev")]: OLD["tpm2-00.volatilestate"],
		[at("tpm2-01.brandnew", ".neo-none")]: "",
	};
	const seed = () => {
		rmSync(join(root, "nvram"), { recursive: true, force: true });
		rmSync(join(root, "swtpm", UUID), { recursive: true, force: true });
		mkdirSync(join(root, "nvram"));
		mkdirSync(tpmDir(), { recursive: true });
		// (each cut point starts with nothing kept: what is found there afterwards is that run's)
		rmSync(join(root, "kept"), { recursive: true, force: true });
		mkdirSync(join(root, "kept"), { mode: 0o700 });
		for (const [k, v] of Object.entries(OLD))
			writeFileSync(join(root, at(k).replace(/^tpm/, `swtpm/${UUID}/tpm2`)), v);
	};
	const write = (step: string, extra: object = {}) =>
		call("vm.firmware.write", { name: NAME, uuid: UUID, step, ...extra });
	/** What a step removed or replaced is in neod's folder, whatever cut it on the way. */
	const keptAside = (state: Record<string, string>, label: string) => {
		for (const [k, v] of Object.entries(state))
			expect(asideContents(), `${label}: ${k} is kept aside`).toContain(v);
	};
	const stage = () =>
		write("stage", {
			nvram: b64(NEW.nvram as string),
			tpm: ["tpm2-00.permall", "tpm2-01.brandnew"].map((name) => ({
				name,
				data: b64(NEW[name] as string),
			})),
		});

	/**
	 * A helper process that dies at its `nth` file operation: that one and every later one never happen, and nothing of its own
	 * clean-up runs (as when the box loses power). Every point but the opening of the folders counts.
	 */
	const dying = (nth: number) => {
		let seen = 0;
		let dead = false;
		const ops = handlers(
			deps({
				hook: (point) => {
					if (point === "opened") return;
					if (dead) throw DIED;
					seen += 1;
					if (seen === nth) {
						dead = true;
						throw DIED;
					}
				},
			}),
		);
		return {
			run: (step: string, extra: object = {}) =>
				runOp(ops as never, "vm.firmware.write", {
					name: NAME,
					uuid: UUID,
					step,
					...extra,
				}),
			died: () => dead,
		};
	};

	/**
	 * Runs `step` on a helper that dies at its 1st, 2nd, ... file operation until one run gets through; after each cut, `then` (a fresh
	 * helper, as after the restart) must end in the right state. Returns how many cut points there were.
	 */
	async function everyCut(
		prepare: () => Promise<void>,
		step: string,
		extra: object,
		then: (nth: number) => Promise<void>,
	): Promise<number> {
		for (let nth = 1; nth < 50; nth++) {
			seed();
			await prepare();
			const helper = dying(nth);
			const ran = await helper.run(step, extra).then(
				() => true,
				() => false,
			);
			if (!helper.died()) {
				expect(ran).toBe(true);
				return nth - 1;
			}
			await then(nth);
		}
		throw new Error("no end");
	}

	/** At every cut: each file's old content is live or kept, its new content live or staged. A live file is never just gone. */
	const nothingLost = (nth: number, staged: boolean) => {
		const f = files();
		for (const [k, v] of Object.entries(OLD))
			expect(
				f[at(k)] === v || f[at(k, ".neo-prev")] === v,
				`cut ${nth}: the old ${k}`,
			).toBe(true);
		if (staged)
			for (const [k, v] of Object.entries(NEW))
				expect(
					f[at(k)] === v || f[at(k, ".neo-new")] === v,
					`cut ${nth}: the new ${k}`,
				).toBe(true);
	};

	test("a kept commit cut off anywhere: run again it ends kept, and the revert after it gives back the old state exactly", async () => {
		const cuts = await everyCut(
			stage,
			"commit",
			{ keep: true, expect: before },
			async (nth) => {
				nothingLost(nth, true);
				await write("commit", { keep: true, expect: before });
				expect(files(), `cut ${nth}`).toEqual(KEPT);
				await write("revert", BACK);
				expect(files(), `cut ${nth}`).toEqual(only(OLD));
			},
		);
		// 1 TPM file set aside, 2 swaps, a marker (unlink + create) and its swap
		expect(cuts).toBe(8);
	});

	test("a kept commit cut off anywhere: the undo's revert (expect: after) gives back the old state, never 'has changed since'", async () => {
		const cuts = await everyCut(
			stage,
			"commit",
			{ keep: true, expect: before },
			async (nth) => {
				await write("revert", BACK);
				expect(files(), `cut ${nth}`).toEqual(only(OLD));
			},
		);
		expect(cuts).toBe(8);
	});

	test("a revert cut off anywhere: run again it gives back the old state exactly", async () => {
		const cuts = await everyCut(
			async () => {
				await stage();
				await write("commit", { keep: true, expect: before });
			},
			"revert",
			BACK,
			async (nth) => {
				nothingLost(nth, false);
				await write("revert", BACK);
				expect(files(), `cut ${nth}`).toEqual(only(OLD));
				keptAside(NEW, `cut ${nth}`);
				// a commit never takes a cut revert for its own: nothing is staged any more
				await expect(write("commit", { keep: true })).rejects.toThrow(
					/Nothing is staged/,
				);
			},
		);
		// first what the revert replaces or removes is kept aside (the 2 TPM files: machine folder, set, 2 files, its name = 5; the
		// NVRAM: 4), then 3 files are put back and the file the commit made goes with its marker (5)
		expect(cuts).toBe(14);
	});

	test("a commit without keep (a new machine) cut off anywhere: run again, and settled, the backup's state is live and nothing is left", async () => {
		const cuts = await everyCut(stage, "commit", {}, async (nth) => {
			await write("commit").catch((error: Error) => {
				expect(error.message, `cut ${nth}`).toMatch(/Nothing is staged/);
			});
			await write("settle");
			expect(files(), `cut ${nth}`).toEqual(only(NEW));
			keptAside(OLD, `cut ${nth}`);
		});
		// the old files are kept aside before anything moves (9), then the 8 of a kept commit, their sets take the new time (4) and
		// the 4 kept files are removed
		expect(cuts).toBe(25);
	});

	test("settle, discard and stage cut off anywhere: run again they end where they would have", async () => {
		const settled = await everyCut(
			async () => {
				await stage();
				await write("commit", { keep: true, expect: before });
			},
			"settle",
			{},
			async (nth) => {
				await write("settle");
				expect(files(), `cut ${nth}`).toEqual(only(NEW));
				keptAside(OLD, `cut ${nth}`);
			},
		);
		// (the old files are kept aside first: 9, then the 4 are removed)
		expect(settled).toBe(13);
		const discarded = await everyCut(stage, "discard", {}, async (nth) => {
			await write("discard");
			expect(files(), `cut ${nth}`).toEqual(only(OLD));
			keptAside(NEW, `cut ${nth}`);
		});
		expect(discarded).toBe(12);
		const staged = await everyCut(
			async () => {},
			"stage",
			{
				nvram: b64(NEW.nvram as string),
				tpm: ["tpm2-00.permall", "tpm2-01.brandnew"].map((name) => ({
					name,
					data: b64(NEW[name] as string),
				})),
			},
			async (nth) => {
				expect(files(), `cut ${nth}: live files untouched`).toMatchObject(
					only(OLD),
				);
				await stage();
				await write("commit", { keep: true, expect: before });
				expect(files(), `cut ${nth}`).toEqual(KEPT);
			},
		);
		// each of the 3 files: the leftover removed, then made
		expect(staged).toBe(6);
	});

	test("a file set aside by a cut commit that has a live file again (a machine started in between) is not replaced", async () => {
		seed();
		await stage();
		// the commit was cut right after the NVRAM was set aside; libvirt then made a fresh NVRAM for a start
		const helper = dying(3);
		await helper.run("commit", { keep: true, expect: before }).catch(() => {});
		expect(files()[at("nvram")]).toBeUndefined();
		writeFileSync(join(root, "nvram", NV), "FRESH-NVRAM-OF-A-START");
		await expect(
			write("commit", { keep: true, expect: before }),
		).rejects.toThrow(/has changed since/);
		expect(files()[at("nvram")]).toBe("FRESH-NVRAM-OF-A-START");
		// the undo also leaves what the guest wrote: the revert refuses on it
		await expect(write("revert", BACK)).rejects.toThrow(/has changed since/);
		expect(files()[at("nvram")]).toBe("FRESH-NVRAM-OF-A-START");
	});

	test("a boot after a kept commit that only made a new TPM file: the revert refuses, the old state stays kept", async () => {
		seed();
		await stage();
		await write("commit", { keep: true, expect: before });
		// the files the commit wrote are unchanged, but swtpm made one more
		writeFileSync(join(tpmDir(), "tpm2-02.made-by-a-boot"), "GUEST");
		await expect(write("revert", BACK)).rejects.toThrow(/has changed since/);
		expect(files()).toEqual({
			...KEPT,
			"tpm/tpm2-02.made-by-a-boot": "GUEST",
		});
		// a file the boot changed that had no kept copy (nothing staged for the NVRAM) is the guest's as well
		seed();
		await write("stage", {
			tpm: [{ name: "tpm2-00.permall", data: b64("TPM-NEW") }],
		});
		await write("commit", { keep: true });
		writeFileSync(join(root, "nvram", NV), "NVRAM-WRITTEN-BY-A-BOOT");
		const kept = fingerprint({ ...OLD, "tpm2-00.permall": "TPM-NEW" });
		delete kept["tpm/tpm2-00.volatilestate"];
		await expect(
			write("revert", { expect: kept, was: before }),
		).rejects.toThrow(/has changed since/);
		expect(files()[at("nvram")]).toBe("NVRAM-WRITTEN-BY-A-BOOT");
	});

	test("the TPM of a machine whose name ends like another's does not count as running (m-E)", async () => {
		seed();
		await stage();
		writeFileSync(join(root, "run", "swtpm", `7-x-${NAME}-swtpm.pid`), "1");
		writeFileSync(join(root, "run", "swtpm", `8-${NAME}-x-swtpm.sock`), "");
		await write("commit", { keep: true, expect: before });
		expect(files()).toEqual(KEPT);
		writeFileSync(join(root, "run", "swtpm", `9-${NAME}-swtpm.sock`), "");
		await expect(write("revert")).rejects.toThrow(/TPM is running/);
	});
});

describe("confinement of the folders (I-1)", () => {
	const write = (step: string, extra: object = {}) =>
		call("vm.firmware.write", { name: NAME, uuid: UUID, step, ...extra });

	test("a TPM file with a second hard link is skipped on read and refused by commit", async () => {
		seedTpm();
		writeFileSync(join(root, "outside"), "OUTSIDE");
		linkSync(join(root, "outside"), join(tpmDir(), "linked"));
		const read = (await call("vm.firmware.read", {
			name: NAME,
			uuid: UUID,
		})) as { tpm: { name: string }[]; skipped: string[] };
		expect(read.tpm.map((f) => f.name)).toEqual(["tpm2-00.permall"]);
		expect(read.skipped).toContain("linked");
		await write("stage", {
			tpm: [{ name: "tpm2-00.permall", data: b64("NEW") }],
		});
		await expect(write("commit")).rejects.toThrow(/more than one link/);
		expect(readFileSync(join(root, "outside"), "utf8")).toBe("OUTSIDE");
		expect(readFileSync(join(tpmDir(), "linked"), "utf8")).toBe("OUTSIDE");
	});

	test("a file name that ends like a staging file is refused", async () => {
		await expect(
			write("stage", {
				tpm: [{ name: "evil.neo-prev", data: b64("X") }],
			}),
		).rejects.toThrow(/staging file/);
		await expect(
			write("stage", { tpm: [{ name: "evil.neo-new", data: b64("X") }] }),
		).rejects.toThrow(/staging file/);
	});

	test("a machine that runs under another name is found by its uuid", async () => {
		writeFileSync(
			join(root, "run", "renamed.xml"),
			`<domain><name>renamed</name><uuid>${UUID}</uuid></domain>`,
		);
		await expect(write("stage", { nvram: b64("N") })).rejects.toThrow(
			/running/,
		);
	});

	test("a machine folder that is a symlink is refused", async () => {
		mkdirSync(join(root, "elsewhere", "tpm2"), { recursive: true });
		symlinkSync(join(root, "elsewhere"), join(root, "swtpm", UUID));
		await expect(
			write("stage", { tpm: [{ name: "a", data: b64("1") }] }),
		).rejects.toThrow(NeoError);
		expect(readdirSync(join(root, "elsewhere", "tpm2"))).toEqual([]);
	});

	test("a swtpm root that other users can write to is refused", async () => {
		chmodSync(join(root, "swtpm"), 0o777);
		await expect(
			write("stage", { tpm: [{ name: "a", data: b64("1") }] }),
		).rejects.toThrow(/not where it is expected/);
	});

	test.runIf(process.platform === "linux")(
		"a folder swapped for a symlink between opening and renaming changes nothing outside (real /proc)",
		async () => {
			const scratch = join(root, "race");
			mkdirSync(scratch);
			expect(await runSwapRace(scratch)).toEqual([]);
		},
	);
});

// Second box, settle fix round 2: what a step removes or replaces is set aside in neod's folder, one test per row of the table of
// places, and the folder itself: a link in the way, a full disk, the same second twice, a wrong owner, what is kept and how long.
describe("a step sets aside what it removes or replaces", () => {
	// for the callers that have no job log (an update put back, a restore neod settles later): the helper's journal says it
	test("the helper's log says where, by machine and folder only", async () => {
		const lines: string[] = [];
		const module = handlers(deps({ log: (l) => lines.push(l) }));
		const write = (step: "stage" | "discard") =>
			runOp(module as never, "vm.firmware.write", {
				name: NAME,
				uuid: UUID,
				step,
				...(step === "stage" ? { nvram: b64("staged-secret") } : {}),
			});
		await write("stage");
		await write("discard");
		expect(lines).toEqual([
			`neo-helper: older UEFI or TPM files of machine ${UUID} were not deleted, they are kept in ${join(root, "kept", UUID)}`,
		]);
	});

	const NV = `${NAME}_VARS.qcow2`;
	const write = (step: string, extra: object = {}, ops = handlers()) =>
		runOp(ops as never, "vm.firmware.write", {
			name: NAME,
			uuid: UUID,
			step,
			...extra,
		}).then((r) => r.result as { ok: true; kept?: string });
	const machine = () => join(root, "kept", UUID);
	const day = 24 * 3_600_000;
	/** `<kind>`, newest first, each with its files and their content. */
	const sets = (kind: "tpm" | "nvram") =>
		(existsSync(machine()) ? readdirSync(machine()) : [])
			.filter((e) => e.includes(`-${kind}`))
			.sort()
			.reverse()
			.map((set) =>
				Object.fromEntries(
					readdirSync(join(machine(), set)).map((f) => [
						f,
						readFileSync(join(machine(), set, f), "utf8"),
					]),
				),
			);
	const live = (nvram = "NV", tpm = "TPM") => {
		writeFileSync(join(root, "nvram", NV), nvram);
		mkdirSync(tpmDir(), { recursive: true });
		writeFileSync(join(tpmDir(), "tpm2-00.permall"), tpm);
	};
	const staged = (nvram: string, tpm: string, ops = handlers()) =>
		write(
			"stage",
			{
				nvram: b64(nvram),
				tpm: [{ name: "tpm2-00.permall", data: b64(tpm) }],
			},
			ops,
		);
	const liveNow = () => [
		readFileSync(join(root, "nvram", NV), "utf8"),
		readFileSync(join(tpmDir(), "tpm2-00.permall"), "utf8"),
	];
	const both = (nvram: string, tpm: string) => [
		[{ [NV]: nvram }],
		[{ "tpm2-00.permall": tpm }],
	];
	const all = () => [sets("nvram"), sets("tpm")];

	test("stage keeps what an earlier stage left, and answers where", async () => {
		live();
		await staged("NV-1", "TPM-1");
		expect(existsSync(machine())).toBe(false);
		const answer = await staged("NV-2", "TPM-2");
		expect(answer.kept).toBe(machine());
		expect(all()).toEqual(both("NV-1", "TPM-1"));
	});

	test("discard keeps the staged files", async () => {
		live();
		await staged("NV-1", "TPM-1");
		expect((await write("discard")).kept).toBe(machine());
		expect(all()).toEqual(both("NV-1", "TPM-1"));
		expect(liveNow()).toEqual(["NV", "TPM"]);
	});

	test("settle keeps the files a commit had set beside", async () => {
		live();
		await staged("NV-1", "TPM-1");
		await write("commit", { keep: true });
		expect(existsSync(machine())).toBe(false);
		expect((await write("settle")).kept).toBe(machine());
		expect(all()).toEqual(both("NV", "TPM"));
	});

	test("a commit without keep keeps what it replaces", async () => {
		live();
		await staged("NV-1", "TPM-1");
		expect((await write("commit")).kept).toBe(machine());
		expect(all()).toEqual(both("NV", "TPM"));
		expect(liveNow()).toEqual(["NV-1", "TPM-1"]);
	});

	test("revert keeps what it replaces", async () => {
		live();
		await staged("NV-1", "TPM-1");
		await write("commit", { keep: true });
		expect((await write("revert")).kept).toBe(machine());
		expect(all()).toEqual(both("NV-1", "TPM-1"));
		expect(liveNow()).toEqual(["NV", "TPM"]);
	});

	test("revert keeps a file the commit had made new, and the staged files it removes", async () => {
		await staged("NV-1", "TPM-1");
		await write("commit", { keep: true });
		await write("revert");
		expect(existsSync(join(root, "nvram", NV))).toBe(false);
		expect(all()).toEqual(both("NV-1", "TPM-1"));
		// and of a stage that was never committed
		await staged("NV-2", "TPM-2");
		await write("revert");
		expect(sets("tpm")).toContainEqual({ "tpm2-00.permall": "TPM-2" });
		expect(sets("nvram")).toContainEqual({ [NV]: "NV-2" });
	});

	test("keep copies the live, the staged and the set-beside files and removes nothing", async () => {
		live();
		await staged("NV-1", "TPM-1");
		await write("commit", { keep: true });
		await write("settle");
		rmSync(join(root, "kept", UUID), { recursive: true });
		live("NV-LIVE", "TPM-LIVE");
		await staged("NV-STAGED", "TPM-STAGED");
		writeFileSync(join(tpmDir(), "tpm2-00.permall.neo-prev"), "TPM-BEFORE");
		writeFileSync(join(root, "nvram", `${NV}.neo-prev-${UUID}`), "NV-BEFORE");
		expect((await write("keep")).kept).toBe(machine());
		for (const [kind, want] of [
			["tpm", ["TPM-LIVE", "TPM-STAGED", "TPM-BEFORE"]],
			["nvram", ["NV-LIVE", "NV-STAGED", "NV-BEFORE"]],
		] as const)
			expect(
				sets(kind)
					.flatMap((s) => Object.values(s))
					.sort(),
			).toEqual([...want].sort());
		expect(liveNow()).toEqual(["NV-LIVE", "TPM-LIVE"]);
		expect(readdirSync(tpmDir()).sort()).toEqual([
			"tpm2-00.permall",
			"tpm2-00.permall.neo-new",
			"tpm2-00.permall.neo-prev",
		]);
	});

	// libvirt removes the whole folder of the machine: what `keep` cannot copy must not be deleted behind it
	test.each([
		[
			"the state of a TPM 1.2 beside it",
			"tpm1.2",
			() => {
				mkdirSync(join(root, "swtpm", UUID, "tpm1.2"));
				writeFileSync(
					join(root, "swtpm", UUID, "tpm1.2", "tpm-00.permall"),
					"OLD-KEYS",
				);
			},
		],
		[
			"the state of a TPM 1.2 alone",
			"tpm1.2",
			() => {
				rmSync(tpmDir(), { recursive: true });
				mkdirSync(join(root, "swtpm", UUID, "tpm1.2"));
				writeFileSync(
					join(root, "swtpm", UUID, "tpm1.2", "tpm-00.permall"),
					"OLD-KEYS",
				);
			},
		],
		[
			"a file of a name neod does not take",
			"my keys (copy)",
			() => writeFileSync(join(tpmDir(), "my keys (copy)"), "KEYS"),
		],
		[
			"a folder in the folder",
			"backup",
			() => {
				mkdirSync(join(tpmDir(), "backup"));
				writeFileSync(join(tpmDir(), "backup", "tpm2-00.permall"), "KEYS");
			},
		],
	])(
		"keep refuses while the TPM folder holds %s, and names it",
		async (_what, entry, make) => {
			live();
			make();
			await expect(write("keep")).rejects.toThrow(
				`holds something neod keeps no copy of (${entry}), so nothing was changed`,
			);
		},
	);

	test("keep does not mind swtpm's empty lock file, a link or an empty folder", async () => {
		live();
		writeFileSync(join(tpmDir(), ".lock"), "");
		symlinkSync("/nowhere", join(tpmDir(), ".link"));
		mkdirSync(join(root, "swtpm", UUID, "tpm1.2"));
		expect((await write("keep")).kept).toBe(machine());
		expect(all()).toEqual(both("NV", "TPM"));
	});

	test("an older kept set that cannot be read stands in nobody's way: the files are kept once more", async () => {
		live();
		await write("keep");
		// a kept file that is now larger than the helper reads (a damaged file system): reading it fails, also for root
		writeFileSync(
			join(machine(), "20261223T140000Z-tpm", "tpm2-00.permall"),
			Buffer.alloc(1024 * 1024 + 1),
		);
		clock += day;
		await write("keep");
		expect(
			readFileSync(
				join(machine(), "20261224T140000Z-tpm", "tpm2-00.permall"),
				"utf8",
			),
		).toBe("TPM");
	});

	test.each([
		["ENOSPC", /Free room on the system disk of that box, then try again$/],
		["EROFS", /can only be read, or neod's helper may not write there/],
		["EIO", /reports errors: look at its health/],
		["EPERM", /The journal of neo-helper on that box may say more$/],
	])(
		"a copy that fails with %s says what to do about that",
		async (errno, said) => {
			live();
			const failing = handlers(
				deps({
					hook: (point) => {
						if (point === "file")
							throw Object.assign(new Error("it failed"), { code: errno });
					},
				}),
			);
			const error = await write("keep", {}, failing).catch((e: Error) => e);
			expect((error as Error).message).toMatch(said);
			expect((error as Error).message).toContain(`(${errno})`);
			if (errno !== "ENOSPC")
				expect((error as Error).message).not.toContain("Free room");
		},
	);

	test("a file that is too large to be kept: the message says what to do", async () => {
		live("NV", "x".repeat(1024 * 1024 + 1));
		await expect(write("keep")).rejects.toThrow(
			/larger than neod keeps aside \(1 MiB\), so nothing was changed\..*move it away by hand/,
		);
	});

	test("keep of a machine with no files says nothing and makes no folder", async () => {
		expect(await write("keep")).toEqual({ ok: true });
		expect(existsSync(machine())).toBe(false);
	});

	test("the folders and the files are for root alone", async () => {
		live();
		await write("keep");
		expect(statSync(machine()).mode & 0o777).toBe(0o700);
		for (const set of readdirSync(machine())) {
			expect(statSync(join(machine(), set)).mode & 0o777).toBe(0o700);
			for (const f of readdirSync(join(machine(), set)))
				expect(statSync(join(machine(), set, f)).mode & 0o777).toBe(0o600);
		}
		expect(readdirSync(machine()).sort()).toEqual([
			"20261223T140000Z-nvram",
			"20261223T140000Z-tpm",
		]);
	});

	test("the same second twice: the second set gets its own name, the first stays", async () => {
		live("NV", "ONE");
		await write("keep");
		live("NV", "TWO");
		await write("keep");
		live("NV", "THREE");
		await write("keep");
		expect(
			readdirSync(machine())
				.filter((e) => e.includes("tpm"))
				.sort(),
		).toEqual([
			"20261223T140000Z-tpm",
			"20261223T140000Z-tpm-2",
			"20261223T140000Z-tpm-3",
		]);
		expect(
			["", "-2", "-3"].map((n) =>
				readFileSync(
					join(machine(), `20261223T140000Z-tpm${n}`, "tpm2-00.permall"),
					"utf8",
				),
			),
		).toEqual(["ONE", "TWO", "THREE"]);
	});

	test("the same bytes again are one set, with the new time", async () => {
		live();
		await write("keep");
		clock += day;
		await write("keep");
		expect(readdirSync(machine()).sort()).toEqual([
			"20261224T140000Z-nvram",
			"20261224T140000Z-tpm",
		]);
	});

	test("the newest five of a kind stay; an older one goes only once it is 90 days old", async () => {
		for (let i = 1; i <= 8; i++) {
			live("NV", `T${i}`);
			await write("keep");
			clock += day;
		}
		// nothing is 90 days old yet
		expect(sets("tpm")).toHaveLength(8);
		// T1 to T3 are beyond the newest five once the ninth is there; T1 and T2 are more than 90 days old then
		clock = Date.UTC(2026, 11, 23, 14) + 92 * day;
		live("NV", "T9");
		await write("keep");
		expect(sets("tpm").map((s) => s["tpm2-00.permall"])).toEqual([
			"T9",
			"T8",
			"T7",
			"T6",
			"T5",
			"T4",
			"T3",
		]);
		// five however old they are
		clock += 1000 * day;
		live("NV", "T10");
		await write("keep");
		expect(sets("tpm").map((s) => s["tpm2-00.permall"])).toEqual([
			"T10",
			"T9",
			"T8",
			"T7",
			"T6",
		]);
		expect(sets("nvram")).toEqual([{ [NV]: "NV" }]);
	});

	/** A helper whose disk is full from its nth change on. */
	const fullAt = (nth: number) => {
		let seen = 0;
		return handlers(
			deps({
				hook: (point) => {
					if (point !== "file") return;
					seen += 1;
					if (seen === nth)
						throw Object.assign(new Error("no space left"), {
							code: "ENOSPC",
						});
				},
			}),
		);
	};

	test.each(["discard", "settle", "revert", "commit"])(
		"a full disk: %s stops before anything is removed or replaced",
		async (step) => {
			// every change up to the last one of the keeping: the set folder, each file, its name
			for (let nth = 1; nth <= 4; nth++) {
				rmSync(tpmDir(), { recursive: true, force: true });
				rmSync(machine(), { recursive: true, force: true });
				live();
				await staged("NV-1", "TPM-1");
				if (step === "settle" || step === "revert")
					await write("commit", { keep: true });
				const before = readdirSync(tpmDir()).sort();
				const was = liveNow();
				await expect(write(step, {}, fullAt(nth))).rejects.toThrow(
					/could not keep the older UEFI and TPM files aside \(ENOSPC\), so nothing was changed/,
				);
				expect(readdirSync(tpmDir()).sort(), `${step} ${nth}`).toEqual(before);
				expect(liveNow()).toEqual(was);
				// nothing half written is left behind
				expect(
					existsSync(machine())
						? readdirSync(machine()).filter((e) => e.startsWith("."))
						: [],
				).toEqual([]);
				await write("settle").catch(() => {});
				await write("discard");
			}
		},
	);

	test("neod's folder is not there: refused, nothing removed", async () => {
		live();
		await staged("NV-1", "TPM-1");
		rmSync(join(root, "kept"), { recursive: true });
		await expect(write("discard")).rejects.toThrow(/is not there/);
		expect(readdirSync(tpmDir())).toContain("tpm2-00.permall.neo-new");
	});

	test.each([
		[
			"neod's folder is a link",
			() => {
				rmSync(join(root, "kept"), { recursive: true });
				mkdirSync(join(root, "decoy"), { mode: 0o700 });
				symlinkSync(join(root, "decoy"), join(root, "kept"));
			},
		],
		[
			"the machine's folder is a link",
			() => {
				mkdirSync(join(root, "decoy"), { mode: 0o700 });
				symlinkSync(join(root, "decoy"), machine());
			},
		],
		[
			"neod's folder is open to others",
			() => chmodSync(join(root, "kept"), 0o755),
		],
		[
			"the machine's folder is open to others",
			() => {
				mkdirSync(machine());
				chmodSync(machine(), 0o750);
			},
		],
	])(
		"%s: refused, nothing written through it and nothing removed",
		async (_what, make) => {
			live();
			await staged("NV-1", "TPM-1");
			make();
			await expect(write("discard")).rejects.toThrow(/not as it should be/);
			expect(readdirSync(tpmDir())).toContain("tpm2-00.permall.neo-new");
			if (existsSync(join(root, "decoy")))
				expect(readdirSync(join(root, "decoy"))).toEqual([]);
		},
	);

	test("a folder of another owner is refused", async () => {
		live();
		await staged("NV-1", "TPM-1");
		// the swtpm root passes its own check, so only neod's folder is judged by another owner here
		const real = process.getuid?.() ?? 0;
		let asked = 0;
		const judged = deps();
		Object.defineProperty(judged, "rootUid", {
			get: () => {
				asked += 1;
				return asked === 1 ? real : real + 1;
			},
		});
		const other = handlers(judged);
		await expect(write("discard", {}, other)).rejects.toThrow(
			/not as it should be/,
		);
		expect(readdirSync(tpmDir())).toContain("tpm2-00.permall.neo-new");
	});

	test("a link where a set goes is not written over or through: the set gets the next name", async () => {
		live();
		mkdirSync(machine(), { mode: 0o700 });
		writeFileSync(join(root, "victim"), "secret");
		symlinkSync(join(root, "victim"), join(machine(), "20261223T140000Z-tpm"));
		symlinkSync(join(root, "victim"), join(machine(), ".partial-nvram"));
		await write("keep");
		expect(readFileSync(join(root, "victim"), "utf8")).toBe("secret");
		expect(
			readFileSync(
				join(machine(), "20261223T140000Z-tpm-2", "tpm2-00.permall"),
				"utf8",
			),
		).toBe("TPM");
		expect(sets("nvram")).toEqual([{ [NV]: "NV" }]);
	});

	test("a live file that is a link is not followed into neod's folder", async () => {
		writeFileSync(join(root, "victim"), "secret");
		symlinkSync(join(root, "victim"), join(root, "nvram", NV));
		await write("keep");
		expect(asideContents()).toEqual([]);
	});
});
