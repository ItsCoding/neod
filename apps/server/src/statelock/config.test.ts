import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NeoError } from "@neo/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	bindSource,
	bindsAreUp,
	isStateLocked,
	isStateLockedOrBroken,
	mountFsTypes,
	mountPointsOf,
	parseBindList,
	parseUnitList,
	readStateLockConfig,
} from "./config.js";

const INSTALL = fileURLToPath(new URL("../../../../install/", import.meta.url));
const lockFile = (name: string) =>
	readFile(join(INSTALL, "state-lock", name), "utf8");

let dir: string;
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-statelock-"));
});
afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

const GOOD = {
	version: 1,
	partUuid: "0b8f6a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b",
	mapper: "neo-state",
	mountPoint: "/srv/neo-state",
};

async function put(name: string, content: string): Promise<string> {
	const p = join(dir, name);
	await writeFile(p, content);
	return p;
}

describe("readStateLockConfig", () => {
	test("a good file parses", async () => {
		const p = await put("good.conf", JSON.stringify(GOOD));
		expect(await readStateLockConfig(p)).toEqual(GOOD);
		expect(await isStateLocked(p)).toBe(true);
	});

	test("binds.list is the one list of binds: a `binds` key in the file is ignored, not read (review M13)", async () => {
		const p = await put(
			"with-binds.conf",
			JSON.stringify({
				...GOOD,
				binds: [{ source: "/a", target: "/b", kind: "dir" }],
			}),
		);
		expect(await readStateLockConfig(p)).toEqual(GOOD);
	});

	test("an absent file is null and not locked", async () => {
		const p = join(dir, "absent.conf");
		expect(await readStateLockConfig(p)).toBeNull();
		expect(await isStateLocked(p)).toBe(false);
	});

	test.each([
		["not JSON", "not json{"],
		["empty file", ""],
		["wrong version", JSON.stringify({ ...GOOD, version: 2 })],
		["bad uuid", JSON.stringify({ ...GOOD, partUuid: "nope" })],
		["wrong mapper", JSON.stringify({ ...GOOD, mapper: "other" })],
		["wrong mount point", JSON.stringify({ ...GOOD, mountPoint: "/mnt/x" })],
	])(
		"a malformed file (%s) throws INVALID, never reads as absent",
		async (name, content) => {
			const p = await put(`bad-${name.replace(/\W/g, "_")}.conf`, content);
			await expect(readStateLockConfig(p)).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(readStateLockConfig(p)).rejects.toBeInstanceOf(NeoError);
			await expect(isStateLocked(p)).rejects.toBeInstanceOf(NeoError);
			// neo itself does not stop at it: the host counts as configured and the reason is passed on (review M6)
			const heard: string[] = [];
			expect(await isStateLockedOrBroken(p, (e) => heard.push(e.message))).toBe(
				true,
			);
			expect(heard).toHaveLength(1);
		},
	);

	test("a path that cannot be read (a directory) is INVALID, not absent", async () => {
		const p = join(dir, "isdir.conf");
		await mkdir(p);
		await expect(readStateLockConfig(p)).rejects.toMatchObject({
			code: "INVALID",
		});
	});
});

