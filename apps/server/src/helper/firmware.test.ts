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
let chowns: { path: string; uid: number; gid: number }[];

const deps = (over: Partial<FirmwareDeps> = {}): FirmwareDeps => ({
	nvramDir: join(root, "nvram"),
	swtpmDir: join(root, "swtpm"),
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

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "neo-fw-")));
	chowns = [];
	for (const dir of ["nvram", "swtpm", "run/swtpm"])
		mkdirSync(join(root, dir), { recursive: true });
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
