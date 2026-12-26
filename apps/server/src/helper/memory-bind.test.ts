import {
	chmodSync,
	existsSync,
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
import {
	HELPER_OPS,
	MEMORY_NAS_PATH,
	MEMORY_NAS_UNIT,
	type NfsMountSpec,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { RunChild } from "./limits.js";
import {
	createMemoryBindModule,
	MEMORY_BIND_UNIT_NAMES,
	type MemoryBindDeps,
	renderMemoryBindUnit,
} from "./memory-bind.js";
import { renderAutomountUnit, renderMountUnit } from "./mounts.js";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";
import { UNIT_MARKER } from "./units.js";

// The bind of `<share>/<box>/memory` for the stored conversations: built like the one of Notes (notes-bind.test.ts covers the
// shared rules in depth: the mount point, the read-back, the rate limit). Here: its own unit, target and two-level folder.

const NAS: NfsMountSpec = {
	name: "nas",
	server: "192.168.1.20",
	export: "/volume1/neo",
	version: "3",
	readOnly: false,
};

let root: string;
let unitDir: string;
let mountRoot: string;
let mountPoint: string;
let victim: string;
let calls: string[];
let table: string[];
let bindShows: string | null;
let clock: number;
let chowned: number[];

const line = (path: string, source: string) =>
	`36 25 0:40 / ${path} rw,relatime shared:99 - nfs ${source} rw,vers=3`;

const unitFile = () => join(unitDir, MEMORY_NAS_UNIT);
/** The box folder the written unit binds from. */
const boundBox = () =>
	/^What=\/mnt\/neo\/nas\/([a-z0-9-]+)\/memory$/m.exec(
		readFileSync(unitFile(), "utf8"),
	)?.[1] ?? "";

const run: RunChild = async (call) => {
	const args = call.args.filter((a) => !a.startsWith("--no-")).join(" ");
	calls.push(args);
	if (args === `start -- ${MEMORY_NAS_UNIT}`)
		table.push(
			line(
				mountPoint,
				bindShows ?? `${NAS.server}:${NAS.export}/${boundBox()}/memory`,
			),
		);
	if (args === `stop -- ${MEMORY_NAS_UNIT}`)
		table = table.filter((l) => !l.includes(` ${mountPoint} `));
	return { code: 0, stdout: "" };
};

const module = (extra: Partial<MemoryBindDeps> = {}) =>
	createMemoryBindModule({
		unitDir,
		mountRoot,
		run,
		passwd: join(root, "passwd"),
		group: join(root, "group"),
		mountPoint,
		ownerUid: process.getuid?.() ?? 0,
		mountinfo: async () => table.join("\n"),
		log: () => {},
		statMount: async () => {
			const st = statSync(join(mountRoot, "nas", boundBox(), "memory"), {
				bigint: true,
			});
			return { dev: st.dev, ino: st.ino };
		},
		now: () => clock,
		chown: async (folder) => void chowned.push((await folder.stat()).ino),
		...extra,
	}).ops;

const start = (box = "box1", ops = module()) =>
	ops["memory.bind.start"]({ share: "nas", box });

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "neo-helper-memorybind-")));
	unitDir = join(root, "units");
	mountRoot = join(root, "mnt");
	mountPoint = join(root, "memorynas");
	victim = join(root, "victim");
	for (const dir of [unitDir, mountRoot, join(mountRoot, "nas")])
		mkdirSync(dir);
	for (const dir of [mountPoint, victim]) {
		mkdirSync(dir);
		chmodSync(dir, 0o755);
	}
	writeFileSync(join(root, "passwd"), "neo:x:990:\n");
	writeFileSync(join(root, "group"), "neo:x:991:\n");
	writeFileSync(join(unitDir, "mnt-neo-nas.mount"), renderMountUnit(NAS));
	writeFileSync(
		join(unitDir, "mnt-neo-nas.automount"),
		renderAutomountUnit(NAS),
	);
	table = [line(join(mountRoot, "nas"), `${NAS.server}:${NAS.export}`)];
	calls = [];
	chowned = [];
	bindShows = null;
	clock = 1_000_000;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the memory bind unit", () => {
	test("is one fixed target with the box's memory folder as the source, never enabled", () => {
		const unit = renderMemoryBindUnit("nas", "box1");
		expect(unit.startsWith(UNIT_MARKER)).toBe(true);
		expect(unit).toContain("What=/mnt/neo/nas/box1/memory\n");
		expect(unit).toContain(`Where=${MEMORY_NAS_PATH}\n`);
		expect(unit).toContain("Options=bind,nosuid,nodev,noexec\n");
		expect(unit).toContain("BindsTo=mnt-neo-nas.mount\n");
		expect(unit).not.toContain("[Install]");
		expect(MEMORY_NAS_PATH).toBe("/var/lib/neomemorynas");
		expect(MEMORY_NAS_UNIT).toBe("var-lib-neomemorynas.mount");
		expect(MEMORY_BIND_UNIT_NAMES.every((p) => p.test(MEMORY_NAS_UNIT))).toBe(
			true,
		);
		expect(
			MEMORY_BIND_UNIT_NAMES.some((p) => p.test("var-lib-neonotesnas.mount")),
		).toBe(false);
	});

	test("the arguments are a share name and a box folder name: no path gets through", () => {
		const args = HELPER_OPS["memory.bind.start"].args;
		expect(args.safeParse({ share: "nas", box: "box1" }).success).toBe(true);
		for (const bad of [
			{ share: "nas", box: ".." },
			{ share: "nas", box: "a/b" },
			{ share: "nas", box: "" },
			{ share: "../x", box: "box1" },
			{ share: "nas", box: "box1", folder: "/etc" },
			{ share: "nas" },
		])
			expect(args.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
	});
});

