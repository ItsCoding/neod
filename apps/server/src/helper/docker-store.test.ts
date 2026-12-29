import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	linkSync,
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
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AGENT_HELPER_OPS,
	DATA_SLOTS,
	type DataSlot,
	DOCKER_STORE_UNIT,
	HELPER_OPS,
	NeoError,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	createDockerStoreModule,
	type DockerStoreDeps,
	STORE_UNITS,
	type StoreDisk,
	sandboxOf,
} from "./docker-store.js";
import {
	RSYNC_ARGS,
	runStoreChild,
	StoreChildRequest,
} from "./docker-store-child.js";
import {
	CONTAINERD_DROP_IN,
	createDockerStoreUnits,
	DOCKER_DROP_INS,
	parseStoreUnit,
	readDockerStoreSlot,
	renderDropIn,
	renderStoreUnit,
	STORE_SCRIPT,
} from "./docker-store-units.js";
import { createDriveKit, type DriveKitDeps } from "./drive-kit.js";
import type { RunChild } from "./limits.js";

// Docker's store on another disk. Nothing here runs Docker, systemd or a mount: the host is a folder with the paths of a host in it,
// the units are run by the test, and the child works on that folder with the rsync of this machine (without root: what only root
// can copy is on the list of the real-host tests).

const UID = process.getuid?.() ?? 1000;
const UUID = "0f0e0d0c-1111-2222-3333-444455556666";
const OLD_ID = "a".repeat(64);
const NEW_ID = "b".repeat(64);
const DEVICES: Record<string, string> = { disk1: "8:17", disk2: "8:33" };
const INSIDE = "/neod/docker/containerd";
const BOLT = "io.containerd.metadata.v1.bolt";
const hasRsync = spawnSync("rsync", ["--version"]).status === 0;

let root = "";
const at = (path: string) => join(root, path);
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "neo-docker-store-")));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const store = (path: string, mark: string) => {
	mkdirSync(at(`${path}/${BOLT}`), { recursive: true });
	writeFileSync(at(`${path}/${BOLT}/meta.db`), mark);
	const layer = `${path}/io.containerd.snapshotter.v1.overlayfs/snapshots/1/fs`;
	mkdirSync(at(layer), { recursive: true });
	writeFileSync(at(`${layer}/tool`), "a program");
	chmodSync(at(`${layer}/tool`), 0o4755);
	linkSync(at(`${layer}/tool`), at(`${layer}/same`));
	symlinkSync("/etc/passwd", at(`${layer}/link`));
	symlinkSync("../../../../../../../..", at(`${layer}/out`));
	writeFileSync(at(`${layer}/holes`), "");
	truncateSync(at(`${layer}/holes`), 8 * 2 ** 20);
	utimesSync(at(`${layer}/tool`), 1_700_000_000.123456, 1_700_000_000.123456);
	mkdirSync(at(`${layer}/shared`));
	chmodSync(at(`${layer}/shared`), 0o2770);
};
const markOf = (path: string): string | null =>
	existsSync(at(`${path}/${BOLT}/meta.db`))
		? readFileSync(at(`${path}/${BOLT}/meta.db`), "utf8")
		: null;

/** The host as the module sees it. */
class Host {
	units: Record<string, string> = {
		"docker.service": "active",
		"docker.socket": "active",
		"containerd.service": "active",
	};
	masked = false;
	processes = ["systemd", "dockerd", "containerd", "containerd-shim"];
	/** What is bound over Docker's path, and by which unit it stays. */
	shown: DataSlot | null = null;
	connected = new Map<string, Partial<StoreDisk>>([
		["disk1", {}],
		["disk2", {}],
	]);
	/** Units of a helper that was killed, by how their names begin. */
	left = new Set<string>();
	/** A copy that hangs on a dead disk: its unit does not end when it is told to. */
	hangs = false;
	/** With the state lock: what the mount table says of the volume and of Docker's path. */
	state: string | null = null;
	/** Containers go on running when Docker is stopped. */
	shimsStay = false;
	features = "Filesystem features:      has_journal ext_attr filetype extent";
	xfs = "naming   =version 2  bsize=4096   ascii-ci=0, ftype=1";
	rsync = "rsync  version 3.4.1  protocol version 32";
	calls: string[] = [];
	jobs: { request: StoreChildRequest; properties: string[] }[] = [];
	/** Called before each unit and each systemctl; what it throws is a cut there. */
	before: (what: string) => void = () => {};
	/** The same, and it can take its time. */
	slow: (what: string) => Promise<void> = async () => {};
	files: Record<string, string> = {};
	starts = true;

	containers(...ids: string[]) {
		rmSync(at("var/lib/docker/containers"), { recursive: true, force: true });
		for (const id of ids)
			mkdirSync(at(`var/lib/docker/containers/${id}`), { recursive: true });
	}

	private systemctl(args: string[]): string {
		const [verb = "", ...rest] = args.filter((a) => !a.startsWith("--no-"));
		this.calls.push([verb, ...rest].join(" "));
		this.before(`${verb} ${rest.join(" ")}`);
		const names = rest.filter((a) => !a.startsWith("-"));
		if (verb === "show") {
			const unit = names.at(-1) ?? "";
			return `ActiveState=${this.units[unit] ?? "inactive"}\nUnitFileState=${this.masked ? "masked-runtime" : "enabled"}\n`;
		}
		if (verb === "list-units")
			return [...this.left]
				.filter((unit) => names.includes(`${unit}-*`))
				.map((unit) => `${unit}-x.service loaded active\n`)
				.join("");
		if (verb === "stop") {
			for (const name of names) {
				if (name === DOCKER_STORE_UNIT) this.shown = null;
				else if (name.endsWith("-*")) {
					if (this.hangs) return "fail";
					this.left.delete(name.slice(0, -2));
				} else this.units[name] = "inactive";
			}
			if (names.includes("containerd.service"))
				this.processes = this.shimsStay
					? ["systemd", "containerd-shim"]
					: ["systemd"];
		}
		if (verb === "mask") this.masked = true;
		if (verb === "unmask") this.masked = false;
		if (verb === "start") {
			if (this.masked) throw new Error("masked");
			// what the script does before containerd (tests/unit-scripts/docker-store.test.ts)
			const slot = slotNow();
			if (slot !== null) {
				if (!this.connected.has(slot)) return "fail";
				this.setAside();
				this.shown = slot;
			}
			if (!this.starts) return "fail";
			for (const name of names) this.units[name] = "active";
			this.processes = ["systemd", "dockerd", "containerd"];
			this.ran.push(this.inUse());
		}
		return "";
	}
	/** Which store Docker was started on, each time. */
	ran: (string | null)[] = [];
	inUse(): string | null {
		return markOf(
			this.shown === null
				? "var/lib/containerd"
				: `srv/disks/${this.shown}${INSIDE}`,
		);
	}

