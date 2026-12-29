import type { Container, Stack, StackOp, StackState } from "@neo/shared";
import type { StatusKind } from "@/components/ui/status-dot";
import { formatBytes, formatDateTime } from "@/lib/format";

/** The one byte formatter (`lib/format`, decimal units). */
export const formatSize = formatBytes;

/** Volume sizes: under 20 MB is shown as "< 20 MB" (the dummy's rule). */
export function formatVolumeSize(bytes: number | null): string {
	if (bytes === null) return "—";
	if (bytes < 20_000_000) return "< 20 MB";
	return formatBytes(bytes);
}

/** A moment in the host's time zone through the one date formatter (`lib/format`): "3 Oct 2026, 17:30". `now` is kept for the callers that pass it. */
export function formatWhen(
	epochMs: number,
	_now: number = Date.now(),
	timeZone?: string,
): string {
	return formatDateTime(epochMs, timeZone);
}

/** "4 d ago", "2 h ago", "just now" for list cells that only need the age. */
export function formatAgo(epochMs: number, now: number = Date.now()): string {
	const minutes = Math.floor(Math.max(0, now - epochMs) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} h ago`;
	return `${Math.floor(hours / 24)} d ago`;
}

/** Duration of a deploy: "38 s", "1 m 12 s". */
export function formatDuration(ms: number | null): string {
	if (ms === null) return "-";
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds} s`;
	return `${Math.floor(seconds / 60)} m ${seconds % 60} s`;
}

export const STATE_BADGE: Record<
	StackState,
	{ kind: StatusKind; label: string }
> = {
	running: { kind: "running", label: "Running" },
	partial: { kind: "warn", label: "Partly running" },
	stopped: { kind: "stopped", label: "Stopped" },
	crashloop: { kind: "error", label: "Crash loop" },
	starting: { kind: "info", label: "Starting" },
	stopping: { kind: "info", label: "Stopping" },
	updating: { kind: "info", label: "Deploying" },
	"waiting-nas": { kind: "warn", label: "Waiting for NAS" },
	"waiting-disk": { kind: "warn", label: "Waiting for a disk" },
};

/** How long something has lasted: "5 min", "2 h", "4 d"; empty under a minute. */
function lasted(since: number, now: number): string {
	const minutes = Math.floor(Math.max(0, now - since) / 60_000);
	if (minutes < 1) return "";
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

export function stateBadge(
	state: StackState,
	sleep?: Stack["sleep"],
	now: number = Date.now(),
): { kind: StatusKind; label: string; asleep?: boolean } {
	if (sleep?.state === "asleep") {
		if (sleep.failed) return { kind: "error", label: "Wake failed" };
		const age = lasted(sleep.since, now);
		return {
			kind: "stopped",
			label: age ? `Asleep · ${age}` : "Asleep",
			asleep: true,
		};
	}
	if (sleep?.state === "sleeping")
		return { kind: "info", label: "Going to sleep" };
	if (sleep?.state === "waking") return { kind: "info", label: "Waking…" };
	return STATE_BADGE[state];
}

/** What a stack that is busy with an operation reads instead of its state: the row's pending badge ("Stopping…"). */
export const BUSY_TEXT: Record<StackOp, string> = {
	deploy: "Deploying…",
	up: "Starting…",
	start: "Starting…",
	down: "Stopping…",
	stop: "Stopping…",
	restart: "Restarting…",
	rollback: "Rolling back…",
	delete: "Deleting…",
	pull: "Pulling…",
	backup: "Backing up…",
	restore: "Restoring…",
	pause: "Pausing…",
	unpause: "Resuming…",
	"data-move": "Moving its data…",
};

/** A stack on another box that cannot be asked now: what is shown of it is what it was. */
export const isAway = (stack: Pick<Stack, "offlineSince">) =>
	stack.offlineSince !== undefined;

/** A stack on another box whose last deploy was cut off there, and not done again since. */
export const isCutOff = (stack: Stack) =>
	stack.box !== undefined &&
	!isAway(stack) &&
	!stack.busy &&
	stack.lastDeploy?.result === "interrupted";

/** States the "Attention" filter and the alert card care about; nothing is known of a stack whose box is away. */
export const needsAttention = (stack: Stack) =>
	!isAway(stack) &&
	(stack.state === "crashloop" ||
		stack.state === "partial" ||
		stack.state === "waiting-nas" ||
		stack.state === "waiting-disk" ||
		stack.pendingApproval ||
		isCutOff(stack));

export function containerBadge(c: Container): {
	kind: StatusKind;
	label: string;
} {
	switch (c.state) {
		case "running":
			return { kind: "running", label: "Running" };
		case "restarting":
			return { kind: "error", label: "Restarting" };
		case "exited":
			return c.exitCode
				? { kind: "warn", label: `Exited (${c.exitCode})` }
				: { kind: "stopped", label: "Stopped" };
		case "paused":
			return { kind: "warn", label: "Paused" };
		case "created":
			return { kind: "info", label: "Created" };
		case "removing":
			return { kind: "info", label: "Removing" };
		case "dead":
			return { kind: "error", label: "Dead" };
	}
}

/** Containers the "Problems" filter shows: restarting, unhealthy, or exited with a non-zero code. */
export const isProblem = (c: Container) =>
	c.state === "restarting" ||
	c.health === "unhealthy" ||
	(c.state === "exited" && Boolean(c.exitCode));

/** Uptime text of a container: "2 m", "3 h 5 m", "4 d". */
export function formatUp(
	startedAt: number | null,
	now: number = Date.now(),
): string | null {
	if (startedAt === null) return null;
	const minutes = Math.floor(Math.max(0, now - startedAt) / 60_000);
	if (minutes < 1) return "<1 m";
	if (minutes < 60) return `${minutes} m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} h`;
	return `${Math.floor(hours / 24)} d`;
}

/** CPU as "<1%" under one percent. */
export const formatCpu = (percent: number | null) =>
	percent === null
		? "-"
		: percent < 1
			? "<1%"
			: `${Math.round(percent * 10) / 10}%`;

/** `cpuPercent` to the width a mini bar draws (the kit's bar maps 0-45 % onto its width). */
export const cpuBar = (percent: number) => Math.min(100, Math.max(0, percent));

export const stackHref = (name: string, tab?: string) =>
	`/docker/${encodeURIComponent(name)}${tab && tab !== "overview" ? `/${tab}` : ""}`;

/** An image project's page: `tab` is files (the default), builds or settings. */
export const imageProjectHref = (name: string, tab = "files") =>
	`/docker/images/${encodeURIComponent(name)}/${tab}`;

/** The logs of one container (stack or not). */
export const containerLogsHref = (id: string) =>
	`/docker/containers/${encodeURIComponent(id)}/logs`;

/** The lab address as text without the scheme (`jellyfin.lab.example.net`). */
export const hostOf = (url: string) => url.replace(/^https?:\/\//, "");

/** `/terminal/new` on the host with a start directory and a command (the terminal route's search parameters). */
export function terminalHref(opts: { cwd?: string; command?: string }): string {
	const search = new URLSearchParams({ target: "host" });
	if (opts.cwd) search.set("cwd", opts.cwd);
	if (opts.command) search.set("command", opts.command);
	return `/terminal/new?${search.toString()}`;
}

/** A stack's Deployments tab, with one entry's log open when `jobId` is given. */
export const deploymentsHref = (name: string, jobId?: string) =>
	`${stackHref(name, "deployments")}${jobId ? `/${encodeURIComponent(jobId)}` : ""}`;