describe("memory.bind.start", () => {
	test("makes <box>/memory in the share, closed to others, and mounts it", async () => {
		await start();
		const box = join(mountRoot, "nas", "box1");
		expect(statSync(join(box, "memory")).mode & 0o777).toBe(0o700);
		// the box folder holds other things too: readable, and given to neo like the rest neo makes there
		expect(statSync(box).mode & 0o777).toBe(0o755);
		expect(chowned).toEqual([
			statSync(box).ino,
			statSync(join(box, "memory")).ino,
		]);
		expect(readFileSync(unitFile(), "utf8")).toBe(
			renderMemoryBindUnit("nas", "box1"),
		);
		expect(calls).toContain(`start -- ${MEMORY_NAS_UNIT}`);
	});

	test("an existing box folder is left as it is", async () => {
		mkdirSync(join(mountRoot, "nas", "box1"));
		chmodSync(join(mountRoot, "nas", "box1"), 0o711);
		await start();
		expect(statSync(join(mountRoot, "nas", "box1")).mode & 0o777).toBe(0o711);
		expect(chowned).toEqual([
			statSync(join(mountRoot, "nas", "box1", "memory")).ino,
		]);
	});

	test.each(["box1", "box1/memory"])(
		"a link where %s should be is refused and what it points to is left alone",
		async (at) => {
			if (at.includes("/")) mkdirSync(join(mountRoot, "nas", "box1"));
			symlinkSync(victim, join(mountRoot, "nas", at));
			await expect(start()).rejects.toMatchObject({ code: "CONFLICT" });
			expect(readdirSync(victim)).toEqual([]);
			expect(statSync(victim).mode & 0o777).toBe(0o755);
			expect(chowned).toEqual([]);
			expect(existsSync(unitFile())).toBe(false);
		},
	);

	test("a bind that comes out as another folder is taken down again", async () => {
		bindShows = `${NAS.server}:${NAS.export}/box1`;
		await expect(start()).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(existsSync(unitFile())).toBe(false);
		expect(table.some((l) => l.includes(` ${mountPoint} `))).toBe(false);
	});

	test("the same again changes nothing; another box folder replaces the bind", async () => {
		const ops = module();
		await start("box1", ops);
		calls = [];
		await start("box1", ops);
		expect(calls).toEqual([]);
		clock += 60_000;
		await start("box2", ops);
		expect(calls.indexOf(`stop -- ${MEMORY_NAS_UNIT}`)).toBeLessThan(
			calls.indexOf(`start -- ${MEMORY_NAS_UNIT}`),
		);
		expect(boundBox()).toBe("box2");
	});

	test("a share that is not set up is refused", async () => {
		await expect(
			module()["memory.bind.start"]({ share: "other", box: "box1" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("memory.bind.stop", () => {
	test("unmounts and removes the unit; without one it does nothing", async () => {
		const ops = module();
		await ops["memory.bind.stop"]({});
		expect(calls).toEqual([]);
		await start("box1", ops);
		clock += 60_000;
		await ops["memory.bind.stop"]({});
		expect(existsSync(unitFile())).toBe(false);
	});
});

test("the helper's own operations refuse anything but a share and a box folder name", async () => {
	const ops = createOps({
		...defaultOpsDeps(() => "test"),
		mounts: { unitDir, mountRoot, run },
	});
	for (const args of [
		{ share: "nas", box: ".." },
		{ share: "nas", box: "box1", path: "/etc" },
	])
		await expect(runOp(ops, "memory.bind.start", args)).rejects.toMatchObject({
			code: "INVALID",
		});
	expect(calls).toEqual([]);
});
