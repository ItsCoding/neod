import type {
	Machine,
	MachineOp,
	MachineState,
	PowerAction,
} from "@neo/shared";
import type { IconName } from "@/components/icons";
import type { StatusKind } from "@/components/ui/status-dot";
import { ago } from "@/lib/ago";
import { formatBytes, formatDateTime, formatTime } from "@/lib/format";

const MIB = 1024 * 1024;

/** The one byte formatter (`lib/format`, decimal units), kept under this name for the Machines files. */
export { formatBytes };

/** Memory in MiB as the list shows it: the byte count through the one formatter (a 4096 MiB machine reads "4.3 GB"). */
export function formatMemoryMiB(mib: number): string {
	return formatBytes(mib * MIB);
}

/**
 * A memory slider's readout: decimal GB with one decimal at every size, so neighbouring 0.25 GiB steps (0.27 GB apart) never
 * read the same ("16.0 GiB" and "16.25 GiB" are "17.2 GB" and "17.5 GB"; `formatBytes` would write both "17 GB").
 */
export function formatMemorySlider(gib: number): string {
	return `${String(Number(((gib * 1024 * MIB) / 1e9).toFixed(1)))} GB`;
}

/**
 * A size the server takes in GiB (disk sliders, `newSizeGiB`, `diskGiB`) as the owner reads it everywhere else:
 * the byte count through the one formatter (a 50 GiB disk reads "53.7 GB"). The value sent does not change.
 */
export function formatGiB(gib: number): string {
	return formatBytes(gib * 1024 * MIB);
}

/** Uptime since `startedAt` (UTC epoch ms), e.g. "just now", "42 min", "3 h 5 min", "2 d 4 h". Null when not started. */
export function formatUptime(
	startedAt: number | null,
	now: number,
): string | null {
	if (startedAt === null) return null;
	const minutes = Math.floor(Math.max(0, now - startedAt) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} h ${minutes % 60} min`;
	return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

const STATE_LABEL: Record<MachineState, string> = {
	running: "Running",
	paused: "Paused",
	stopped: "Stopped",
	stopping: "Stopping",
	crashed: "Crashed",
	suspended: "Suspended",
};

export const stateLabel = (state: MachineState) => STATE_LABEL[state];

const STATE_KIND: Record<MachineState, StatusKind> = {
	running: "running",
	paused: "warn",
	stopped: "stopped",
	stopping: "warn",
	crashed: "error",
	suspended: "warn",
};

export const stateKind = (state: MachineState): StatusKind => STATE_KIND[state];

const OP_LABEL: Record<MachineOp, string> = {
	start: "Starting",
	shutdown: "Shutting down",
	forceOff: "Forcing off",
	reboot: "Restarting",
	pause: "Pausing",
	resume: "Resuming",
	create: "Creating",
	delete: "Deleting",
	hardware: "Updating",
	disk: "Updating disk",
	cdrom: "Updating media",
	snapshot: "Snapshotting",
	revert: "Reverting",
	export: "Exporting",
	rename: "Renaming",
	backup: "Backing up",
	restore: "Restoring",
	move: "Moving",
};

/** The label of a running operation, shown instead of the power buttons. */
export const opLabel = (op: MachineOp) => OP_LABEL[op];

/** Clock time of a UTC epoch-ms instant in the host's time zone (`host.info.timeZone`), in the browser's locale: "14:05" or "14:05:09". */
export function formatClock(
	epochMs: number,
	timeZone?: string,
	seconds = false,
): string {
	return formatTime(epochMs, timeZone, seconds);
}

/** Date and clock time of a UTC epoch-ms instant in the host's time zone, in the browser's locale ("30 Oct 2026, 14:05"). */
export { formatDateTime };

/** The tile icon of a machine's guest family. */
const OS_ICON: Record<Machine["os"]["family"], IconName> = {
	windows: "monitor",
	linux: "terminal",
	other: "layers",
};

export const osIcon = (machine: Machine): IconName =>
	OS_ICON[machine.os.family];

/** Verb of each power action, for buttons and messages. */
export const powerVerb: Record<PowerAction, string> = {
	start: "Start",
	shutdown: "Shut down",
	forceOff: "Force off",
	reboot: "Restart",
	pause: "Pause",
	resume: "Resume",
};

/** "Ran 2 d ago" for a stopped machine; null when neo does not know when it stopped. */
export function formatRan(
	stoppedAt: number | null,
	now: number,
): string | null {
	return stoppedAt === null ? null : `Ran ${ago(stoppedAt, now)}`;
}
