import type { DockerDriver, HelperClient, VmDriver } from "@neo/host";
import {
	DataSlot,
	DriveDevicePath,
	dataDiskOpenUnit,
	dataDiskPath,
	dataDiskUnit,
	escapeUnsafeNameChars,
	NeoError,
} from "@neo/shared";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { headerShare } from "../disk/data-disks/header-copy.js";
import { DataDisks } from "../disk/data-disks/service.js";
import { DataDiskStore } from "../disk/data-disks/store.js";
import { DISK_KEYS_DIR } from "../helper/disk-key-child.js";
import { JobStore } from "../jobs/store.js";
import {
	diskWorkOf,
	MachinePlaces,
	UNSEEN_MACHINES,
} from "../machines/places.js";
import { appsOnDisk } from "../stacks/data/disk-use.js";
import { fitsText } from "./disk-keys.js";
import { EXIT } from "./exit.js";

// `neo disks list|repair|forget`: the data disks from the server's own shell, for when the panel cannot help (a restore on
// another system, a set up that was cut off). None of them writes to a disk.

export type DisksCommand =
	| { sub: "list" }
	| { sub: "repair" }
	| { sub: "header-backup"; slot: DataSlot }
	/** `yes`: also when something that is off has its data there. */
	| { sub: "forget"; slot: DataSlot; yes: boolean }
	/** Before and after `use-again` (cli/disk-keys.ts), as the service user: may the disk go there, and connect it. */
	| { sub: "fits"; slot: DataSlot; partition: string }
	| { sub: "connect"; slot: DataSlot; partition: string };

export function parseDisks(
	sub: string | undefined,
	rest: string[],
): DisksCommand | null {
	if ((sub === "list" || sub === "repair") && rest.length === 0) return { sub };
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
		out: (line: string) => void;
		err: (line: string) => void;
		now: () => number;
		actor: string;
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
	const places = new MachinePlaces({
		driver: deps.vm,
		helper: deps.helper,
		disks: () => undefined,
		work: () => diskWorkOf({ activeParams }),
		onError: () => {},
	});
	disks.registerUser({
		// where libvirt does not answer, nothing runs that neod could name: `--yes` still gets the disk off
		usedBy: async (slot) =>
			(await places.usedBy(slot)).filter((name) => name !== UNSEEN_MACHINES),
		keptOn: (slot) => places.keptOn(slot),
	});
	disks.registerUser(appsOnDisk(db, deps.docker));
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
