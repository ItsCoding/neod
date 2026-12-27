import type { HostDrivers } from "@neo/host";
import {
	type AttentionItem,
	DEFAULT_DESKTOP_PREFS,
	type DriveList,
	NeoError,
	type Regional,
	type SystemMoveEraseInput,
	SystemMoveErasePlan,
	utcDay,
} from "@neo/shared";
import { checkTypedName, deviceNameOf } from "./drive-actions.js";
import { listDrives } from "./drives.js";

// What neod tells about a move of the system to another disk (install/tools/system-move/) and the erase of the old disk afterwards.
// The facts come from the root helper (`disk.drives` carries `systemMove`, read from /etc/neo/system-move.json); the erase itself is the
// helper's `system-move.erase-old`, run by the job `system-move.erase`. The server's own part is small: Home's items, and the owner's side
// of the call: the device name typed by hand must be the one of the drive named, checked against a fresh list.

type Helper = HostDrivers["helper"];

/** Home's items for a move: a trial that is not finished, an old disk that may go, a record that cannot be read. */
export function systemMoveAttention(
	list: DriveList | null,
	regional: Regional = DEFAULT_DESKTOP_PREFS.regional,
): AttentionItem[] {
	const move = list?.systemMove;
	if (!move) return [];
	if (move.broken)
		return [
			{
				id: "system-move-broken",
				level: "error",
				title: "The record of the system move cannot be read",
				detail:
					"No internal drive can be changed until it is fixed (/etc/neo/system-move.json).",
				href: "/disk",
			},
		];
	if (move.role === "target" && move.state === "trial")
		return [
			{
				id: "system-move-finish",
				level: "warn",
				title: "Finish the move to the new system disk",
				detail:
					"Run sudo move.sh finish once the new disk has run well. Until then the old disk stays the way back.",
				href: "/disk",
			},
		];
	if (move.canErase)
		return [
			{
				id: "system-move-erase",
				level: "warn",
				title: "The old system disk can be erased",
				detail: `The way back ended${move.keepUntil === null ? "" : ` on ${utcDay(move.keepUntil, regional)}`}. Erase the old disk in Disk, Drives, then it can be used for something else.`,
				href: "/disk",
			},
		];
	return [];
}

export interface SystemMoveWatchDeps {
	helper: Helper;
	onError: (what: string, error: unknown) => void;
	/** Whether there is a record of a move at all; without one there is nothing to tell and the drives are left alone. Absent: always read. */
	hasRecord?: () => boolean;
	/** How often the drives are read for the items (default 10 minutes). */
	refreshMs?: number;
	/** How the owner writes dates. */
	regional?: () => Regional;
}

/** Keeps the items of `systemMoveAttention` current: reads the drives now and then, and when something asks for it. */
export class SystemMoveWatch {
	private items: AttentionItem[] = [];
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(private readonly deps: SystemMoveWatchDeps) {}

	attention(): AttentionItem[] {
		return this.items;
	}

	/** A failure keeps what was known. */
	async refresh(): Promise<void> {
		if (this.deps.hasRecord && !this.deps.hasRecord()) {
			this.items = [];
			return;
		}
		try {
			this.items = systemMoveAttention(
				await listDrives(this.deps.helper),
				this.deps.regional?.(),
			);
		} catch (error) {
			this.deps.onError("the system move for Home", error);
		}
	}

	start(): void {
		if (this.timer) return;
		void this.refresh();
		this.timer = setInterval(
			() => void this.refresh(),
			this.deps.refreshMs ?? 10 * 60_000,
		);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}
}

/** Which methods would be tried on the old disk, in this order (the helper reads everything again; nothing is changed). */
export async function erasePlan(
	helper: Helper,
	input: Pick<SystemMoveEraseInput, "driveId" | "serial" | "tableId">,
): Promise<SystemMoveErasePlan> {
	const answer = await helper.call("system-move.erase-plan", {
		driveId: input.driveId,
		serial: input.serial,
		tableId: input.tableId,
	});
	const parsed = SystemMoveErasePlan.safeParse(answer);
	if (!parsed.success)
		throw new NeoError("UNAVAILABLE", "The helper gave no readable plan");
	return parsed.data;
}

/**
 * The owner's side of the erase: the device name typed by hand must be the one of the drive in a fresh list, and the drive must be the
 * one the page looked at (layout digest). Judged before the sign-in confirmation is spent, so a typo does not use it up. The helper
 * checks the record, the date and the identity again as root.
 */
export async function checkEraseInput(
	helper: Helper,
	input: SystemMoveEraseInput,
): Promise<void> {
	// The old system disk has its own dialog: it asks for the device name, and the sign-in confirmation after it.
	await checkTypedName(
		helper,
		input.driveId,
		input.confirm,
		input.expect,
		(drive) => deviceNameOf(drive.path),
	);
}