	private setAside() {
		if (markOf("var/lib/containerd") === null) return;
		if (existsSync(at("var/lib/containerd.neo-old"))) return;
		renameSync(at("var/lib/containerd"), at("var/lib/containerd.neo-old"));
		mkdirSync(at("var/lib/containerd"));
	}

	private script([verb, which]: string[]): number {
		this.calls.push(`script ${verb} ${which ?? ""}`.trim());
		if (verb === "down") this.shown = null;
		if (verb === "aside") this.setAside();
		if (verb === "back") {
			if (this.shown !== null) return 1;
			const copy = at(`var/lib/containerd.neo-${which}`);
			if (existsSync(copy)) {
				rmSync(at("var/lib/containerd"), { recursive: true });
				renameSync(copy, at("var/lib/containerd"));
			}
		}
		return 0;
	}

	run: RunChild = async (call) => {
		const answer = (stdout: string, code = 0) => ({ code, stdout });
		if (call.file === "/usr/bin/systemctl") {
			const out = this.systemctl(call.args);
			return out === "fail" ? answer("", 1) : answer(out);
		}
		if (call.file === "/usr/bin/rsync") return answer(this.rsync);
		if (call.file !== "/usr/bin/systemd-run") throw new Error(call.file);
		const split = call.args.indexOf("--");
		const properties = call.args
			.slice(0, split)
			.filter((a) => a.startsWith("--property="))
			.map((a) => a.slice("--property=".length));
		const [file = "", ...args] = call.args.slice(split + 1);
		if (file === STORE_SCRIPT) {
			this.before(`script ${args.join(" ")}`);
			return answer("", this.script(args));
		}
		if (file === "/usr/sbin/dumpe2fs") return answer(this.features);
		if (file === "/usr/sbin/xfs_info") return answer(this.xfs);
		const request = StoreChildRequest.parse(JSON.parse(args[1] ?? ""));
		this.jobs.push({ request, properties });
		this.before(request.action);
		if (request.action === "look")
			this.before(`look ${request.spots[0]?.place}`);
		await this.slow(request.action);
		// what the bind shows in the place of the system disk's own folder
		const own = at("var/lib/containerd");
		const covered =
			this.shown !== null &&
			request.action === "look" &&
			request.spots[0]?.place === "system";
		if (covered) {
			renameSync(own, `${own}.below`);
			cpSync(at(`srv/disks/${this.shown}${INSIDE}`), own, { recursive: true });
		}
		const done = await runStoreChild(inRoot(request), {
			rootUid: UID,
			covered: async (path) => this.shown !== null && path === own,
			deviceAt: async (path) => {
				const slot = path.split("/").at(-1) ?? "";
				const disk = this.connected.get(slot);
				return disk
					? {
							device: DEVICES[slot] ?? "",
							readOnly: disk.readOnly ?? false,
						}
					: null;
			},
			bins: { rsync: "rsync", rm: "rm", du: "du", sync: "true" },
			rsyncArgs: RSYNC_ARGS,
			sameDevice: false,
			base: root,
			...this.child,
		}).finally(() => {
			if (!covered) return;
			rmSync(own, { recursive: true });
			renameSync(`${own}.below`, own);
		});
		return answer(JSON.stringify(done));
	};
	child: object = {};
}
/** The same request with the paths in the test's folder. */
const inRoot = (request: StoreChildRequest): StoreChildRequest =>
	JSON.parse(
		JSON.stringify(request)
			.replaceAll('"dir":"', `"dir":"${root}`)
			.replaceAll('"mount":"', `"mount":"${root}`),
	);
const slotNow = (): DataSlot | null => {
	const read = (name: string) =>
		existsSync(at(`units/${name}`))
			? readFileSync(at(`units/${name}`), "utf8")
			: "";
	return read(CONTAINERD_DROP_IN) === ""
		? null
		: parseStoreUnit(read(DOCKER_STORE_UNIT));
};

