import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DockerDriver, HelperClient, VmDriver } from "@neo/host";
import {
	DataSlot,
	DOCKER_STORE_PROBLEMS,
	DockerPlace,
	DriveDevicePath,
	dataDiskOpenUnit,
	dataDiskPath,
	dataDiskUnit,
	dockerStorePath,
	escapeUnsafeNameChars,
	NeoError,
	StackId,
} from "@neo/shared";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { stack } from "../db/schema.js";
import { dropDisk } from "../disk/data-disks/drop.js";
import { headerShare } from "../disk/data-disks/header-copy.js";
import { DataDisks } from "../disk/data-disks/service.js";
import { DataDiskStore } from "../disk/data-disks/store.js";
import { DockerStoreNotes } from "../disk/docker-store/notes.js";
import { SHELL_WAITS_MS } from "../disk/docker-store/service.js";
import { DISK_KEYS_DIR } from "../helper/disk-key-child.js";
import { JobStore } from "../jobs/store.js";
import {
	diskWorkOf,
	MachinePlaces,
	UNSEEN_MACHINES,
} from "../machines/places.js";
import { readDropSettings } from "../settings/drop.js";
import { appsOnDisk } from "../stacks/data/disk-use.js";
import { pieceName } from "../stacks/data/items.js";
import { StackDataStore } from "../stacks/data/store.js";
import { fitsText } from "./disk-keys.js";
import { EXIT } from "./exit.js";

// `neo disks list|repair|forget|docker`: the data disks from the server's own shell, for when the panel cannot help (a restore on
// another system, a set up that was cut off). None of them writes to a disk.

export type DisksCommand =
	| { sub: "list" }
	| { sub: "repair" }
	| { sub: "header-backup"; slot: DataSlot }
	/** `yes`: also when something that is off has its data there. */
	| { sub: "forget"; slot: DataSlot; yes: boolean }
	/** Where Docker's images are, and with a place: to that disk. `yes`: every app may stop for it. */
	| { sub: "docker"; to: DockerPlace | null; yes: boolean }
	/** Before and after `use-again` (cli/disk-keys.ts), as the service user: may the disk go there, and connect it. */
	| { sub: "fits"; slot: DataSlot; partition: string }
	| { sub: "connect"; slot: DataSlot; partition: string };

export function parseDisks(
	sub: string | undefined,
	rest: string[],
): DisksCommand | null {
	if ((sub === "list" || sub === "repair") && rest.length === 0) return { sub };
	if (sub === "docker") {
		if (rest.length === 0) return { sub, to: null, yes: false };
		const to = DockerPlace.safeParse(rest[0]);
		const yes = rest[1] === "--yes";
		return to.success && rest.length === (yes ? 2 : 1)
			? { sub, to: to.data, yes }
			: null;
	}
	const slot = DataSlot.safeParse(rest[0]);
	if ((sub === "fits" || sub === "connect") && rest.length === 2) {
		const partition = DriveDevicePath.safeParse(rest[1]);
		return slot.success && partition.success
			? { sub, slot: slot.data, partition: partition.data }
			: null;
	}
	if (!slot.success) return null;
	if (sub === "forget") {
		const yes = rest[1] === "--yes";
		return rest.length === (yes ? 2 : 1) ? { sub, slot: slot.data, yes } : null;
	}
	return sub === "header-backup" && rest.length === 1
		? { sub, slot: slot.data }
		: null;
}