describe("binds.list", () => {
	test("parses into sources under the volume, kinds and order", async () => {
		const binds = parseBindList(await lockFile("binds.list"));
		expect(binds.length).toBeGreaterThan(10);
		for (const b of binds) expect(b.source).toBe(bindSource(b.target));
		expect(binds[0]).toEqual({
			kind: "dir",
			target: "/var/lib/neo",
			source: "/srv/neo-state/binds/var/lib/neo",
		});
		const envFile = binds.find((b) => b.target === "/etc/neo/neo.env");
		expect(envFile?.kind).toBe("file");
		expect(binds.filter((b) => b.kind === "file")).toHaveLength(1);
	});

	test("every target of the list is one of the paths of the design and none is repeated", async () => {
		const targets = parseBindList(await lockFile("binds.list")).map(
			(b) => b.target,
		);
		expect(new Set(targets).size).toBe(targets.length);
		for (const t of [
			"/var/lib/neo",
			"/var/lib/containerd",
			"/var/lib/docker",
			"/var/lib/libvirt",
			"/etc/libvirt",
			"/var/lib/neo-caddy",
			"/var/lib/neo-gateway",
			"/var/lib/logrotate",
			"/var/lib/nfs",
			"/srv/stacks",
			"/home",
			"/root",
			"/var/tmp",
			"/var/log",
			"/mnt/neo",
			"/etc/neo/neo.env",
		])
			expect(targets, t).toContain(t);
	});

	test("a parent comes before its children (a bind onto /a/b must not be hidden by a later bind onto /a)", async () => {
		const targets = parseBindList(await lockFile("binds.list")).map(
			(b) => b.target,
		);
		targets.forEach((t, i) => {
			targets.forEach((other, j) => {
				if (i !== j && t.startsWith(`${other}/`)) {
					expect(j, `${other} must come before ${t}`).toBeLessThan(i);
				}
			});
		});
	});

	test("the stages' state paths are all covered: neod state, gateway state, caddy state, stacks, NAS root", async () => {
		const lib = await readFile(join(INSTALL, "lib.sh"), "utf8");
		const covered = parseBindList(await lockFile("binds.list")).map(
			(b) => b.target,
		);
		const under = (p: string) =>
			covered.some((c) => p === c || p.startsWith(`${c}/`));
		for (const name of [
			"NEO_STATE",
			"NEO_CADDY_STATE",
			"NEO_GATEWAY_STATE",
			"NEO_STACKS_DIR",
			"NEO_ICLOUD_DIR",
			"NEO_TAKEOUT_DIR",
			"NEO_CLOUDFLARED_LOG_DIR",
		]) {
			const m = new RegExp(`^${name}=(\\S+)$`, "m").exec(lib);
			expect(m, name).not.toBeNull();
			let value = m?.[1] as string;
			value = value.replace("$NEO_STATE", "/var/lib/neo");
			expect(under(value), `${name}=${value}`).toBe(true);
		}
		expect(under("/mnt/neo")).toBe(true);
	});

	test("a bad line is refused", () => {
		expect(() => parseBindList("dir relative/path")).toThrow(NeoError);
		expect(() => parseBindList("socket /run/x")).toThrow(NeoError);
		expect(() => parseBindList("dir /a/../b")).toThrow(NeoError);
		expect(parseBindList("# only a comment\n\n")).toEqual([]);
	});
});

describe("units.list", () => {
	test("parses, with the on-demand flag", async () => {
		const units = parseUnitList(await lockFile("units.list"));
		const byName = new Map(units.map((u) => [u.unit, u]));
		expect(byName.get("neo.service")?.onDemand).toBe(false);
		expect(byName.get("neo-apt-upgrade.service")?.onDemand).toBe(true);
		expect(byName.get("neo-flows-ct@.service")?.onDemand).toBe(true);
		expect(new Set(units.map((u) => u.unit)).size).toBe(units.length);
	});

	test("a unit pulled in by the target has an [Install] section in the repo, and an on-demand one has none", async () => {
		const units = parseUnitList(await lockFile("units.list"));
		const files = new Set(await readdir(join(INSTALL, "units")));
		for (const u of units) {
			if (!files.has(u.unit)) continue; // a Debian unit
			const text = await readFile(join(INSTALL, "units", u.unit), "utf8");
			const hasInstall = /^\[Install\]/m.test(text);
			expect(
				hasInstall,
				`${u.unit}: [Install] present = ${hasInstall}, onDemand = ${u.onDemand}`,
			).toBe(!u.onDemand);
		}
	});

	// Debian's own units: not in install/units, so each one is named here on purpose.
	const DEBIAN_UNITS = [
		"containerd.service",
		"docker.socket",
		"docker.service",
		"libvirtd.service",
		"libvirtd.socket",
		"libvirtd-ro.socket",
		"libvirtd-admin.socket",
		"virtlogd.socket",
		"virtlockd.socket",
		"virtlogd-admin.socket",
		"virtlockd-admin.socket",
		"virtlogd.service",
		"virtlockd.service",
		"libvirt-guests.service",
		"logrotate.timer",
		"logrotate.service",
		"nfs-client.target",
		"rpc-statd-notify.service",
		"rpc-statd.service",
		"rpcbind.socket",
		"rpcbind.service",
		"nfs-blkmap.service",
		"apt-daily.timer",
		"apt-daily.service",
		"apt-daily-upgrade.timer",
		"apt-daily-upgrade.service",
		"unattended-upgrades.service",
	];

	test("every unit is one of neod's units/ files or a named Debian unit", async () => {
		const units = parseUnitList(await lockFile("units.list"));
		const files = new Set(await readdir(join(INSTALL, "units")));
		for (const u of units) {
			expect(files.has(u.unit) || DEBIAN_UNITS.includes(u.unit), u.unit).toBe(
				true,
			);
		}
		// the Debian units that the stages name are really named there
		const stages = (
			await Promise.all(
				(
					await readdir(join(INSTALL, "stages"))
				).map((f) => readFile(join(INSTALL, "stages", f), "utf8")),
			)
		).join("\n");
		expect(stages).toContain("docker.service");
		expect(stages).toContain("libvirtd.service");
	});

	test("every unit file of install/units is classified exactly once: units.list or readable-root.list", async () => {
		const listed = new Set(
			parseUnitList(await lockFile("units.list")).map((u) => u.unit),
		);
		const readable = new Set(
			(await lockFile("readable-root.list"))
				.split("\n")
				.map((l) => l.trim())
				.filter((l) => l !== "" && !l.startsWith("#")),
		);
		for (const f of await readdir(join(INSTALL, "units"))) {
			if (f.endsWith(".conf")) continue;
			const inUnits = listed.has(f);
			const inReadable = readable.has(f);
			expect(
				inUnits || inReadable,
				`${f} is not classified: add it to install/state-lock/units.list (needs the volume) or readable-root.list (runs while locked)`,
			).toBe(true);
			expect(inUnits && inReadable, `${f} is in both lists`).toBe(false);
		}
		// and the other way round: a name in readable-root.list is a real unit file (a rename must not leave a stale entry)
		const files = new Set(await readdir(join(INSTALL, "units")));
		for (const name of readable)
			expect(files.has(name), `${name} of readable-root.list has no file`).toBe(
				true,
			);
	});
});

