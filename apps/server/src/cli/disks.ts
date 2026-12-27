import type { HelperClient } from "@neo/host";
import {
	DataSlot,
	dataDiskUnit,
	escapeUnsafeNameChars,
	NeoError,
} from "@neo/shared";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { DataDisks } from "../disk/data-disks/service.js";
import { DataDiskStore } from "../disk/data-disks/store.js";
import { JobStore } from "../jobs/store.js";
import { EXIT } from "./exit.js";

// `neo disks list|repair|forget`: the data disks from the server's own shell, for when the panel cannot help (a restore on
// another system, a set up that was cut off). None of them writes to a disk.

export type DisksCommand =
	{ sub: "list" } | { sub: "repair" } | { sub: "forget"; slot: DataSlot };

export function parseDisks(
	sub: string | undefined,
	rest: string[],
): DisksCommand | null {
	if ((sub === "list" || sub === "repair") && rest.length === 0) return { sub };
	if (sub !== "forget" || rest.length !== 1) return null;
	const slot = DataSlot.safeParse(rest[0]);
	return slot.success ? { sub, slot: slot.data } : null;
}

export async function disksCommand(
	command: DisksCommand,
	deps: {
		db: Db;
		helper: HelperClient;
		out: (line: string) => void;
		err: (line: string) => void;
		now: () => number;
		actor: string;
	},
): Promise<number> {
	const { db, out, err } = deps;
	const jobs = new JobStore(db);
	const disks = new DataDisks({
		store: new DataDiskStore(db),
		helper: deps.helper,
		jobs: {
			activeParams: (kind) =>
				jobs
					.activeRows()
					.filter((row) => row.kind === kind)
					.map((row) => ({ id: row.id, params: row.params })),
			start: () =>
				Promise.reject(
					new NeoError("UNAVAILABLE", "Set up a disk in the panel"),
				),
		},
		clock: deps.now,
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
	const row = new DataDiskStore(db).get(command.slot);
	if (row) {
		await disks.forget(command.slot);
		const name = `${escapeUnsafeNameChars(row.name)} (${command.slot})`;
		out(
			row.finished
				? `neod forgot ${name}. The files on it are as they were.`
				: `neod took ${name} off the list. It was not set up to the end.`,
		);
	} else {
		const { leftovers, unreadable } = await disks.list();
		if (
			![...leftovers.map((l) => l.slot), ...unreadable].includes(command.slot)
		)
			throw new NeoError("NOT_FOUND", "There is no disk there");
		await disks.clear(command.slot);
		out(`neod took away what was left at ${command.slot}.`);
	}
	audit("disk.data.forget", command.slot);
	return EXIT.done;
}
