import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type MountName,
	type NfsMountSpec,
	NOTES_NAS_PATH,
	NOTES_NAS_UNIT,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { RunChild } from "./limits.js";
import { renderAutomountUnit, renderMountUnit } from "./mounts.js";
import {
	createNotesBindModule,
	NOTES_BIND_UNIT_NAMES,
	type NotesBindDeps,
	renderNotesBindUnit,
} from "./notes-bind.js";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";
import { UNIT_MARKER } from "./units.js";

const NAS: NfsMountSpec = {
	name: "nas",
	server: "192.168.1.20",
	export: "/volume1/neo",
	version: "3",
	readOnly: false,
};
const OTHER: NfsMountSpec = { ...NAS, name: "other", export: "/volume1/other" };
const sourceOf = (spec: NfsMountSpec) => `${spec.server}:${spec.export}`;

let root: string;
let unitDir: string;
let mountRoot: string;
let mountPoint: string;
let victim: string;
let calls: string[][];
let failing: (args: string[]) => boolean;
/** What the helper's /proc/self/mountinfo shows; `run` changes it like systemd would. */
let table: string[];
/** The source the bind comes out with (null: use the share's); a test sets it to simulate a wrong mount. */
let bindShows: string | null;
/** The root the bind shows (the kernel prints "/" for NFS). */
let bindRoot: string;
/** The log lines of the helper. */
let logged: string[];
/** The directory identity the mount shows: null = the folder in the share that was held (the real one). */
let wrongIdentity: boolean;
let clock: number;
let chowned: Array<[number, number, number]>;

const line = (path: string, source: string, root = "/", fstype = "nfs") =>
	`36 25 0:40 ${root} ${path} rw,relatime shared:99 - ${fstype} ${source} rw,vers=3`;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "neo-helper-notesbind-")));
	unitDir = join(root, "units");
	mountRoot = join(root, "mnt");
	mountPoint = join(root, "notesnas");
	victim = join(root, "victim");
	mkdirSync(unitDir);
	mkdirSync(mountRoot);
	mkdirSync(mountPoint, { mode: 0o755 });
	chmodSync(mountPoint, 0o755);
	mkdirSync(victim, { mode: 0o755 });
	chmodSync(victim, 0o755);
	mkdirSync(join(mountRoot, "nas"));
	mkdirSync(join(mountRoot, "other"));
	writeFileSync(
		join(root, "passwd"),
		"root:x:0:0::/root:/bin/sh\nneo:x:990:\n",
	);
	writeFileSync(join(root, "group"), "neo:x:991:\n");
	calls = [];
	failing = () => false;
	chowned = [];
	bindShows = null;
	bindRoot = "/";
	logged = [];
	wrongIdentity = false;
	clock = 1_000_000;
	table = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const sources: Record<string, string> = {
	nas: sourceOf(NAS),
	other: sourceOf(OTHER),
};

/** The share the written bind unit names. */
const boundShare = (): string => {
	const unit = readFileSync(join(unitDir, NOTES_NAS_UNIT), "utf8");
	return /^BindsTo=mnt-neo-(\w+)\.mount$/m.exec(unit)?.[1] ?? "";
};

const run: RunChild = async (call) => {
	const args = call.args.filter((a) => !a.startsWith("--no-"));
	calls.push(args);
	if (failing(args)) return { code: 1, stdout: "" };
	const verb = args.join(" ");
	if (verb === `start -- ${NOTES_NAS_UNIT}`)
		table.push(
			line(
				mountPoint,
				bindShows ?? `${sources[boundShare()] ?? "?"}/neo-notes`,
				bindRoot,
			),
		);
	if (verb === `stop -- ${NOTES_NAS_UNIT}`)
		table = table.filter((l) => !l.includes(` ${mountPoint} `));
	return { code: 0, stdout: "" };
};

const deps = (extra: Partial<NotesBindDeps> = {}): NotesBindDeps => ({
	unitDir,
	mountRoot,
	run,
	passwd: join(root, "passwd"),
	group: join(root, "group"),
	mountPoint,
	ownerUid: process.getuid?.() ?? 0,
	mountinfo: async () => table.join("\n"),
	log: (l) => void logged.push(l),
	// what the kernel would say about the mount point: the folder in the share that the bind came from
	statMount: async () => {
		const st = statSync(join(mountRoot, boundShare(), "neo-notes"), {
			bigint: true,
		});
		return { dev: st.dev, ino: wrongIdentity ? st.ino + 1n : st.ino };
	},
	now: () => clock,
	chown: async (folder, uid, gid) => {
		const st = await folder.stat();
		chowned.push([st.ino, uid, gid]);
	},
	...extra,
});