function rig() {
	const host = new Host();
	mkdirSync(at("units"));
	mkdirSync(at("srv/disks/disk1/neod"), { recursive: true });
	mkdirSync(at("srv/disks/disk2/neod"), { recursive: true });
	mkdirSync(at("var/lib/docker/buildkit"), { recursive: true });
	writeFileSync(at("var/lib/docker/buildkit/cache.db"), "index");
	store("var/lib/containerd", "first");
	host.containers(OLD_ID);
	const synced: string[] = [];
	const deps: DockerStoreDeps = {
		units: createDockerStoreUnits({
			dir: at("units"),
			run: async () => ({ code: 0, stdout: "" }),
		}),
		run: host.run,
		readText: async (path) => {
			if (path === "/proc/1/mountinfo")
				return `${host.state ?? ""}${
					host.shown === null
						? ""
						: `1 1 ${DEVICES[host.shown]} ${INSIDE} /var/lib/containerd rw - ext4 /dev/x rw\n`
				}`;
			return host.files[path.replace("/proc/1/root", "")] ?? null;
		},
		listDir: async (path) =>
			path.startsWith("/proc/1/root")
				? readdirSync(at(path.slice("/proc/1/root".length)))
				: [],
		exists: async (path) =>
			path.endsWith("neo-docker-store.sh") ||
			host.files[path.replace("/proc/1/root", "")] !== undefined,
		freeBytes: async () => 10 ** 12,
		processes: async () => host.processes,
		syncDir: async (path) => {
			synced.push(path);
		},
		hostBusy: async () => {},
		disk: async (slot) => {
			const over = host.connected.get(slot);
			return over
				? {
						unit: { uuid: UUID, volume: null },
						device: DEVICES[slot] ?? "",
						fsType: "ext4",
						readOnly: false,
						...over,
					}
				: null;
		},
		sleep: () => new Promise((resolve) => setTimeout(resolve, 1)),
		unitDir: at("units"),
		node: "/usr/bin/node",
	};
	const kit = createDriveKit({
		drives: {} as DriveKitDeps["drives"],
		run: host.run,
		bins: { systemdRun: "/usr/bin/systemd-run" } as DriveKitDeps["bins"],
	});
	const { ops } = createDockerStoreModule(kit, deps);
	const call = async (
		op:
			| "status"
			| "measure"
			| "stop"
			| "copy"
			| "switch"
			| "start"
			| "leave"
			| "discard"
			| "remove",
		place?: string,
		over: object = {},
		ctx?: object,
	) => {
		const name = `docker.store.${op}` as keyof typeof ops;
		const schema = HELPER_OPS[name];
		const args = schema.args.parse(place ? { place, ...over } : {});
		return schema.result.parse(
			await (ops[name] as (a: unknown, c?: unknown) => Promise<unknown>)(
				args,
				ctx,
			),
		) as Record<string, unknown>;
	};
	const move = async (place: string) => {
		if ((await call("status")).place === "system")
			await call("remove", "system").catch(() => {});
		await call("stop");
		await call("copy", place);
		await call("switch", place);
		await call("start");
	};
	return { host, call, move, kit, deps, synced };
}
const refused = async (p: Promise<unknown>, text: RegExp) => {
	const error = await p.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(NeoError);
	expect((error as NeoError).message).toMatch(text);
};
const DISK1 = `srv/disks/disk1${INSIDE}`;