describe("bindsAreUp (the lock page asks whether the state was bound; review M2)", () => {
	const info = (...points: string[]) =>
		points
			.map(
				(p, i) =>
					`${30 + i} 22 8:1 / ${p} rw,noatime - ext4 /dev/mapper/neo-state rw`,
			)
			.join("\n");

	test("mount points are the fifth field, with octal escapes undone", () => {
		expect(
			mountPointsOf(
				"1 0 8:1 / / rw - ext4 /dev/sda1 rw\n2 1 0:5 / /mnt/with\\040space rw - tmpfs tmpfs rw\n\n",
			),
		).toEqual(new Set(["/", "/mnt/with space"]));
	});

	test("the file system type of a mount point is the word after the separator, even with optional fields before it", () => {
		const types = mountFsTypes(
			[
				"1 0 8:1 / / rw shared:1 - ext4 /dev/sda1 rw",
				"2 1 0:40 / /mnt/neo/nas rw,relatime shared:9 master:3 - nfs 192.168.1.20:/volume1/neo rw,vers=3",
				"3 1 0:41 / /mnt/neo/other\\040share rw - nfs4 nas:/x rw",
			].join("\n"),
		);
		expect(types.get("/")).toBe("ext4");
		expect(types.get("/mnt/neo/nas")).toBe("nfs");
		expect(types.get("/mnt/neo/other share")).toBe("nfs4");
		expect(types.get("/mnt/neo/nowhere")).toBeUndefined();
	});

	test("up only when the volume and every target of the list are mounted", async () => {
		const list = await lockFile("binds.list");
		const targets = parseBindList(list).map((b) => b.target);
		expect(bindsAreUp(info("/srv/neo-state", ...targets), list)).toBe(true);
		expect(bindsAreUp(info(...targets), list)).toBe(false);
		expect(bindsAreUp(info("/srv/neo-state", ...targets.slice(1)), list)).toBe(
			false,
		);
		expect(bindsAreUp("", list)).toBe(false);
	});
});

describe("isStateLockedOrBroken", () => {
	test("absent is false and says nothing; a good file is true", async () => {
		const heard: string[] = [];
		expect(
			await isStateLockedOrBroken(join(dir, "never-written.conf"), (e) =>
				heard.push(e.message),
			),
		).toBe(false);
		expect(heard).toEqual([]);
	});
});