const module = (extra: Partial<NotesBindDeps> = {}) =>
	createNotesBindModule(deps(extra)).ops;

/** The share's own mount units, as `mount.write` leaves them, and the NFS mount in the table. */
function writeShare(spec: NfsMountSpec, mounted = true) {
	writeFileSync(
		join(unitDir, `mnt-neo-${spec.name}.mount`),
		renderMountUnit(spec),
	);
	writeFileSync(
		join(unitDir, `mnt-neo-${spec.name}.automount`),
		renderAutomountUnit(spec),
	);
	if (mounted) table.push(line(join(mountRoot, spec.name), sourceOf(spec)));
}

const bindUnit = () => join(unitDir, NOTES_NAS_UNIT);
const nas = "nas" as MountName;
const verbs = () => calls.map((c) => c.join(" "));
const modeOf = (path: string) => lstatSync(path).mode & 0o777;

describe("the bind unit", () => {
	test("is exactly one fixed target with the share's folder as the source", () => {
		const text = renderNotesBindUnit(nas);
		expect(text.startsWith(`${UNIT_MARKER}\n`)).toBe(true);
		expect(text).toContain("\nWhat=/mnt/neo/nas/neo-notes\n");
		expect(text).toContain(`\nWhere=${NOTES_NAS_PATH}\n`);
		expect(text).toContain("\nType=none\n");
		expect(text).toContain("\nOptions=bind,nosuid,nodev,noexec\n");
		// goes away before the share does, and comes with it
		expect(text).toContain("\nBindsTo=mnt-neo-nas.mount\n");
		expect(text).toContain("\nAfter=mnt-neo-nas.mount\n");
		// started by the helper after its checks, never enabled: nothing mounts it at boot
		expect(text).not.toContain("[Install]");
		expect(text).not.toContain("WantedBy");
	});

	test("the target is outside neod's tree and the unit name is its escaped path, the only name the module may write", () => {
		expect(NOTES_NAS_PATH).toBe("/var/lib/neonotesnas");
		expect(NOTES_NAS_PATH.startsWith("/var/lib/neo/")).toBe(false);
		expect(NOTES_NAS_UNIT).toBe("var-lib-neonotesnas.mount");
		expect(NOTES_BIND_UNIT_NAMES.every((p) => p.test(NOTES_NAS_UNIT))).toBe(
			true,
		);
		expect(NOTES_BIND_UNIT_NAMES.some((p) => p.test("mnt-neo-nas.mount"))).toBe(
			false,
		);
	});
});

