import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, readFile, stat, statfs } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DATA_DISKS_ROOT,
	DATA_SLOTS,
	type DataDiskFs,
	type DataSlot,
	DOCKER_STORE,
	DOCKER_STORE_COPY_TIMEOUT_MS,
	DOCKER_STORE_FOLDER,
	DOCKER_STORE_PROBLEMS,
	DOCKER_STORE_UNIT,
	type DockerPlace,
	type DockerStoreProblem,
	type DockerStoreStatus,
	NeoError,
} from "@neo/shared";
import { parseMountinfo } from "../mountinfo.js";
import {
	type Spot,
	StoreChildAnswer,
	type StoreChildRequest,
	type StoreLook,
} from "./docker-store-child.js";
import {
	CONTAINERD_DROP_IN,
	createDockerStoreUnits,
	DOCKER_DROP_INS,
	deviceOf,
	parseStoreUnit,
	renderDropIn,
	renderStoreUnit,
	STORE_SCRIPT,
	type StoreDevice,
} from "./docker-store-units.js";
import { copyKey, type DriveKit, readerSandbox, slotKey } from "./drive-kit.js";
import { refuseWhileHostBusy } from "./host-settings.js";
import { FIXED, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpContext, OpsModule } from "./ops.js";
import type { UnitStore } from "./units.js";

/**
 * `docker.store.*`: Docker's store (/var/lib/containerd) on another disk of this host. Its rules, all looked at here as root:
 *
 *  - A caller names a place and nothing else: no path, no device, no container.
 *  - Copied only while nothing of Docker runs, looked at before and after; a stop keeps Docker from being started by anything else
 *    (a mask that a restart of the host takes away) until `start`.
 *  - The copy has a name nothing uses until it was compared and is on the disk. Then the units are switched, in an order in which
 *    a cut leaves containerd with one whole store or with none (docker-store-units.ts).
 *  - A store Docker ran on is never removed but by `remove`, and `remove` never takes the one in use.
 *  - A store from an earlier time is used again only when the containers of the host are the ones it was left with: with
 *    others, an app could come back older than its data.
 *  - Nothing in this process reads or writes inside a store: docker-store-child.ts does, in a unit of its own.
 *
 * None of these is in `AGENT_HELPER_OPS`: a second box has no data disks.
 */

/** How the names of the units that change a store begin: one of a helper that was stopped goes on, and is found by it. */
export const STORE_WORK = "neo-docker-store-work";
const UNITS_OF_DOCKER = [
	"docker.socket",
	"docker.service",
	"containerd.service",
] as const;
const HOST_ROOT = "/proc/1/root";
const HOST_MOUNTS = "/proc/1/mountinfo";
const STATE_LOCK = "/etc/neo/state-lock.conf";
const STATE_MOUNT = "/srv/neo-state";
const DOCKER_ROOT = "/var/lib/docker";
/** Where a store lies below the top of a data disk. */
const INSIDE = `/neod/${DOCKER_STORE_FOLDER}/containerd`;
const RSYNC = "/usr/bin/rsync";
/** The first release with the fixes of 2024 for its receiver. */
const RSYNC_FROM = [3, 4] as const;
const PROGRESS_MS = 2000;
const MINUTE = 60_000;

/** What the module of the data disks says of a slot whose own disk is mounted there. */
export interface StoreDisk {
	unit: StoreDevice;
	/** `major:minor` of the mounted file system. */
	device: string;
	fsType: DataDiskFs;
	/** After errors: what is on it can still be read, and copied away. */
	readOnly: boolean;
}