describe("what may be asked", () => {
	test("a place and nothing else: no path, no device, no unit", () => {
		for (const op of ["measure", "copy", "switch", "remove"] as const) {
			const { args } = HELPER_OPS[`docker.store.${op}`];
			expect(args.safeParse({ place: "disk1" }).success).toBe(true);
			for (const bad of [
				{ place: "/srv/disks/disk1" },
				{ place: "disk9" },
				{ place: "../disk1" },
				{ place: "disk1", path: "/etc" },
				{},
			])
				expect(args.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
		}
		for (const op of ["status", "stop", "start", "leave", "discard"] as const)
			expect(
				HELPER_OPS[`docker.store.${op}`].args.safeParse({ place: "disk1" })
					.success,
			).toBe(false);
	});
	test("none of it is open to another box", () => {
		expect(AGENT_HELPER_OPS.filter((op) => op.startsWith("docker."))).toEqual(
			[],
		);
	});
});

describe("the units", () => {
	const unit = renderStoreUnit("disk1", `/dev/disk/by-uuid/${UUID}`);
	test("the store waits for the disk and for the unlock, and comes before containerd and Docker", () => {
		expect(unit).toMatch(
			/^After=.*srv-disks-disk1\.mount neo-state-binds\.service$/m,
		);
		expect(unit).toMatch(
			/^Before=containerd\.service docker\.service docker\.socket /m,
		);
		expect(unit).toMatch(/^Wants=srv-disks-disk1\.mount$/m);
		// docker.socket is before basic.target: default dependencies would close a circle
		expect(unit).toMatch(/^DefaultDependencies=no$/m);
		expect(unit).not.toMatch(/^\[Install\]/m);
		expect(parseStoreUnit(unit)).toBe("disk1");
	});
	test("a missing disk is no reason for the system to wait or fail: nothing but Docker needs the unit", () => {
		expect(unit).not.toMatch(/local-fs\.target.*\n.*RequiredBy/);
		expect(unit).not.toMatch(/WantedBy|RequiredBy/);
	});
	test("containerd, Docker and its socket do not start without it and stop with it", () => {
		for (const name of [CONTAINERD_DROP_IN, ...DOCKER_DROP_INS]) {
			const text = renderDropIn(name);
			expect(text).toMatch(/^BindsTo=neo-docker-store\.service$/m);
			expect(text).toMatch(/^After=neo-docker-store\.service$/m);
		}
		expect(renderDropIn(CONTAINERD_DROP_IN)).toMatch(
			/^ExecStartPre=\/usr\/local\/lib\/neo\/docker\/neo-docker-store\.sh check$/m,
		);
	});
	test("the disk is found also in a unit somebody changed", async () => {
		mkdirSync(at("u/containerd.service.d"), { recursive: true });
		expect(await readDockerStoreSlot(at("u"))).toBeNull();
		writeFileSync(at(`u/${CONTAINERD_DROP_IN}`), "x");
		writeFileSync(
			at(`u/${DOCKER_STORE_UNIT}`),
			"# mine\nExecStart=/bin/x up disk3 /dev/sdq --more\n",
		);
		expect(await readDockerStoreSlot(at("u"))).toBe("disk3");
	});
});

describe("the sandbox of the copy", () => {
	test("it can write the new folder only, and has the named capabilities", () => {
		const props = sandboxOf(
			"copy",
			"/srv/disks/disk1/neod/docker/containerd.neo-part",
		);
		expect(props).toContain("ProtectSystem=strict");
		expect(props.filter((p) => p.startsWith("ReadWritePaths="))).toEqual([
			"ReadWritePaths=/srv/disks/disk1/neod/docker/containerd.neo-part",
		]);
		expect(props).toContain(
			"CapabilityBoundingSet=CAP_DAC_READ_SEARCH CAP_DAC_OVERRIDE CAP_CHOWN CAP_FOWNER CAP_FSETID CAP_SETFCAP CAP_MKNOD CAP_SYS_ADMIN",
		);
		// device files are made, never opened
		expect(props).toEqual(
			expect.arrayContaining([
				"DevicePolicy=closed",
				"DeviceAllow=char-* m",
				"DeviceAllow=block-* m",
			]),
		);
		expect(props.join("\n")).toMatch(/SystemCallFilter=~@mount /);
	});
	test("nothing but files is open to any of them", () => {
		for (const action of ["copy", "compare", "discard", "look"] as const)
			expect(sandboxOf(action, null)).toEqual(
				expect.arrayContaining([
					"RestrictNamespaces=yes",
					"ProtectKernelTunables=yes",
					"ProtectKernelModules=yes",
					"ProtectKernelLogs=yes",
					"ProtectControlGroups=yes",
					"InaccessiblePaths=-/run/dbus -/run/systemd/private",
				]),
			);
	});
	// "none" is a word of unit files only: systemd refuses a transient unit with it, and then nothing of the store works at all
	test("no socket can be made, said in a way systemd-run takes", () => {
		for (const action of ["copy", "compare", "discard", "look"] as const) {
			const props = sandboxOf(action, null);
			expect(props.join("\n")).not.toMatch(/RestrictAddressFamilies/);
			expect(props.join("\n")).toMatch(
				/^SystemCallFilter=~.* socket socketcall$/m,
			);
		}
	});
	test("the comparison can write nothing at all", () => {
		const props = sandboxOf("compare", null);
		expect(props.join("\n")).not.toMatch(/ReadWritePaths|DeviceAllow/);
		expect(props).toContain(
			"CapabilityBoundingSet=CAP_DAC_READ_SEARCH CAP_SYS_ADMIN",
		);
	});
});

describe.skipIf(!hasRsync)("the move", () => {
	test("copies whole, compares, switches, and leaves the old store under its own name", async () => {
		const r = rig();
		await r.move("disk1");
		expect(r.host.ran).toEqual(["first"]);
		expect(slotNow()).toBe("disk1");
		expect(r.host.shown).toBe("disk1");
		expect(markOf("var/lib/containerd")).toBeNull();
		expect(markOf("var/lib/containerd.neo-old")).toBe("first");
		const layer = "io.containerd.snapshotter.v1.overlayfs/snapshots/1/fs";
		const [from, to] = [
			`var/lib/containerd.neo-old/${layer}`,
			`${DISK1}/${layer}`,
		].map(at) as [string, string];
		expect(statSync(`${to}/tool`).mode & 0o7777).toBe(0o4755);
		expect(statSync(`${to}/tool`).ino).toBe(statSync(`${to}/same`).ino);
		expect(lstatSync(`${to}/link`).isSymbolicLink()).toBe(true);
		expect(lstatSync(`${to}/out`).isSymbolicLink()).toBe(true);
		expect(statSync(`${to}/shared`).mode & 0o7777).toBe(0o2770);
		expect(statSync(`${to}/holes`).size).toBe(8 * 2 ** 20);
		expect(statSync(`${to}/holes`).blocks).toBeLessThan(100);
		expect(statSync(`${to}/tool`, { bigint: true }).mtimeNs).toBe(
			statSync(`${from}/tool`, { bigint: true }).mtimeNs,
		);
		// the index of the build cache is not in the store, and stays right for a whole copy
		expect(existsSync(at("var/lib/docker/buildkit/cache.db"))).toBe(true);
		expect(await r.call("status")).toEqual({
			place: "disk1",
			running: true,
			inPlace: true,
			held: false,
			copies: ["system"],
			rests: [],
			oldFits: true,
			problem: null,
		});
	});

	test("nobody but root can look into the copy while it is made", async () => {
		const r = rig();
		await r.call("stop");
		let mode = 0;
		r.host.before = (what) => {
			if (what === "copy")
				mode = statSync(
					at("srv/disks/disk1/neod/docker/containerd.neo-part"),
				).mode;
		};
		await r.call("copy", "disk1");
		expect(mode & 0o777).toBe(0o700);
		expect(statSync(at("srv/disks/disk1/neod/docker")).mode & 0o777).toBe(
			0o700,
		);
	});

	test("the unit is on the disk before containerd's drop-in, and each before the next", async () => {
		const r = rig();
		await r.move("disk1");
		expect(r.synced).toEqual([
			at("units"),
			at("units/containerd.service.d"),
			at("units"),
			at("units/docker.service.d"),
			at("units"),
			at("units/docker.socket.d"),
			at("units"),
		]);
	});

	test("back again, and from disk to disk", async () => {
		const r = rig();
		await r.move("disk1");
		await r.call("remove", "system");
		writeFileSync(at(`${DISK1}/${BOLT}/meta.db`), "later");
		await r.move("disk2");
		expect(slotNow()).toBe("disk2");
		expect(r.host.ran.at(-1)).toBe("later");
		await r.move("system");
		expect(r.host.ran.at(-1)).toBe("later");
		expect(readdirSync(at("units"))).toEqual([]);
		expect(readdirSync(at("var/lib")).sort()).toEqual(
			["containerd", "containerd.neo-note", "docker"].filter((n) =>
				existsSync(at(`var/lib/${n}`)),
			),
		);
		expect((await r.call("status")).copies).toEqual(["disk1", "disk2"]);
	});

	test("Docker is kept stopped until it is started, whatever else asks for it", async () => {
		const r = rig();
		await r.call("stop");
		expect(r.host.calls.join("\n")).toMatch(
			/stop docker\.socket docker\.service\nstop containerd\.service\nmask --runtime docker\.socket docker\.service containerd\.service/,
		);
		expect((await r.call("status")).held).toBe(true);
		await r.call("start");
		expect((await r.call("status")).held).toBe(false);
	});

	test("containers that run on keep it from being copied, and Docker is started again", async () => {
		const r = rig();
		r.host.shimsStay = true;
		await refused(r.call("stop"), /still run although Docker was stopped/);
		expect(r.host.units["docker.service"]).toBe("active");
		expect(r.host.masked).toBe(false);
	});

	test("nothing is copied or switched while Docker runs", async () => {
		const r = rig();
		await refused(r.call("copy", "disk1"), /is running/);
		await refused(r.call("switch", "disk1"), /is running/);
		expect(r.host.jobs.map((j) => j.request.action)).not.toContain("copy");
	});

	test("Docker that was started during the copy: the copy is not used", async () => {
		const r = rig();
		await r.call("stop");
		r.host.before = (what) => {
			if (what === "compare") r.host.processes = ["containerd"];
		};
		await refused(r.call("copy", "disk1"), /is running/);
		expect(readdirSync(at("srv/disks/disk1/neod/docker"))).toEqual([
			"containerd.neo-part",
		]);
	});

	test("a copy that differs is not used, and goes with the next tidying", async () => {
		const r = rig();
		await r.call("stop");
		r.host.before = (what) => {
			if (what === "compare")
				writeFileSync(
					at(`srv/disks/disk1/neod/docker/containerd.neo-part/${BOLT}/meta.db`),
					"FIRST",
				);
		};
		await refused(r.call("copy", "disk1"), /not the same as the original/);
		// nothing is written into what an earlier copy left
		await refused(r.call("copy", "disk1"), /not deleted yet/);
		await r.call("discard");
		expect(readdirSync(at("srv/disks/disk1/neod/docker"))).toEqual([]);
		expect(slotNow()).toBeNull();
	});

	test("a cut anywhere before the switch leaves the old place, and what is left is cleaned up", async () => {
		const steps = ["make", "copy", "compare", "seal"];
		for (const step of steps) {
			rmSync(root, { recursive: true, force: true });
			mkdirSync(root);
			const r = rig();
			await r.call("stop");
			r.host.before = (what) => {
				if (what === step) throw new Error("cut");
			};
			await expect(r.call("copy", "disk1")).rejects.toThrow("cut");
			r.host.before = () => {};
			r.host.left.add(STORE_UNITS.work);
			await refused(r.call("switch", "disk1"), /still being copied/);
			await r.call("start");
			expect(r.host.ran, step).toEqual(["first"]);
			await r.call("discard");
			const left = at("srv/disks/disk1/neod/docker");
			expect(existsSync(left) ? readdirSync(left) : [], step).toEqual([]);
		}
	});

	test("a cut in the switch: containerd is started on one whole store, each time", async () => {
		// after each file of the units, as a power cut would leave them
		for (let files = 0; files <= 4; files++) {
			rmSync(root, { recursive: true, force: true });
			mkdirSync(root);
			const r = rig();
			await r.call("stop");
			await r.call("copy", "disk1");
			let written = 0;
			const write = r.deps.units.writeOwnedUnit;
			r.deps.units.writeOwnedUnit = async (name, text) => {
				if (written === files) throw new Error("cut");
				written += 1;
				await write(name, text);
			};
			const cut = r.call("switch", "disk1");
			if (files < 4) await expect(cut).rejects.toThrow("cut");
			else await cut;
			await r.call("start");
			expect(r.host.ran, String(files)).toEqual(["first"]);
			expect(r.host.shown, String(files)).toBe(files >= 2 ? "disk1" : null);
		}
	});

	test("a cut on the way back: the disk is used until the last word is written", async () => {
		for (let files = 0; files <= 4; files++) {
			rmSync(root, { recursive: true, force: true });
			mkdirSync(root);
			const r = rig();
			await r.move("disk1");
			await r.call("remove", "system");
			await r.call("stop");
			await r.call("copy", "system");
			let gone = 0;
			const remove = r.deps.units.removeOwnedUnit;
			r.deps.units.removeOwnedUnit = async (name) => {
				if (gone === files) throw new Error("cut");
				gone += 1;
				return remove(name);
			};
			const cut = r.call("switch", "system");
			if (files < 4) await expect(cut).rejects.toThrow("cut");
			else await cut;
			await r.call("start");
			expect(r.host.shown, String(files)).toBe(files >= 3 ? null : "disk1");
			expect(r.host.ran.at(-1), String(files)).toBe("first");
		}
	});

	test("one that does not start goes back to the store from before, and the copy Docker ran on stays", async () => {
		const r = rig();
		await r.call("stop");
		await r.call("copy", "disk1");
		await r.call("switch", "disk1");
		r.host.starts = false;
		await refused(r.call("start"), /did not start/);
		r.host.starts = true;
		await r.call("stop");
		await r.call("switch", "system");
		await r.call("start");
		expect(slotNow()).toBeNull();
		expect(r.host.ran.at(-1)).toBe("first");
		expect(markOf(DISK1)).toBe("first");
		expect((await r.call("status")).copies).toEqual(["disk1"]);
	});

	test("an old store is not used again once a container was made, also not to take a later move back", async () => {
		const r = rig();
		await r.move("disk1");
		r.host.containers(OLD_ID, NEW_ID);
		expect((await r.call("status")).oldFits).toBe(false);
		await r.call("stop");
		await refused(r.call("switch", "system"), /were made since/);
		expect(slotNow()).toBe("disk1");
		// the notes of two moves are two notes
		await r.call("start");
		await r.move("disk2");
		await r.call("stop");
		r.host.containers(OLD_ID, NEW_ID, "c".repeat(64));
		await refused(
			r.call("switch", "system", { undo: true }),
			/were made since/,
		);
	});

	test("a container that is gone since takes nothing away from the old store", async () => {
		const r = rig();
		r.host.containers(OLD_ID, NEW_ID);
		await r.move("disk1");
		r.host.containers(NEW_ID);
		expect((await r.call("status")).oldFits).toBe(true);
		await r.call("stop");
		await r.call("switch", "system");
		expect(slotNow()).toBeNull();
	});

	test("a move is taken back although an app made a container in between", async () => {
		const r = rig();
		await r.move("disk1");
		r.host.containers(OLD_ID, NEW_ID);
		await r.call("stop");
		await r.call("switch", "system", { undo: true });
		await r.call("start");
		expect(slotNow()).toBeNull();
		expect(r.host.ran.at(-1)).toBe("first");
	});

	test("a copy that was finished and not used says which containers it is for", async () => {
		const r = rig();
		await r.call("stop");
		await r.call("copy", "disk1");
		await r.call("start");
		r.host.containers(OLD_ID, NEW_ID);
		await r.call("stop");
		await refused(r.call("switch", "disk1"), /were made since/);
	});

	test("a cut between containerd's drop-in and the others is finished by the next start", async () => {
		const r = rig();
		await r.call("stop");
		await r.call("copy", "disk1");
		const write = r.deps.units.writeOwnedUnit;
		r.deps.units.writeOwnedUnit = async (name, text) => {
			if (name === DOCKER_DROP_INS[0]) throw new Error("cut");
			await write(name, text);
		};
		await expect(r.call("switch", "disk1")).rejects.toThrow("cut");
		// it is no reason not to start
		await r.call("start");
		expect(r.host.shown).toBe("disk1");
		r.deps.units.writeOwnedUnit = write;
		await r.call("start");
		for (const name of DOCKER_DROP_INS)
			expect(readFileSync(at(`units/${name}`), "utf8")).toBe(
				renderDropIn(name),
			);
	});
});

describe.skipIf(!hasRsync)("Docker comes back first", () => {
	test("the disk can only be read when the copy fails: Docker starts all the same, and the rest goes once it can be written to", async () => {
		const r = rig();
		await r.call("stop");
		r.host.before = (what) => {
			if (what !== "copy") return;
			r.host.connected.set("disk1", { readOnly: true });
			throw new Error("I/O error");
		};
		await expect(r.call("copy", "disk1")).rejects.toThrow("I/O error");
		r.host.before = () => {};
		await r.call("start");
		expect(r.host.ran).toEqual(["first"]);
		await refused(r.call("discard"), /only be read/);
		expect((await r.call("status")).running).toBe(true);
		r.host.connected.set("disk1", {});
		await r.call("discard");
		expect(readdirSync(at("srv/disks/disk1/neod/docker"))).toEqual([]);
	});

	test("nor does it wait for a removal that takes its time", async () => {
		const r = rig();
		await r.move("disk1");
		let done = () => {};
		const waits = new Promise<void>((resolve) => {
			done = resolve;
		});
		let removing = false;
		r.host.slow = async (what) => {
			if (what !== "remove") return;
			removing = true;
			await waits;
		};
		const removal = r.call("remove", "system");
		while (!removing) await new Promise((resolve) => setTimeout(resolve, 1));
		r.host.units["docker.service"] = "inactive";
		await r.call("start");
		expect(r.host.units["docker.service"]).toBe("active");
		// but nothing is stopped or switched meanwhile
		await refused(r.call("stop"), /Another change/);
		await refused(r.call("switch", "system"), /Another change/);
		await refused(r.call("leave"), /Another change/);
		done();
		await removal;
	});

	test("a copy that hangs on a dead disk is given up: the start does not wait for its unit", async () => {
		const r = rig();
		await r.call("stop");
		let begun = false;
		r.host.slow = (what) => {
			if (what !== "copy") return Promise.resolve();
			begun = true;
			r.host.left.add(STORE_UNITS.work);
			r.host.hangs = true;
			return new Promise(() => {});
		};
		const copy = r.call("copy", "disk1").catch((error: unknown) => error);
		while (!begun) await new Promise((resolve) => setTimeout(resolve, 1));
		await r.call("start");
		expect(r.host.ran).toEqual(["first"]);
		expect(String(await copy)).toMatch(/was stopped/);
		// and as long as the unit is there, no other copy begins
		await refused(r.call("stop"), /still being copied/);
	});

	test("the owner stops the copy: it ends, and nothing is removed before Docker is started", async () => {
		const r = rig();
		await r.call("stop");
		const stop = new AbortController();
		r.host.before = (what) => {
			if (what === "compare") stop.abort();
		};
		await refused(
			r.call("copy", "disk1", {}, { signal: stop.signal }),
			/was stopped/,
		);
		expect(r.host.jobs.map((j) => j.request.action)).not.toContain("discard");
		await r.call("start");
		expect(r.host.ran).toEqual(["first"]);
	});

	test("a switch that a stopped helper left running is waited for, never stopped", async () => {
		const r = rig();
		await r.call("stop");
		r.host.left.add(STORE_UNITS.switch);
		await refused(r.call("start"), /still being copied or switched/);
		expect(r.host.left).toEqual(new Set([STORE_UNITS.switch]));
		setTimeout(() => r.host.left.clear(), 10);
		await r.call("start");
		expect(r.host.ran).toEqual(["first"]);
	});

	test("a disk that gives errors takes neither the state of the others nor the tidying of them with it", async () => {
		const r = rig();
		for (const disk of ["disk1", "disk2"])
			mkdirSync(at(`srv/disks/${disk}/neod/docker/containerd.neo-part/x`), {
				recursive: true,
			});
		r.host.before = (what) => {
			if (what === "look disk1") throw new Error("I/O error");
		};
		expect(await r.call("status")).toMatchObject({
			place: "system",
			rests: ["disk2"],
		});
		await r.call("discard");
		expect(readdirSync(at("srv/disks/disk2/neod/docker"))).toEqual([]);
		r.host.before = () => {};
		mkdirSync(at("srv/disks/disk2/neod/docker/containerd.neo-part"));
		r.host.connected.set("disk1", { readOnly: true });
		await refused(r.call("discard"), /only be read/);
		expect(readdirSync(at("srv/disks/disk2/neod/docker"))).toEqual([]);
	});
});

describe("with the state lock", () => {
	const volume = "1 1 254:9 /@neo /srv/neo-state rw - ext4 /dev/x rw\n";
	const bind = (folder: string, device = "254:9") =>
		`1 1 ${device} /@neo/binds/var/lib/${folder} /var/lib/containerd rw - ext4 /dev/x rw\n`;
	test.each([
		["the volume's own folder", bind("containerd"), true],
		["nothing", "", false],
		["the folder that was set aside", bind("containerd.neo-old"), false],
		["another device", bind("containerd", "254:7"), false],
	])("Docker starts with %s at its path: %#", async (_, table, starts) => {
		const r = rig();
		r.host.files["/etc/neo/state-lock.conf"] = "";
		r.host.state = volume + table;
		const start = r.call("start");
		if (starts) await start;
		else await refused(start, /is not in place/);
	});
});

describe.skipIf(!hasRsync)("an old copy on the system disk", () => {
	test("nothing goes away from the system disk while one is there; deleted, it does", async () => {
		const r = rig();
		await r.move("disk1");
		r.host.containers(NEW_ID);
		r.host.connected.delete("disk1");
		await r.call("leave");
		await r.call("start");
		store("var/lib/containerd", "second");
		r.host.connected.set("disk1", {});
		await r.call("stop");
		await refused(r.call("copy", "disk2"), /old copy.*Delete it first/);
		await r.call("start");
		await r.call("remove", "system");
		await r.move("disk2");
		expect(markOf("srv/disks/disk2/neod/docker/containerd")).toBe("second");
		expect(markOf("var/lib/containerd.neo-old")).toBe("second");
	});
	test("a third name from two of them is shown, measured and deleted with the old one", async () => {
		const r = rig();
		await r.move("disk1");
		store("var/lib/containerd.neo-older", "oldest");
		const { bytes } = (await r.call("measure", "system")) as { bytes: number };
		await r.call("remove", "system");
		expect(existsSync(at("var/lib/containerd.neo-older"))).toBe(false);
		expect((await r.call("status")).copies).toEqual([]);
		store("var/lib/containerd.neo-older", "oldest");
		expect((await r.call("status")).copies).toEqual(["system"]);
		expect(
			((await r.call("measure", "system")) as { bytes: number }).bytes,
		).toBeLessThan(bytes);
	});
	test("what the data disk's bind shows is not taken for a store of the system disk", async () => {
		const r = rig();
		await r.move("disk1");
		await r.call("remove", "system");
		expect(r.host.shown).toBe("disk1");
		expect((await r.call("status")).oldFits).toBe(false);
		await r.move("system");
		expect(r.host.shown).toBeNull();
		expect(r.host.ran.at(-1)).toBe("first");
	});
});

describe.skipIf(!hasRsync)(
	"refused before anything is stopped or written",
	() => {
		test.each<[string, (host: Host) => void, RegExp]>([
			["rsync is missing", (h) => (h.rsync = ""), /rsync 3\.4/],
			[
				"rsync is too old",
				(h) => (h.rsync = "rsync  version 3.2.7  protocol version 31"),
				/rsync 3\.4/,
			],
			[
				"containers outlive Docker",
				(h) => (h.files["/etc/docker/daemon.json"] = '{"live-restore":true}'),
				/live-restore/,
			],
			[
				"Docker's data is elsewhere",
				(h) => (h.files["/etc/docker/daemon.json"] = '{"data-root":"/data"}'),
				/somewhere else/,
			],
			[
				"containerd's data is elsewhere",
				(h) =>
					(h.files["/etc/containerd/config.toml"] =
						'version = 2\nroot = "/data/containerd"\n[plugins]\n'),
				/somewhere else/,
			],
		])("%s", async (_, change, text) => {
			const r = rig();
			change(r.host);
			await refused(r.call("stop"), text);
			expect(r.host.units["docker.service"]).toBe("active");
		});

		test("a word of a plugin is not containerd's own setting", async () => {
			const r = rig();
			r.host.files["/etc/containerd/config.toml"] =
				'[plugins."x"]\n  root = "/data"\n';
			await r.call("stop");
		});

		test("a disk that is away, one that can only be read, or one that cannot hold layers", async () => {
			const r = rig();
			await r.call("stop");
			r.host.connected.delete("disk1");
			await refused(r.call("copy", "disk1"), /not connected/);
			r.host.connected.set("disk1", { readOnly: true });
			await refused(r.call("copy", "disk1"), /not connected|only be read/);
			r.host.connected.set("disk1", {});
			r.host.features = "Filesystem features:      has_journal ext_attr";
			await refused(r.call("copy", "disk1"), /cannot hold Docker's layers/);
			r.host.connected.set("disk1", { fsType: "xfs" });
			r.host.xfs = "naming =version 2 ftype=0";
			await refused(r.call("copy", "disk1"), /cannot hold Docker's layers/);
			expect(existsSync(at("srv/disks/disk1/neod/docker"))).toBe(false);
		});

		test("a store that is there already is not written over", async () => {
			const r = rig();
			store(DISK1.slice(0), "somebody's");
			await r.call("stop");
			await refused(r.call("copy", "disk1"), /older copy.*Delete it first/s);
			expect(markOf(DISK1)).toBe("somebody's");
		});

		test("the empty folder a cut way back left is no copy: the next way back goes", async () => {
			const r = rig();
			await r.move("disk1");
			await r.call("remove", "system");
			const left = at("var/lib/containerd.neo-new");
			mkdirSync(left);
			expect((await r.call("status")).copies).toEqual([]);
			await r.move("system");
			expect((await r.call("status")).place).toBe("system");
			expect(existsSync(left)).toBe(false);
			// one that holds something is left alone
			await r.call("remove", "disk1");
			mkdirSync(join(left, "theirs"), { recursive: true });
			await r.call("stop");
			await r.move("disk1");
			await r.call("stop");
			await refused(r.call("copy", "system"), /older copy.*Delete it first/s);
			expect(existsSync(join(left, "theirs"))).toBe(true);
		});

		test("a link on the way is not followed", async () => {
			const r = rig();
			await r.call("stop");
			mkdirSync(at("elsewhere"));
			symlinkSync(at("elsewhere"), at("srv/disks/disk1/neod/docker"));
			await refused(r.call("copy", "disk1"), /does not touch it/);
			rmSync(at("srv/disks/disk1/neod/docker"));
			rmSync(at("srv/disks/disk1/neod"), { recursive: true });
			symlinkSync(at("elsewhere"), at("srv/disks/disk1/neod"));
			await refused(r.call("copy", "disk1"), /does not touch it/);
			expect(readdirSync(at("elsewhere"))).toEqual([]);
		});

		test("a unit somebody changed is left alone", async () => {
			const r = rig();
			await r.move("disk1");
			writeFileSync(at(`units/${DOCKER_STORE_UNIT}`), "[Service]\n");
			expect((await r.call("status")).problem).toBe("unit");
			await refused(r.call("stop"), /changed by hand/);
			await refused(r.call("switch", "system"), /changed by hand/);
		});

		test("a disk is not taken out of use while a copy writes to it", async () => {
			const r = rig();
			await r.call("stop");
			let held = false;
			r.host.before = (what) => {
				if (what !== "copy") return;
				try {
					r.kit.requireFree("copy:disk1");
				} catch {
					held = true;
				}
			};
			await r.call("copy", "disk1");
			expect(held).toBe(true);
		});
	},
);

describe.skipIf(!hasRsync)("the system disk again, without the disk", () => {
	test("with the containers of the move the old copy is used", async () => {
		const r = rig();
		await r.move("disk1");
		r.host.connected.delete("disk1");
		expect(await r.call("leave")).toEqual({ used: "old" });
		await r.call("start");
		expect(r.host.ran.at(-1)).toBe("first");
		expect(slotNow()).toBeNull();
	});

	test("with other containers Docker starts empty: an old image must not run on newer data", async () => {
		const r = rig();
		await r.move("disk1");
		r.host.containers(OLD_ID, NEW_ID);
		r.host.connected.delete("disk1");
		expect(await r.call("leave")).toEqual({ used: "empty" });
		await r.call("start");
		expect(r.host.ran.at(-1)).toBeNull();
		// the copy stays for the owner to look into or delete
		expect(markOf("var/lib/containerd.neo-old")).toBe("first");
		// the index of the build cache names layers that are gone, so nobody has a use for it
		expect(readdirSync(at("var/lib/docker"))).toEqual(["containers"]);
	});

	test("without an old copy it starts empty", async () => {
		const r = rig();
		await r.move("disk1");
		await r.call("remove", "system");
		r.host.connected.delete("disk1");
		expect(await r.call("leave")).toEqual({ used: "empty" });
	});

	test("not while the disk is there: then moving loses nothing. One that can only be read may be left", async () => {
		const r = rig();
		await refused(r.call("leave"), /on the system disk already/);
		await r.move("disk1");
		await refused(r.call("leave"), /is connected. Move them/);
		expect(slotNow()).toBe("disk1");
		r.host.connected.set("disk1", { readOnly: true });
		await r.call("leave");
		expect(slotNow()).toBeNull();
	});

	test("Docker says which reason it has when the disk is away", async () => {
		const r = rig();
		await r.move("disk1");
		await r.call("stop");
		r.host.connected.delete("disk1");
		await refused(
			r.call("start"),
			/disk with Docker's images is not connected/,
		);
	});
});

describe.skipIf(!hasRsync)("the old copy", () => {
	test("goes only when the owner says so, and never the store in use", async () => {
		const r = rig();
		await refused(r.call("remove", "system"), /Docker uses the images/);
		await r.move("disk1");
		await refused(r.call("remove", "disk1"), /Docker uses the images/);
		await refused(r.call("remove", "disk2"), /no old copy/);
		await r.call("remove", "system");
		expect(markOf("var/lib/containerd.neo-old")).toBeNull();
		expect(markOf(DISK1)).toBe("first");
		expect((await r.call("status")).copies).toEqual([]);
	});
	test("its links lead nowhere: only the copy itself is removed", async () => {
		const r = rig();
		await r.move("disk1");
		writeFileSync(at("keep"), "kept");
		symlinkSync(at("keep"), at("var/lib/containerd.neo-old/to-a-file"));
		mkdirSync(at("folder"));
		writeFileSync(at("folder/keep"), "kept");
		symlinkSync(at("folder"), at("var/lib/containerd.neo-old/to-a-folder"));
		await r.call("remove", "system");
		expect(readFileSync(at("keep"), "utf8")).toBe("kept");
		expect(readFileSync(at("folder/keep"), "utf8")).toBe("kept");
	});
	test("a removal that was cut off leaves nothing that looks like a store", async () => {
		const r = rig();
		await r.move("disk1");
		r.host.child = {
			bins: { rsync: "rsync", rm: "false", du: "du", sync: "true" },
		};
		await refused(r.call("remove", "system"), /./);
		r.host.child = {};
		expect((await r.call("status")).copies).toEqual([]);
		await r.call("discard");
		expect(existsSync(at("var/lib/containerd.neo-gone"))).toBe(false);
	});
	test("its size is asked of the disk it lies on", async () => {
		const r = rig();
		await r.move("disk1");
		expect(
			((await r.call("measure", "system")) as { bytes: number }).bytes,
		).toBeGreaterThan(0);
	});
});

test("every place of a data disk is looked at", () => {
	expect(DATA_SLOTS).toHaveLength(8);
});