describe("notes.bind.start", () => {
	test("mounts the share, makes the folder, writes the unit, starts it and reads the mount back", async () => {
		writeShare(NAS);
		await module()["notes.bind.start"]({ share: nas });
		const folder = join(mountRoot, "nas", "neo-notes");
		expect(modeOf(folder)).toBe(0o700);
		// given away through the handle of that very folder
		expect(chowned).toEqual([[statSync(folder).ino, 990, 991]]);
		expect(readFileSync(bindUnit(), "utf8")).toBe(renderNotesBindUnit(nas));
		const v = verbs();
		expect(v.indexOf("start -- mnt-neo-nas.mount")).toBeGreaterThanOrEqual(0);
		expect(v.indexOf("start -- mnt-neo-nas.mount")).toBeLessThan(
			v.indexOf(`start -- ${NOTES_NAS_UNIT}`),
		);
	});

	test("a share the helper does not know is refused and nothing is written", async () => {
		await expect(
			module()["notes.bind.start"]({ share: "ghost" as MountName }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(existsSync(bindUnit())).toBe(false);
		expect(calls).toEqual([]);
	});

	test("a share that does not mount is UNAVAILABLE and no folder or unit appears", async () => {
		writeShare(NAS);
		failing = (args) => args[0] === "start";
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(existsSync(join(mountRoot, "nas", "neo-notes"))).toBe(false);
		expect(existsSync(bindUnit())).toBe(false);
	});

	test("a share that is not an NFS mount in the helper's view gets no folder (it would land on the local disk)", async () => {
		writeShare(NAS, false);
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		table.push(line(join(mountRoot, "nas"), "tmpfs", "/", "tmpfs"));
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(readdirSync(join(mountRoot, "nas"))).toEqual([]);
		expect(existsSync(bindUnit())).toBe(false);
	});

	test("a link where neo-notes should be is refused and what it points to is left alone", async () => {
		writeShare(NAS);
		symlinkSync(victim, join(mountRoot, "nas", "neo-notes"));
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(existsSync(bindUnit())).toBe(false);
		expect(modeOf(victim)).toBe(0o755);
		expect(chowned).toEqual([]);
	});

	test("a file where neo-notes should be is refused", async () => {
		writeShare(NAS);
		writeFileSync(join(mountRoot, "nas", "neo-notes"), "x");
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(existsSync(bindUnit())).toBe(false);
	});

	test("a link at the share's own folder is refused and nothing is made behind it", async () => {
		writeShare(NAS);
		rmSync(join(mountRoot, "nas"), { recursive: true });
		symlinkSync(victim, join(mountRoot, "nas"));
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readdirSync(victim)).toEqual([]);
		expect(modeOf(victim)).toBe(0o755);
		expect(existsSync(bindUnit())).toBe(false);
	});

	test("a swap of neo-notes for a link after it was opened changes nothing: mode and owner go to the opened folder", async () => {
		writeShare(NAS);
		const folder = join(mountRoot, "nas", "neo-notes");
		let opened = 0;
		let moved = 0;
		await module({
			// the mount shows the folder that was held (it was moved), not what the link leads to now
			statMount: async () => {
				const st = statSync(`${folder}.moved`, { bigint: true });
				return { dev: st.dev, ino: st.ino };
			},
			chown: async (handle, uid, gid) => {
				const st = await handle.stat();
				opened = st.ino;
				renameSync(folder, `${folder}.moved`);
				symlinkSync(victim, folder);
				moved = statSync(`${folder}.moved`).ino;
				// the handle still is the folder that was made, not the victim behind the new link
				expect((await handle.stat()).ino).toBe(opened);
				chowned.push([st.ino, uid, gid]);
			},
		})["notes.bind.start"]({ share: nas });
		expect(opened).toBe(moved);
		expect(opened).not.toBe(statSync(victim).ino);
		expect(modeOf(victim)).toBe(0o755);
		expect(modeOf(`${folder}.moved`)).toBe(0o700);
	});

	test("an existing folder is used as it is (not chmodded, not chowned)", async () => {
		writeShare(NAS);
		mkdirSync(join(mountRoot, "nas", "neo-notes"), { mode: 0o750 });
		chmodSync(join(mountRoot, "nas", "neo-notes"), 0o750);
		await module()["notes.bind.start"]({ share: nas });
		expect(existsSync(bindUnit())).toBe(true);
		expect(chowned).toEqual([]);
		expect(modeOf(join(mountRoot, "nas", "neo-notes"))).toBe(0o750);
	});

	test("a chown the NAS refuses is not an error", async () => {
		writeShare(NAS);
		await module({
			chown: async () => {
				throw new Error("EPERM");
			},
		})["notes.bind.start"]({ share: nas });
		expect(existsSync(bindUnit())).toBe(true);
	});

	test("starting again for the same share changes nothing, uses no rate slot and runs no command", async () => {
		writeShare(NAS);
		const ops = module();
		await ops["notes.bind.start"]({ share: nas });
		const first = readFileSync(bindUnit(), "utf8");
		calls.length = 0;
		for (let i = 0; i < 30; i++) await ops["notes.bind.start"]({ share: nas });
		expect(readFileSync(bindUnit(), "utf8")).toBe(first);
		expect(calls).toEqual([]);
	});

	test("another share replaces the bind: the old one is stopped before the new one starts", async () => {
		writeShare(NAS);
		writeShare(OTHER);
		const ops = module();
		await ops["notes.bind.start"]({ share: nas });
		calls.length = 0;
		clock += 10_000;
		await ops["notes.bind.start"]({ share: "other" as MountName });
		expect(readFileSync(bindUnit(), "utf8")).toBe(
			renderNotesBindUnit("other" as MountName),
		);
		const v = verbs();
		expect(v.findIndex((x) => x === `stop -- ${NOTES_NAS_UNIT}`)).toBeLessThan(
			v.findIndex((x) => x === `start -- ${NOTES_NAS_UNIT}`),
		);
	});

	test("a unit at that name that neod did not write is never overwritten", async () => {
		writeShare(NAS);
		writeFileSync(bindUnit(), "[Mount]\nWhat=/x\n");
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readFileSync(bindUnit(), "utf8")).toBe("[Mount]\nWhat=/x\n");
	});

	test("something else already mounted at the mount point is not mounted over", async () => {
		writeShare(NAS);
		table.push(line(mountPoint, "tmpfs", "/", "tmpfs"));
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(existsSync(bindUnit())).toBe(false);
		expect(verbs()).not.toContain(`start -- ${NOTES_NAS_UNIT}`);
	});

	test("a bind that comes out as something else is stopped, removed and reported", async () => {
		writeShare(NAS);
		bindShows = "10.0.0.9:/elsewhere";
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(existsSync(bindUnit())).toBe(false);
		expect(verbs()).toContain(`stop -- ${NOTES_NAS_UNIT}`);
		expect(table.some((l) => l.includes(` ${mountPoint} `))).toBe(false);
	});

	test("a bind that does not show up in the mount table is reported too", async () => {
		writeShare(NAS);
		await expect(
			module({
				mountinfo: async () => line(join(mountRoot, "nas"), sourceOf(NAS)),
			})["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(existsSync(bindUnit())).toBe(false);
	});

	test("a share that hangs gives up after the deadline and a second request does not queue behind it", async () => {
		writeShare(NAS);
		let reads = 0;
		const hangs = module({
			folderDeadlineMs: 30,
			// the second read is the folder work (stuck on the hung share), the others are normal
			mountinfo: async () => {
				reads++;
				if (reads === 2) return new Promise<string>(() => {});
				return table.join("\n");
			},
		});
		await expect(
			hangs["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		clock += 10_000;
		const before = Date.now();
		await expect(
			hangs["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(Date.now() - before).toBeLessThan(25);
		expect(existsSync(bindUnit())).toBe(false);
	});

	test.each(["../etc", "a/b", "", "my-nas", "x".repeat(40)])(
		"the share name %j is refused by the schema",
		async (share) => {
			const ops = createOps({
				...defaultOpsDeps(() => "test"),
				mounts: { unitDir, mountRoot, run },
			});
			await expect(
				runOp(ops, "notes.bind.start", { share }),
			).rejects.toMatchObject({ code: "INVALID" });
			await expect(
				runOp(ops, "notes.bind.start", { share: "nas", path: "/etc" }),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(calls).toEqual([]);
		},
	);
});

describe("the mount point is checked before anything is mounted", () => {
	const refused = async (code: string) => {
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code });
		expect(existsSync(bindUnit())).toBe(false);
		expect(verbs()).not.toContain(`start -- ${NOTES_NAS_UNIT}`);
		expect(existsSync(join(mountRoot, "nas", "neo-notes"))).toBe(false);
	};

	test("a missing mount point is UNAVAILABLE (the helper does not make it)", async () => {
		writeShare(NAS);
		rmSync(mountPoint, { recursive: true });
		await refused("UNAVAILABLE");
		expect(existsSync(mountPoint)).toBe(false);
	});

	test("a link as the mount point is refused", async () => {
		writeShare(NAS);
		rmSync(mountPoint, { recursive: true });
		symlinkSync(victim, mountPoint);
		await refused("CONFLICT");
	});

	test("a file as the mount point is refused", async () => {
		writeShare(NAS);
		rmSync(mountPoint, { recursive: true });
		writeFileSync(mountPoint, "");
		await refused("CONFLICT");
	});

	test("a mount point that belongs to somebody else is refused", async () => {
		writeShare(NAS);
		await expect(
			module({ ownerUid: (process.getuid?.() ?? 0) + 1 })["notes.bind.start"]({
				share: nas,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(existsSync(bindUnit())).toBe(false);
	});

	test.each([0o775, 0o757, 0o777])(
		"a mount point with mode %o (others can write) is refused",
		async (mode) => {
			writeShare(NAS);
			chmodSync(mountPoint, mode);
			await refused("CONFLICT");
		},
	);

	test("a parent folder that others can write to is refused (they could rename the mount point)", async () => {
		writeShare(NAS);
		chmodSync(root, 0o777);
		await refused("CONFLICT");
	});
});

describe("rate limit", () => {
	test("a second change within the gap is refused, one after it goes through", async () => {
		writeShare(NAS);
		writeShare(OTHER);
		const ops = module();
		await ops["notes.bind.start"]({ share: nas });
		clock += 1000;
		await expect(
			ops["notes.bind.start"]({ share: "other" as MountName }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(ops["notes.bind.stop"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(readFileSync(bindUnit(), "utf8")).toBe(renderNotesBindUnit(nas));
		clock += 5000;
		await ops["notes.bind.start"]({ share: "other" as MountName });
		expect(readFileSync(bindUnit(), "utf8")).toBe(
			renderNotesBindUnit("other" as MountName),
		);
	});

	test("at most maxPerMinute changes in a minute, then it opens again", async () => {
		writeShare(NAS);
		writeShare(OTHER);
		const ops = module({ minGapMs: 1000, maxPerMinute: 4 });
		const names = [nas, "other" as MountName];
		for (let i = 0; i < 4; i++) {
			await ops["notes.bind.start"]({ share: names[i % 2] as MountName });
			clock += 2000;
		}
		await expect(
			ops["notes.bind.start"]({ share: names[0] as MountName }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		clock += 60_000;
		await ops["notes.bind.start"]({ share: names[0] as MountName });
	});
});

describe("notes.bind.stop", () => {
	test("stops, disables and removes the unit; without one it does nothing and costs no slot", async () => {
		writeShare(NAS);
		const ops = module();
		await ops["notes.bind.stop"]({});
		await ops["notes.bind.stop"]({});
		expect(calls).toEqual([]);
		await ops["notes.bind.start"]({ share: nas });
		calls.length = 0;
		clock += 10_000;
		await ops["notes.bind.stop"]({});
		expect(existsSync(bindUnit())).toBe(false);
		expect(verbs()).toContain(`stop -- ${NOTES_NAS_UNIT}`);
		expect(verbs()).toContain(`disable --now --quiet -- ${NOTES_NAS_UNIT}`);
		// stopping again: idempotent
		await ops["notes.bind.stop"]({});
	});

	test("a bind that cannot be unmounted (busy) is CONFLICT and the unit stays", async () => {
		writeShare(NAS);
		const ops = module();
		await ops["notes.bind.start"]({ share: nas });
		clock += 10_000;
		failing = (args) => args[0] === "stop";
		await expect(ops["notes.bind.stop"]({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(existsSync(bindUnit())).toBe(true);
	});
});

describe("what the kernel prints, and what is checked after the mount", () => {
	test("root /neo-notes with the export as the source (what this code once assumed) is NOT the Notes folder", async () => {
		writeShare(NAS);
		bindRoot = "/neo-notes";
		bindShows = sourceOf(NAS);
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(existsSync(bindUnit())).toBe(false);
		expect(verbs()).toContain(`stop -- ${NOTES_NAS_UNIT}`);
	});

	test("a source that only starts like the folder (neo-notes-evil, neo-notes/sub) is refused", async () => {
		for (const shows of [
			`${sourceOf(NAS)}/neo-notes-evil`,
			`${sourceOf(NAS)}/neo-notes/sub`,
		]) {
			table = [];
			calls = [];
			writeShare(NAS);
			bindShows = shows;
			clock += 10_000;
			await expect(
				module()["notes.bind.start"]({ share: nas }),
			).rejects.toMatchObject({ code: "UNAVAILABLE" });
		}
	});

	test("the mount must be the very directory that was held: another inode is taken down", async () => {
		writeShare(NAS);
		wrongIdentity = true;
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(existsSync(bindUnit())).toBe(false);
		expect(table.some((l) => l.includes(` ${mountPoint} `))).toBe(false);
		expect(logged.join("\n")).toContain("is not the Notes folder");
	});

	test("a stat of the mount that hangs is not trusted: taken down within the deadline", async () => {
		writeShare(NAS);
		const before = Date.now();
		await expect(
			module({
				folderDeadlineMs: 30,
				statMount: () => new Promise(() => {}),
			})["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(Date.now() - before).toBeLessThan(2000);
		expect(existsSync(bindUnit())).toBe(false);
	});

	test("a wrong mount that cannot be taken down is CONFLICT, stays, and is in the journal", async () => {
		writeShare(NAS);
		bindShows = "10.0.0.9:/elsewhere/neo-notes";
		const ops = module();
		failing = (args) => args[0] === "stop";
		await expect(ops["notes.bind.start"]({ share: nas })).rejects.toMatchObject(
			{ code: "CONFLICT" },
		);
		expect(existsSync(bindUnit())).toBe(true);
		expect(logged.join("\n")).toMatch(/could not be stopped/);
	});

	test("a wrong mount of our unit is taken down BEFORE the share and the folder are touched", async () => {
		writeShare(NAS);
		writeFileSync(bindUnit(), renderNotesBindUnit(nas));
		table.push(line(mountPoint, "10.0.0.9:/elsewhere/neo-notes"));
		await module()["notes.bind.start"]({ share: nas });
		const v = verbs();
		expect(v.indexOf(`stop -- ${NOTES_NAS_UNIT}`)).toBeLessThan(
			v.indexOf("start -- mnt-neo-nas.mount"),
		);
		expect(v.indexOf(`stop -- ${NOTES_NAS_UNIT}`)).toBeGreaterThanOrEqual(0);
	});

	test("a wrong mount of our unit that will not go: nothing else is done, the folder in the share is not made", async () => {
		writeShare(NAS);
		writeFileSync(bindUnit(), renderNotesBindUnit(nas));
		table.push(line(mountPoint, "10.0.0.9:/elsewhere/neo-notes"));
		failing = (args) => args[0] === "stop";
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(existsSync(join(mountRoot, "nas", "neo-notes"))).toBe(false);
		expect(verbs()).not.toContain("start -- mnt-neo-nas.mount");
	});
});

describe("switching shares", () => {
	test("A to B works although the mounted folder of A is not root's: the mount point is looked at only once A's bind is down", async () => {
		writeShare(NAS);
		writeShare(OTHER);
		const ops = module();
		await ops["notes.bind.start"]({ share: nas });
		// what lstat of the mount point says while A's folder is mounted on it: an owner and a mode that are not root's
		chmodSync(mountPoint, 0o777);
		const real = run;
		const stopping: RunChild = async (call) => {
			const out = await real(call);
			if (call.args.includes("stop") && call.args.includes(NOTES_NAS_UNIT))
				chmodSync(mountPoint, 0o755); // unmounted: the bare directory shows again
			return out;
		};
		clock += 10_000;
		await module({ run: stopping })["notes.bind.start"]({
			share: "other" as MountName,
		});
		expect(readFileSync(bindUnit(), "utf8")).toBe(
			renderNotesBindUnit("other" as MountName),
		);
	});

	test("a bare mount point that is not safe is still refused", async () => {
		writeShare(NAS);
		chmodSync(mountPoint, 0o777);
		await expect(
			module()["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("a start that fails halfway, and a stop that says yes but did nothing", () => {
	test("a failed systemctl start after the mount happened is taken down and journaled", async () => {
		writeShare(NAS);
		const failingStart: RunChild = async (call) => {
			const out = await run(call);
			return call.args.includes("start") && call.args.includes(NOTES_NAS_UNIT)
				? { code: 1, stdout: "" }
				: out;
		};
		await expect(
			module({ run: failingStart })["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(table.some((l) => l.includes(` ${mountPoint} `))).toBe(false);
		expect(existsSync(bindUnit())).toBe(false);
		expect(logged.join("\n")).toContain("did not start");
	});

	test("a stop that succeeds while the mount is still there is CONFLICT and journaled", async () => {
		writeShare(NAS);
		bindShows = "10.0.0.9:/elsewhere/neo-notes";
		const stuck: RunChild = async (call) => {
			if (call.args.includes("stop") && call.args.includes(NOTES_NAS_UNIT)) {
				calls.push(call.args);
				return { code: 0, stdout: "" };
			}
			return run(call);
		};
		await expect(
			module({ run: stuck })["notes.bind.start"]({ share: nas }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(logged.join("\n")).toContain("still mounted");
	});
});