export interface DockerStoreDeps {
	units: UnitStore;
	run: RunChild;
	/** Null when there is no such file. */
	readText: (path: string) => Promise<string | null>;
	/** Null when it cannot be listed. */
	listDir: (path: string) => Promise<string[] | null>;
	exists: (path: string) => Promise<boolean>;
	freeBytes: (path: string) => Promise<number>;
	/** The names (`comm`) of every process of the host. */
	processes: () => Promise<string[]>;
	/** Writes a folder's entries to the disk. */
	syncDir: (path: string) => Promise<void>;
	/** Refuses while an update, a package run or a restore runs on the host. */
	hostBusy: () => Promise<void>;
	/** The disk of a slot when it is connected, else null. */
	disk: (slot: DataSlot) => Promise<StoreDisk | null>;
	sleep: (ms: number) => Promise<void>;
	unitDir: string;
	node: string;
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

export const defaultDockerStoreDeps = (
	disk: DockerStoreDeps["disk"],
): DockerStoreDeps => ({
	units: createDockerStoreUnits({ dir: FIXED.unitDir }),
	run: runChild,
	readText: (path) =>
		readFile(path, "utf8").catch((error) => {
			if (codeOf(error) === "ENOENT") return null;
			throw error;
		}),
	listDir: (path) => readdir(path).catch(() => null),
	exists: (path) =>
		stat(path).then(
			() => true,
			() => false,
		),
	freeBytes: async (path) => {
		const info = await statfs(path);
		return info.bavail * info.bsize;
	},
	processes: async () => {
		const names = await Promise.all(
			(await readdir(FIXED.procRoot))
				.filter((pid) => /^\d+$/.test(pid))
				// one that ended since
				.map((pid) =>
					readFile(`${FIXED.procRoot}/${pid}/comm`, "utf8").catch(() => ""),
				),
		);
		return names.map((name) => name.trim());
	},
	syncDir: async (path) => {
		const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	},
	hostBusy: () => refuseWhileHostBusy(runChild),
	disk,
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	unitDir: FIXED.unitDir,
	node: process.execPath,
});

const CHILD_SCRIPT = fileURLToPath(
	new URL(
		`./docker-store-child${extname(fileURLToPath(import.meta.url))}`,
		import.meta.url,
	),
);

const REFUSALS: Record<
	Extract<StoreChildAnswer, { ok: false }>["refusal"],
	string
> = {
	"not-mounted": "The disk is not connected, or it can only be read now",
	link: "Something else is where Docker's images go on that disk, so neod does not touch it",
	exists:
		"There is still an older copy of Docker's images there. Delete it first.",
	missing: "Docker's images are not where they should be",
	"no-room": "There is not enough room for Docker's images on that disk",
	failed: "Docker's images could not be copied whole",
	differs: "The copy of Docker's images is not the same as the original",
};

/**
 * What each action may do. No action but the copy has more than root's own files need.
 *
 * The copy: CAP_DAC_READ_SEARCH reads folders that only their owner may read; CAP_DAC_OVERRIDE writes into folders whose mode was
 * already set to somebody else's or to read only; CAP_CHOWN gives files their owner; CAP_FOWNER sets mode, times and attributes of a
 * file that is no longer root's; CAP_FSETID keeps the setgid bit on a file of a group root is not in; CAP_SETFCAP writes
 * `security.capability`; CAP_MKNOD makes the device files some images hold; CAP_SYS_ADMIN reads and writes `trusted.overlay.*`, and
 * nothing else: the calls it would open besides (mounts, swap, modules) are filtered.
 */
const CAPABILITIES: Record<StoreChildRequest["action"], string> = {
	look: "CAP_DAC_READ_SEARCH",
	make: "CAP_DAC_READ_SEARCH",
	copy: "CAP_DAC_READ_SEARCH CAP_DAC_OVERRIDE CAP_CHOWN CAP_FOWNER CAP_FSETID CAP_SETFCAP CAP_MKNOD CAP_SYS_ADMIN",
	compare: "CAP_DAC_READ_SEARCH CAP_SYS_ADMIN",
	seal: "CAP_DAC_READ_SEARCH",
	note: "CAP_DAC_READ_SEARCH",
	discard: "CAP_DAC_READ_SEARCH CAP_DAC_OVERRIDE CAP_FOWNER",
	remove: "CAP_DAC_READ_SEARCH CAP_DAC_OVERRIDE CAP_FOWNER",
	measure: "CAP_DAC_READ_SEARCH",
	"cache-aside": "CAP_DAC_READ_SEARCH CAP_DAC_OVERRIDE CAP_FOWNER",
};

export const sandboxOf = (
	action: StoreChildRequest["action"],
	writable: string | null,
): string[] => [
	"ProtectSystem=strict",
	`CapabilityBoundingSet=${CAPABILITIES[action]}`,
	"DevicePolicy=closed",
	// made, never opened: the files of images
	...(action === "copy"
		? ["DeviceAllow=char-* m", "DeviceAllow=block-* m"]
		: []),
	"RestrictNamespaces=yes",
	"SystemCallFilter=~@mount @swap @reboot @module @raw-io @debug @clock",
	"SystemCallErrorNumber=EPERM",
	"MemoryMax=50%",
	...(writable === null ? [] : [`ReadWritePaths=${writable}`]),
];

type StoreOp = Extract<keyof Handlers, `docker.store.${string}`>;

export function createDockerStoreModule(
	kit: DriveKit,
	deps: DockerStoreDeps,
): OpsModule & { ops: Pick<Handlers, StoreOp> } {
	const onHost = (path: string) => `${HOST_ROOT}${path}`;

	// ---- the child and the script --------------------------------------------------------------------------------------------

	async function child(
		request: StoreChildRequest,
		over: { writable?: string; timeoutMs?: number } = {},
	): Promise<Extract<StoreChildAnswer, { ok: true }>> {
		const writable = over.writable ?? null;
		const out = await kit.unit("docker-store", {
			kind: writable === null ? "read" : "write",
			// everything that belongs to a change, also what of it only reads
			...(["look", "measure"].includes(request.action)
				? {}
				: { prefix: STORE_WORK }),
			file: deps.node,
			args: [CHILD_SCRIPT, JSON.stringify(request)],
			capture: true,
			properties: sandboxOf(request.action, writable),
			timeoutMs: over.timeoutMs ?? MINUTE,
			maxOutputBytes: 64 * 1024,
			label: "docker store",
		});
		let answer: StoreChildAnswer | null = null;
		if (out.code === 0)
			try {
				answer = StoreChildAnswer.parse(JSON.parse(out.stdout));
			} catch {
				answer = null;
			}
		if (answer === null)
			throw new NeoError(
				"UNAVAILABLE",
				"neod could not look at Docker's images",
			);
		if (!answer.ok) throw new NeoError("CONFLICT", REFUSALS[answer.refusal]);
		return answer;
	}

	/** The installed script, in the host's own mount namespace: what it binds has to be seen by Docker. */
	async function script(...args: string[]): Promise<void> {
		const out = await kit.unit("docker-store", {
			kind: "mount",
			prefix: STORE_WORK,
			file: STORE_SCRIPT,
			args,
			timeoutMs: 2 * MINUTE,
			label: "docker store",
		});
		if (out.code !== 0)
			throw new NeoError(
				"UNAVAILABLE",
				`Docker's images could not be put in place. On the server, journalctl -u '${STORE_WORK}*' says why.`,
			);
	}

	async function systemctl(args: string[], timeoutMs = MINUTE) {
		return deps.run({
			file: FIXED.systemctl,
			args: ["--no-pager", "--no-ask-password", ...args],
			timeoutMs,
			maxOutputBytes: 64 * 1024,
			label: "systemctl",
		});
	}

	// ---- where things are ---------------------------------------------------------------------------------------------------

	/** By the units: what the next start of Docker uses. */
	async function placeNow(): Promise<{ place: DockerPlace; known: boolean }> {
		const read = (name: string) =>
			deps.units.readOwnedUnit(name).catch((error) => {
				if (error instanceof NeoError && error.code === "CONFLICT") return "?";
				throw error;
			});
		if ((await read(CONTAINERD_DROP_IN)) === null) {
			const others = await Promise.all(DOCKER_DROP_INS.map(read));
			return { place: "system", known: others.every((o) => o === null) };
		}
		const unit = await read(DOCKER_STORE_UNIT);
		const slot = unit === null ? null : parseStoreUnit(unit);
		return slot === null
			? { place: "system", known: false }
			: { place: slot, known: true };
	}

	async function requirePlace(): Promise<DockerPlace> {
		const { place, known } = await placeNow();
		if (!known) throw new NeoError("CONFLICT", DOCKER_STORE_PROBLEMS.unit);
		return place;
	}

	const mounts = async () =>
		parseMountinfo((await deps.readText(HOST_MOUNTS)) ?? "");
	async function topAt(path: string) {
		return (await mounts()).filter((m) => m.mountPoint === path).at(-1);
	}

	/** With the state lock the system disk's store is on the encrypted volume, and its bind is at Docker's path. */
	async function systemSpot(): Promise<Spot> {
		if (!(await deps.exists(onHost(STATE_LOCK))))
			return { dir: dirname(DOCKER_STORE), on: null };
		const state = await topAt(STATE_MOUNT);
		if (!state)
			throw new NeoError("UNAVAILABLE", "The encrypted system is locked");
		return {
			dir: `${STATE_MOUNT}/binds${dirname(DOCKER_STORE)}`,
			on: { mount: STATE_MOUNT, device: state.dev },
		};
	}

	async function spotOf(
		place: DockerPlace,
	): Promise<{ spot: Spot; disk: StoreDisk | null }> {
		if (place === "system") return { spot: await systemSpot(), disk: null };
		const disk = await deps.disk(place);
		if (disk === null)
			throw new NeoError("UNAVAILABLE", REFUSALS["not-mounted"]);
		const mount = `${DATA_DISKS_ROOT}/${place}`;
		return {
			spot: {
				dir: `${mount}/neod/${DOCKER_STORE_FOLDER}`,
				on: { mount, device: disk.device },
			},
			disk,
		};
	}

	async function looks(
		places: readonly DockerPlace[],
	): Promise<Map<DockerPlace, StoreLook>> {
		const spots: { place: DockerPlace; spot: Spot }[] = [];
		for (const place of places)
			if (place === "system") spots.push({ place, spot: await systemSpot() });
			else {
				const found = await spotOf(place).catch((error) => {
					if (error instanceof NeoError) return null;
					throw error;
				});
				if (found) spots.push({ place, spot: found.spot });
			}
		const { looks: answers = [] } = await child({ action: "look", spots });
		return new Map(answers.map((look) => [look.place, look]));
	}
	async function lookAt(place: DockerPlace): Promise<StoreLook> {
		const look = (await looks([place])).get(place);
		if (!look) throw new NeoError("UNAVAILABLE", REFUSALS["not-mounted"]);
		return look;
	}

	/** Which containers Docker has now, whether it runs or not; null when that cannot be told. */
	async function containersNow(): Promise<string | null> {
		const names = await deps.listDir(onHost(`${DOCKER_ROOT}/containers`));
		if (names === null) return null;
		return createHash("sha256")
			.update(
				names
					.filter((name) => /^[0-9a-f]{64}$/.test(name))
					.sort()
					.join("\n"),
			)
			.digest("hex");
	}

	async function problemOf(
		place: DockerPlace,
		known: boolean,
	): Promise<DockerStoreProblem | null> {
		if (!known) return "unit";
		if (!(await deps.exists(onHost(STORE_SCRIPT)))) return "not-installed";
		const daemon = await deps.readText(onHost("/etc/docker/daemon.json"));
		if (daemon !== null) {
			let set: Record<string, unknown>;
			try {
				set = (JSON.parse(daemon) ?? {}) as Record<string, unknown>;
			} catch {
				return "own-root";
			}
			if ((set["data-root"] ?? DOCKER_ROOT) !== DOCKER_ROOT) return "own-root";
			if (set["live-restore"] === true) return "live-restore";
		}
		const config = await deps.readText(onHost("/etc/containerd/config.toml"));
		// before the first table: one of a plugin may have the same word
		const head = (config ?? "").split(/^\s*\[/m)[0] ?? "";
		const own = /^\s*root\s*=\s*["']([^"']*)["']/m.exec(head)?.[1];
		if (own !== undefined && own !== DOCKER_STORE) return "own-root";
		const top = await topAt(DOCKER_STORE);
		const { on } = await systemSpot();
		if (
			top !== undefined &&
			top.root !== INSIDE &&
			(on === null || top.dev !== on.device)
		)
			return "mounted";
		if (place === "system" && top?.root === INSIDE) return "mounted";
		const rsync = await deps
			.run({
				file: RSYNC,
				args: ["--version"],
				timeoutMs: 10_000,
				maxOutputBytes: 8192,
				label: "rsync",
			})
			.catch(() => null);
		const version = /version\s+v?(\d+)\.(\d+)/.exec(rsync?.stdout ?? "");
		const [major, minor] = [Number(version?.[1]), Number(version?.[2])];
		return major > RSYNC_FROM[0] ||
			(major === RSYNC_FROM[0] && minor >= RSYNC_FROM[1])
			? null
			: "no-tool";
	}

	async function requireMovable(): Promise<DockerPlace> {
		const { place, known } = await placeNow();
		const problem = await problemOf(place, known);
		if (problem !== null)
			throw new NeoError("CONFLICT", DOCKER_STORE_PROBLEMS[problem]);
		return place;
	}

	// ---- Docker itself ------------------------------------------------------------------------------------------------------

	async function show(unit: string): Promise<Record<string, string>> {
		const out = await systemctl([
			"show",
			"-p",
			"ActiveState,UnitFileState",
			unit,
		]);
		if (out.code !== 0)
			throw new NeoError("UNAVAILABLE", "systemd did not answer");
		return Object.fromEntries(
			out.stdout.split("\n").flatMap((line) => {
				const at = line.indexOf("=");
				return at > 0 ? [[line.slice(0, at), line.slice(at + 1)]] : [];
			}),
		);
	}

	/** Whether anything that writes to the store is left: the two services, a shim, a container. */
	async function somethingRuns(): Promise<boolean> {
		for (const unit of UNITS_OF_DOCKER)
			if (
				!["inactive", "failed"].includes((await show(unit)).ActiveState ?? "")
			)
				return true;
		if (
			(await deps.processes()).some((name) =>
				// the kernel keeps 15 characters of a name
				/^(dockerd|containerd|containerd-shim.*|runc)$/.test(name),
			)
		)
			return true;
		const scopes = await deps.listDir("/sys/fs/cgroup/system.slice");
		return (scopes ?? []).some((name) =>
			/^docker-[0-9a-f]{64}\.scope$/.test(name),
		);
	}
	async function requireStopped(): Promise<void> {
		if (await somethingRuns())
			throw new NeoError(
				"CONFLICT",
				"Docker or one of its containers is running, so its images were left alone",
			);
	}

	async function letStart(): Promise<void> {
		const out = await systemctl(["unmask", "--runtime", ...UNITS_OF_DOCKER]);
		if (out.code !== 0)
			throw new NeoError("UNAVAILABLE", "systemd did not answer");
	}

	async function stopDocker(): Promise<void> {
		// the socket first, or it starts Docker again; containerd last, which Docker talks to while it stops its containers
		for (const units of [
			["docker.socket", "docker.service"],
			["containerd.service"],
		])
			if ((await systemctl(["stop", ...units], 15 * MINUTE)).code !== 0)
				throw new NeoError("UNAVAILABLE", "Docker could not be stopped");
		// masked after the stop: a masked unit has lost what it says about how it is stopped
		const mask = await systemctl(["mask", "--runtime", ...UNITS_OF_DOCKER]);
		if (mask.code !== 0)
			throw new NeoError("UNAVAILABLE", "systemd did not answer");
		for (let tries = 0; await somethingRuns(); tries++) {
			if (tries === 20)
				throw new NeoError(
					"CONFLICT",
					"Containers still run although Docker was stopped, so its images cannot be copied",
				);
			await deps.sleep(1000);
		}
	}

	async function startDocker(): Promise<void> {
		const place = await requirePlace();
		if (place === "system") {
			// a rebind that was cut off: Docker would write below the encrypted volume
			const { on } = await systemSpot();
			if (on !== null && (await topAt(DOCKER_STORE))?.dev !== on.device)
				throw new NeoError(
					"UNAVAILABLE",
					`${DOCKER_STORE} is not in place. Restart the server.`,
				);
		}
		await letStart();
		await systemctl([
			"reset-failed",
			...UNITS_OF_DOCKER,
			...(place === "system" ? [] : [DOCKER_STORE_UNIT]),
		]);
		const out = await systemctl(
			["start", "containerd.service", "docker.socket", "docker.service"],
			10 * MINUTE,
		);
		if (out.code === 0) return;
		if (place !== "system" && (await deps.disk(place)) === null)
			throw new NeoError(
				"UNAVAILABLE",
				"The disk with Docker's images is not connected, so Docker does not start",
			);
		throw new NeoError(
			"UNAVAILABLE",
			"Docker did not start. On the server, systemctl status docker containerd says why.",
		);
	}

	// ---- the switch ---------------------------------------------------------------------------------------------------------

	const syncUnits = async (name: string) => {
		if (name.includes("/"))
			await deps.syncDir(join(deps.unitDir, dirname(name))).catch((error) => {
				if (codeOf(error) !== "ENOENT") throw error;
			});
		await deps.syncDir(deps.unitDir);
	};
	async function put(name: string, text: string): Promise<void> {
		await deps.units.writeOwnedUnit(name, text);
		// what follows relies on it: a power cut must not bring the old one back after Docker ran on the new place
		await syncUnits(name);
	}
	async function drop(name: string): Promise<void> {
		if (await deps.units.removeOwnedUnit(name)) await syncUnits(name);
	}
	async function pointTo(slot: DataSlot, disk: StoreDisk): Promise<void> {
		await put(
			DOCKER_STORE_UNIT,
			renderStoreUnit(slot, deviceOf(slot, disk.unit)),
		);
		for (const name of [CONTAINERD_DROP_IN, ...DOCKER_DROP_INS])
			await put(name, renderDropIn(name));
	}
	async function pointToSystem(): Promise<void> {
		for (const name of [...DOCKER_DROP_INS].reverse()) await drop(name);
		await drop(CONTAINERD_DROP_IN);
		await drop(DOCKER_STORE_UNIT);
	}

	/** Takes the data disk off Docker's path. */
	async function letGoOfStore(): Promise<void> {
		if ((await deps.units.readOwnedUnit(DOCKER_STORE_UNIT)) !== null)
			await systemctl(["stop", DOCKER_STORE_UNIT], 2 * MINUTE);
		if ((await topAt(DOCKER_STORE))?.root === INSIDE) await script("down");
	}

	/** Whether a store that was left has exactly the containers there are now. */
	const fits = (look: StoreLook, now: string | null): boolean =>
		look.note !== null && look.note === now;

	async function canCarry(slot: DataSlot, disk: StoreDisk): Promise<void> {
		const out =
			disk.fsType === "ext4"
				? await kit.unit(`slot:${slot}`, {
						kind: "read",
						file: "/usr/sbin/dumpe2fs",
						args: ["-h", "--", deviceOf(slot, disk.unit)],
						properties: readerSandbox(deviceOf(slot, disk.unit)),
						timeoutMs: MINUTE,
						maxOutputBytes: 64 * 1024,
						label: "dumpe2fs",
						capture: true,
					})
				: await kit.unit(`slot:${slot}`, {
						kind: "read",
						file: "/usr/sbin/xfs_info",
						args: [`${DATA_DISKS_ROOT}/${slot}`],
						properties: ["ProtectSystem=strict", "CapabilityBoundingSet="],
						timeoutMs: MINUTE,
						maxOutputBytes: 64 * 1024,
						label: "xfs_info",
						capture: true,
					});
		const able =
			disk.fsType === "ext4"
				? /^Filesystem features:.*\sfiletype(\s|$)/m
				: /\bftype=1\b/;
		if (out.code !== 0 || !able.test(out.stdout))
			throw new NeoError(
				"CONFLICT",
				"The file system of that disk cannot hold Docker's layers (it does not keep the type of a file in its folders)",
			);
	}

	/** Whether a unit of a helper that was stopped still works on a store. */
	async function leftAtWork(): Promise<boolean> {
		const out = await systemctl([
			"list-units",
			"--no-legend",
			"--plain",
			"--state=active,activating,deactivating",
			`${STORE_WORK}-*`,
		]);
		if (out.code !== 0)
			throw new NeoError("UNAVAILABLE", "systemd did not answer");
		return out.stdout.trim() !== "";
	}

	/** One change at a time, none while a disk of it is taken out of use, and that is refused while this runs. */
	async function alone<T>(
		places: readonly DockerPlace[],
		run: () => Promise<T>,
		mayBeLeft = false,
	): Promise<T> {
		const [slot, ...rest] = places.filter((p) => p !== "system");
		if (slot === undefined)
			return kit.exclusive("docker-store", async () => {
				if (!mayBeLeft && (await leftAtWork()))
					throw new NeoError(
						"CONFLICT",
						"Docker's images are still being copied. Wait until that is done.",
					);
				return run();
			});
		kit.requireFree(slotKey(slot));
		return kit.exclusive(`${copyKey(slot)}:docker`, () => alone(rest, run));
	}

	const nameAt = (place: DockerPlace, look: StoreLook) =>
		place !== "system"
			? ("store" as const)
			: look.fresh
				? ("fresh" as const)
				: look.old
					? ("old" as const)
					: ("store" as const);

	async function copy(to: DockerPlace, ctx?: OpContext): Promise<void> {
		await deps.hostBusy();
		const from = await requireMovable();
		if (from === to)
			throw new NeoError(
				"CONFLICT",
				"Docker's images are on that disk already",
			);
		await requireStopped();
		const source = await spotOf(from);
		const target = await spotOf(to);
		if (to !== "system" && target.disk) await canCarry(to, target.disk);
		const at = await lookAt(to);
		if (at.old || at.fresh || at.store)
			throw new NeoError("CONFLICT", REFUSALS.exists);
		const becomes = to === "system" ? ("fresh" as const) : ("store" as const);
		const side = { spot: source.spot, name: "store" as const };
		const parent = target.spot.dir;
		const part = `${parent}/containerd.neo-part`;
		await child(
			{ action: "make", spot: target.spot, becomes },
			// the folder for it is made in `neod` the first time
			{ writable: to === "system" ? parent : dirname(parent) },
		);
		const mount = onHost(target.spot.on?.mount ?? "/");
		const before = await deps.freeBytes(mount);
		let step: "copy" | "compare" = "copy";
		const timer = setInterval(() => {
			void deps.freeBytes(mount).then(
				(free) =>
					ctx?.progress?.({ step, writtenBytes: Math.max(0, before - free) }),
				() => {},
			);
		}, PROGRESS_MS);
		timer.unref();
		// neod gave up on it, or neod itself is gone: nobody waits for this copy any more
		const giveUp = () =>
			void systemctl(["stop", `${STORE_WORK}-*`], 2 * MINUTE);
		ctx?.signal.addEventListener("abort", giveUp, { once: true });
		try {
			ctx?.signal.throwIfAborted();
			await child(
				{ action: "copy", from: side, to: target.spot },
				{ writable: part, timeoutMs: DOCKER_STORE_COPY_TIMEOUT_MS / 2 },
			);
			step = "compare";
			ctx?.progress?.({
				step,
				writtenBytes: Math.max(0, before - (await deps.freeBytes(mount))),
			});
			await child(
				{ action: "compare", from: side, to: target.spot },
				{ timeoutMs: DOCKER_STORE_COPY_TIMEOUT_MS / 3 },
			);
			await requireStopped();
			ctx?.signal.throwIfAborted();
			await child(
				{ action: "seal", spot: target.spot, becomes },
				{ writable: parent, timeoutMs: 10 * MINUTE },
			);
		} catch (error) {
			ctx?.signal.removeEventListener("abort", giveUp);
			// the unfinished copy goes; when that does not work either, `discard` finds it
			await child(
				{ action: "discard", spot: target.spot },
				{ writable: parent, timeoutMs: 50 * MINUTE },
			).catch(() => {});
			if (ctx?.signal.aborted)
				throw new NeoError("CONFLICT", "The copy was stopped");
			throw error;
		} finally {
			ctx?.signal.removeEventListener("abort", giveUp);
			clearInterval(timer);
		}
	}

	/** Notes at a place that is left which containers there are: it is used again only for the same ones. */
	async function noteLeft(place: DockerPlace, now: string | null) {
		if (now === null)
			throw new NeoError(
				"UNAVAILABLE",
				"neod could not read Docker's containers",
			);
		const { spot } = await spotOf(place);
		await child(
			{ action: "note", spot, containers: now },
			{ writable: spot.dir },
		);
	}

	async function switchTo(to: DockerPlace): Promise<void> {
		const from = await requirePlace();
		await requireStopped();
		if (from === to) return;
		const now = await containersNow();
		const at = await lookAt(to);
		const name = nameAt(to, at);
		if (!at[name]) throw new NeoError("CONFLICT", REFUSALS.missing);
		// a copy has no note until it is left; on the system disk it has a name of its own
		const justCopied = name === "fresh" || (to !== "system" && !at.note);
		if (!justCopied && !fits(at, now))
			throw new NeoError(
				"CONFLICT",
				"Docker's containers have changed since that copy was in use, so neod does not go back to it",
			);
		// a disk that can only be read keeps none: the store on it is then never used again, only deleted
		if (from === "system" || !(await deps.disk(from))?.readOnly)
			await noteLeft(from, now);
		await letGoOfStore();
		if (to === "system") {
			await script("back", at.fresh ? "new" : "old");
			await pointToSystem();
			return;
		}
		const { disk } = await spotOf(to);
		if (disk === null)
			throw new NeoError("UNAVAILABLE", REFUSALS["not-mounted"]);
		await pointTo(to, disk);
	}

	async function leave(): Promise<{ used: "old" | "empty" }> {
		await deps.hostBusy();
		const place = await requirePlace();
		if (place === "system")
			throw new NeoError(
				"CONFLICT",
				"Docker's images are on the system disk already",
			);
		const disk = await deps.disk(place);
		if (disk !== null && !disk.readOnly)
			throw new NeoError(
				"CONFLICT",
				"The disk with Docker's images is connected. Move them to the system disk instead: then nothing is lost.",
			);
		await stopDocker();
		await letGoOfStore();
		const look = await lookAt("system");
		const old = (look.old || look.store) && fits(look, await containersNow());
		if (old) await script("back", "old");
		// also what no start has set aside yet: Docker must not start on a copy that is older than its containers
		else await script("aside");
		await child(
			{ action: "cache-aside", dir: DOCKER_ROOT },
			{ writable: DOCKER_ROOT, timeoutMs: 10 * MINUTE },
		);
		await pointToSystem();
		return { used: old ? "old" : "empty" };
	}

	async function status(): Promise<DockerStoreStatus> {
		const { place, known } = await placeNow();
		const found = await looks(["system", ...DATA_SLOTS]);
		const system = found.get("system");
		const docker = await show("docker.service");
		const disk = place === "system" ? null : await deps.disk(place);
		const top = place === "system" ? undefined : await topAt(DOCKER_STORE);
		return {
			place,
			running: docker.ActiveState === "active",
			inPlace:
				place === "system" ||
				(disk !== null && top?.root === INSIDE && top.dev === disk.device),
			held: docker.UnitFileState === "masked-runtime",
			copies: [...found.values()]
				.filter((look) =>
					look.place === "system"
						? look.old || look.fresh
						: look.store && look.place !== place,
				)
				.map((look) => look.place),
			oldFits:
				place !== "system" &&
				system !== undefined &&
				(system.old || system.store) &&
				fits(system, await containersNow()),
			problem: await problemOf(place, known),
		};
	}

	const ok = { ok: true as const };
	return {
		unitNames: [],
		ops: {
			"docker.store.status": () => status(),
			async "docker.store.measure"({ place }) {
				const { spot } = await spotOf(place);
				const now = await requirePlace();
				const look = await lookAt(place);
				const name =
					place === "system" && now !== "system"
						? look.old
							? ("old" as const)
							: ("fresh" as const)
						: ("store" as const);
				const { bytes = 0 } = await child(
					{ action: "measure", side: { spot, name } },
					{ timeoutMs: 29 * MINUTE },
				);
				return { bytes };
			},
			async "docker.store.stop"() {
				await deps.hostBusy();
				await requireMovable();
				return alone([], async () => {
					try {
						await stopDocker();
					} catch (error) {
						await startDocker().catch(() => {});
						throw error;
					}
					return ok;
				});
			},
			async "docker.store.copy"({ place }, ctx) {
				const from = await requirePlace();
				return alone([...new Set([from, place])], async () => {
					await copy(place, ctx);
					return ok;
				});
			},
			async "docker.store.switch"({ place }) {
				const from = await requirePlace();
				return alone([...new Set([from, place])], async () => {
					await switchTo(place);
					return ok;
				});
			},
			"docker.store.start": () =>
				alone([], async () => {
					await startDocker();
					return ok;
				}),
			"docker.store.leave": () => alone([], leave),
			"docker.store.discard": () =>
				alone(
					[],
					async () => {
						await systemctl(["stop", `${STORE_WORK}-*`], 2 * MINUTE);
						if (await leftAtWork())
							throw new NeoError(
								"CONFLICT",
								"The copy of Docker's images could not be stopped",
							);
						for (const look of (
							await looks(["system", ...DATA_SLOTS])
						).values()) {
							if (!look.rest) continue;
							const { spot } = await spotOf(look.place);
							await child(
								{ action: "discard", spot },
								{ writable: spot.dir, timeoutMs: 50 * MINUTE },
							);
						}
						return ok;
					},
					true,
				),
			"docker.store.remove": ({ place }) =>
				alone([place], async () => {
					const now = await requirePlace();
					const look = await lookAt(place);
					const names =
						place === "system"
							? (["old", "fresh"] as const).filter((name) => look[name])
							: place !== now && look.store
								? (["store"] as const)
								: [];
					if (names.length === 0)
						throw new NeoError(
							"CONFLICT",
							place === now
								? "Docker uses the images on that disk"
								: "There is no old copy on that disk",
						);
					const { spot } = await spotOf(place);
					for (const name of names)
						await child(
							{ action: "remove", spot, name },
							{ writable: spot.dir, timeoutMs: 55 * MINUTE },
						);
					return ok;
				}),
		},
	};
}