export async function disksCommand(
	command: DisksCommand,
	deps: {
		db: Db;
		helper: HelperClient;
		/** The machines of this server, asked before a disk is forgotten. */
		vm: VmDriver;
		/** The apps of this server, asked before a disk is forgotten. */
		docker: Pick<DockerDriver, "containers">;
		/** Where neod keeps the files each app was deployed with. */
		stacksState: string;
		out: (line: string) => void;
		err: (line: string) => void;
		now: () => number;
		actor: string;
		/** Between two looks for neod's answer (`docker <place>`). */
		wait?: () => Promise<void>;
	},
): Promise<number> {
	const { db, out, err } = deps;
	const jobs = new JobStore(db);
	const activeParams = (kind: string) =>
		jobs
			.activeRows()
			.filter((row) => row.kind === kind)
			.map((row) => ({ id: row.id, params: row.params }));
	const disks = new DataDisks({
		store: new DataDiskStore(db),
		helper: deps.helper,
		jobs: {
			activeParams,
			start: () =>
				Promise.reject(
					new NeoError("UNAVAILABLE", "Set up a disk in the panel"),
				),
		},
		clock: deps.now,
		headerShare: () => headerShare(db),
		log: out,
		onError: (what, error) =>
			err(`${what}: ${error instanceof Error ? error.message : "failed"}`),
	});
	const audit = (action: string, target: string) =>
		writeAudit(db, deps.now(), { actor: deps.actor, action, target });

	if (command.sub === "list") {
		const list = await disks.list();
		for (const d of list.disks)
			out(
				`${d.slot}\t${d.path}\t${d.state}\t${escapeUnsafeNameChars(d.name)}${
					d.state === "not-finished"
						? ` (set it up again in the panel, or sudo neo disks forget ${d.slot})`
						: d.locked && d.state === "failed"
							? ` (encrypted and not opened: sudo systemctl status ${dataDiskOpenUnit(d.slot)} says why)`
							: ""
				}`,
			);
		for (const { slot, takeBack } of list.leftovers)
			out(
				`${slot}\tneod has no record of the disk here (${
					takeBack ? "sudo neo disks repair takes it back, " : ""
				}sudo neo disks forget ${slot} takes it off)`,
			);
		for (const slot of list.unreadable)
			out(
				`${slot}\tneod cannot read the unit here (sudo rm /etc/systemd/system/${dataDiskUnit(slot)}, then sudo systemctl daemon-reload)`,
			);
		if (
			list.disks.length + list.leftovers.length + list.unreadable.length ===
			0
		)
			out("No data disks.");
		return EXIT.done;
	}
	if (command.sub === "repair") {
		const answers = await disks.repair();
		for (const a of answers) {
			out(
				`${a.slot}\t${escapeUnsafeNameChars(a.name)}\t${
					a.takenBack
						? "taken back into the list"
						: !a.done
							? "could not be set up"
							: a.connected
								? "set up again"
								: "set up again, not connected"
				}`,
			);
			if (a.done)
				audit(a.takenBack ? "disk.data.adopt" : "disk.data.repair", a.slot);
		}
		if (answers.length === 0) out("Every disk is set up in this system.");
		return answers.every((a) => a.done) ? EXIT.done : EXIT.failed;
	}
	if (command.sub === "header-backup") {
		if (!(await disks.backUpHeader(command.slot))) return EXIT.failed;
		out("A copy of the disk's header is on the backup share.");
		return EXIT.done;
	}
	if (command.sub === "fits") {
		out(fitsText(await disks.mayUseAgain(command.slot, command.partition)));
		return EXIT.done;
	}
	if (command.sub === "connect") {
		const name = await disks.useAgain(command.slot, command.partition);
		out(
			`${escapeUnsafeNameChars(name)} is connected at ${dataDiskPath(command.slot)}. The files on it are as they were.`,
		);
		audit("disk.data.use-again", command.slot);
		return EXIT.done;
	}
	if (command.sub === "docker") return dockerCommand(command, deps, audit);
	const places = new MachinePlaces({
		driver: deps.vm,
		helper: deps.helper,
		disks: () => undefined,
		work: () => diskWorkOf({ activeParams }),
		onError: () => {},
	});
	disks.registerUser({
		kind: "machine",
		// where libvirt does not answer, nothing runs that neod could name: `--yes` still gets the disk off
		usedBy: async (slot) =>
			(await places.usedBy(slot)).filter((name) => name !== UNSEEN_MACHINES),
		keptOn: (slot) => places.keptOn(slot),
	});
	const apps = appsOnDisk(db, deps.docker);
	disks.registerUser({
		kind: "app",
		...apps,
		keptOn: async (slot) => [
			...new Set([
				...(await apps.keptOn(slot)),
				...(await appsWithFoldersOn(db, deps, slot)),
			]),
		],
		copiesOn: async (slot) =>
			new StackDataStore(db)
				.olds()
				.filter((old) => old.place === slot)
				.map((old) => `an old copy of ${pieceName(old)} of ${old.stackName}`),
	});
	let store: DockerPlace | undefined;
	const dockerOn = async (slot: DataSlot) => {
		store ??= (await deps.helper.call("docker.store.status", {})).place;
		return store === slot ? ["Docker's images"] : [];
	};
	disks.registerUser({ kind: "docker", usedBy: dockerOn, keptOn: dockerOn });
	const { target } = readDropSettings(db);
	disks.registerUser({
		kind: "drop",
		// `--yes` gets a broken disk off: Drop then waits for another place
		usedBy: async () => [],
		keptOn: async (slot) =>
			target.kind === "disk" &&
			target.disk === slot &&
			dropDisk(target, disks) !== null
				? ["Drop"]
				: [],
	});
	const row = new DataDiskStore(db).get(command.slot);
	if (row) {
		await disks.forget(command.slot, { leave: command.yes });
		const name = `${escapeUnsafeNameChars(row.name)} (${command.slot})`;
		out(
			row.finished
				? `neod forgot ${name}. The files on it are as they were.`
				: `neod took ${name} off the list. It was not set up to the end.`,
		);
		if (row.encrypted)
			out(
				`It is encrypted. Its keys stay in ${DISK_KEYS_DIR} until you remove them: without them only its recovery key opens it (sudo neo disks recovery-key ${command.slot} shows it). To connect it again with its files: sudo neo disks use-again ${command.slot} <partition>`,
			);
	} else {
		const { leftovers, unreadable } = await disks.list();
		if (
			![...leftovers.map((l) => l.slot), ...unreadable].includes(command.slot)
		)
			throw new NeoError("NOT_FOUND", "There is no disk there");
		await disks.clear(command.slot, { leave: command.yes });
		out(`neod took away what was left at ${command.slot}.`);
	}
	audit("disk.data.forget", command.slot);
	return EXIT.done;
}

/**
 * The apps that have a folder of the owner's own on the disk, also those that are off: by the file each was deployed with, and by the
 * containers that are left of it. What cannot be read names nothing.
 */
async function appsWithFoldersOn(
	db: Db,
	{
		docker,
		stacksState,
	}: { docker: Pick<DockerDriver, "containers">; stacksState: string },
	slot: DataSlot,
): Promise<string[]> {
	const root = dataDiskPath(slot);
	const isThere = (path: unknown): boolean =>
		typeof path === "string" && (path === root || path.startsWith(`${root}/`));
	const names = db
		.select({ id: stack.id, name: stack.name, box: stack.box })
		.from(stack)
		.all()
		.filter(({ id, box }) => {
			// an app of another box has nothing on a disk of this server
			if (box !== "local" || !StackId.safeParse(id).success) return false;
			try {
				const model = JSON.parse(
					readFileSync(join(stacksState, id, "frozen.json"), "utf8"),
				) as {
					services?: Record<string, { volumes?: unknown } | null>;
					volumes?: Record<
						string,
						{ driver_opts?: { device?: unknown } | null } | null
					>;
				};
				return (
					Object.values(model.services ?? {}).some(
						(s) =>
							Array.isArray(s?.volumes) &&
							s.volumes.some((v) => v?.type === "bind" && isThere(v.source)),
					) ||
					Object.values(model.volumes ?? {}).some((v) =>
						isThere(v?.driver_opts?.device),
					)
				);
			} catch {
				return false;
			}
		})
		.map(({ name }) => `stack ${name}`);
	const left = (await docker.containers({ all: true }).catch(() => []))
		.filter((c) => c.mounts?.some((m) => isThere(m.source)))
		.map((c) => (c.project ? `stack ${c.project}` : c.name));
	return [...names, ...left];
}

/** neod itself does the work (it has the jobs and knows the stacks): this asks it, and says what it answered. */
async function dockerCommand(
	{ to, yes }: { to: DockerPlace | null; yes: boolean },
	deps: {
		db: Db;
		helper: HelperClient;
		out: (line: string) => void;
		err: (line: string) => void;
		now: () => number;
		wait?: () => Promise<void>;
	},
	audit: (action: string, target: string) => void,
): Promise<number> {
	const { out, err, now } = deps;
	const status = await deps.helper.call("docker.store.status", {});
	if (to === null) {
		out(
			`Docker's images\t${dockerStorePath(status.place)}\t${
				status.running
					? "Docker runs"
					: status.inPlace
						? "Docker does not run"
						: "the disk is not connected, so Docker does not run (sudo neo disks docker system goes back without it)"
			}`,
		);
		for (const place of status.copies)
			out(
				`old copy\t${place}\tnot used (delete it in the panel, Disk > Drives)`,
			);
		if (status.problem) out(DOCKER_STORE_PROBLEMS[status.problem]);
		return EXIT.done;
	}
	if (!yes) {
		err(
			status.inPlace
				? "Every app stops while Docker's images are copied, which can take hours. To start: the same command with --yes"
				: status.oldFits
					? "Docker starts with the copy on the system disk from before the move. To do it: the same command with --yes"
					: "Docker starts with no images on the system disk. neod makes the apps of its stacks again and fetches their images. Lost are images built on this server, containers made by hand, and files an app wrote outside its volumes. To do it: the same command with --yes",
		);
		return EXIT.usage;
	}
	const notes = new DockerStoreNotes(deps.db, now);
	const at = now();
	notes.change({ wanted: { to, at, answer: null } });
	audit("disk.docker.move", to);
	const wait =
		deps.wait ?? (() => new Promise<void>((done) => setTimeout(done, 1000)));
	out("Asking neod ...");
	for (let n = 0; n < SHELL_WAITS_MS / 1000; n++) {
		const answer = notes.read().wanted?.answer;
		if (answer) {
			notes.change({ wanted: null });
			(answer.ok ? out : err)(answer.said);
			return answer.ok ? EXIT.done : EXIT.failed;
		}
		await wait();
	}
	notes.change({ wanted: null });
	err("neod did not answer. Is it running? sudo systemctl status neo");
	return EXIT.failed;
}
