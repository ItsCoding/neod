import {
	type NeoUpdateBlocked,
	type NeoUpdateCheck,
	type NeoUpdateRun,
	type NeoUpdateState,
	PROJECT,
	type ReleaseChannel,
	type UpdateChannel,
} from "@neo/shared";

// The words of Settings > Updates > neod that more than one piece of the card uses, and the logic that turns the server's state into
// what the card says (kept apart from the components so it is tested without a renderer).

export const UPDATE_CHANNELS: readonly UpdateChannel[] = [
	"release",
	"beta",
	"nightly",
];

export const CHANNEL_NAME: Record<ReleaseChannel, string> = {
	release: "Release",
	beta: "Beta",
	nightly: "Nightly",
	local: "Local",
};

export const CHANNEL_LINE: Record<UpdateChannel, string> = {
	release: "Tested releases",
	beta: "Release candidates and betas, and releases",
	nightly: "A build of every day's changes, and everything above",
};

/** 0 is the most stable. Moving to a higher number takes builds that are less tested. */
const LEVEL: Record<UpdateChannel, number> = {
	release: 0,
	beta: 1,
	nightly: 2,
};

export const isLessStable = (from: UpdateChannel, to: UpdateChannel): boolean =>
	LEVEL[to] > LEVEL[from];

export const isMoreStable = (from: UpdateChannel, to: UpdateChannel): boolean =>
	LEVEL[to] < LEVEL[from];

/** Who signed a build, in words, from the key id the server checked. */
export function signedByLine(channel: ReleaseChannel, keyId: string): string {
	if (channel === "nightly") return `Signed with the nightly key (${keyId})`;
	if (channel === "local") return `Signed on the owner's machine (${keyId})`;
	return `Signed with neod's release key (${keyId})`;
}

/** "Checked 14 minutes ago": how long ago the feed was looked at. */
export function checkedAgo(at: number, now: number): string {
	const minutes = Math.floor(Math.max(0, now - at) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
	const days = Math.floor(hours / 24);
	return `${days} day${days === 1 ? "" : "s"} ago`;
}

/** The line under the version: when the feed was last looked at and where the builds come from. */
export function checkedLine(check: NeoUpdateCheck | null, now: number): string {
	const source = `Signed builds from GitHub (${PROJECT.repo})`;
	return check
		? `Checked ${checkedAgo(check.checkedAt, now)} · ${source}`
		: `Not checked yet · ${source}`;
}

/** The channel a version number belongs to, for a version the card only has as text (the running one). */
export function channelOfVersion(version: string): ReleaseChannel {
	if (/-nightly\./.test(version)) return "nightly";
	if (/-(alpha|beta|rc)\./.test(version)) return "beta";
	if (/^\d+\.\d+\.\d+$/.test(version)) return "release";
	return "local";
}

/** "Release", "Beta" or "Nightly" for the running version; a build from a checkout is "Local". */
export const runningChannelName = (version: string): string =>
	CHANNEL_NAME[channelOfVersion(version)];

/** What a blocked look at the feed says, in plain words. Nothing here ever offers to install the build anyway. */
export function blockedText(
	check: NeoUpdateCheck,
	running: string,
): { title: string; text: string; docs: boolean } | null {
	const newest = check.latestSeen?.version ?? "the newest build";
	const blocked: NeoUpdateBlocked | undefined = check.blocked;
	switch (blocked) {
		case "unknown-key":
			return {
				title: `${newest} is signed with a key this host does not know`,
				text: "Nothing was downloaded and it cannot be installed here.",
				docs: true,
			};
		case "signature-invalid":
			return {
				title: `${newest} was refused: its signature does not match`,
				text: "It is not signed by a key this host trusts for it. Nothing was downloaded and it cannot be installed.",
				docs: false,
			};
		case "no-key":
			return {
				title: "This host has no release key",
				text: "Without it no build can be checked, so nothing is downloaded. Installing neod again from a release brings the key.",
				docs: true,
			};
		case "min-from":
			return {
				title: `${newest} cannot be installed over ${running}`,
				text: "It needs a newer release on this host first, and no build in between is on offer.",
				docs: false,
			};
		case "migrations":
			return {
				title: `${newest} cannot be installed over ${running}`,
				text: "It has fewer database migrations than this host's database. Migrations only go forward.",
				docs: false,
			};
		case "two-steps":
			return {
				title: `${newest} needs two steps`,
				text: `Install the build offered below first. ${newest} can follow after it, on the next look.`,
				docs: false,
			};
		default:
			return null;
	}
}

/** "You run <v>. The <channel> channel's newest is <w>; …" for a host that moved to a more stable channel. */
export function behindText(
	running: string,
	behind: NonNullable<NeoUpdateCheck["behind"]>,
): string {
	const channel = CHANNEL_NAME[behind.channel];
	return `You run ${running}. The ${channel} channel's newest is ${behind.newest}; neod stays on this version until ${channel} has a newer one, because database migrations only go forward.`;
}

// ---- the steps of a run ----

export type StepId =
	"download" | "check" | "copy" | "root" | "install" | "restart" | "health";

export const STEP_LABEL: Record<StepId, string> = {
	download: "Download",
	check: "Check the signature and the file",
	copy: "Safety copy of the database",
	root: "Check as root",
	install: "Install",
	restart: "Restart neod",
	health: "Wait until neod is healthy",
};

export const STEP_ORDER: readonly StepId[] = [
	"download",
	"check",
	"copy",
	"root",
	"install",
	"restart",
	"health",
];

export type StepStatus = "done" | "active" | "todo";

/**
 * Which step an update is in. The server keeps no step name: the step follows from what it does show. The file arrives
 * (`upload` in progress), is checked (`pending` appears), the database is copied (`dbCopy` is set on the run), the helper checks
 * it as root and starts the installer (`state` turns `running`); neod then goes away while it restarts (`restarted`: the page
 * saw it not answering) and is healthy when the run ends.
 */
export function activeStep(input: {
	run: NeoUpdateRun;
	state: Pick<NeoUpdateState, "pending" | "upload">;
	restarted: boolean;
	reconnecting: boolean;
}): StepId {
	const { run, state } = input;
	if (run.state === "running") {
		if (input.reconnecting) return "restart";
		return input.restarted ? "health" : "install";
	}
	if (run.dbCopy !== null) return "root";
	if (state.pending !== null) return "copy";
	const upload = state.upload;
	if (
		upload &&
		upload.receivedBytes >= upload.sizeBytes &&
		upload.sizeBytes > 0
	)
		return "check";
	return run.source === "feed" ? "download" : "copy";
}

export function stepStatuses(active: StepId): Record<StepId, StepStatus> {
	const at = STEP_ORDER.indexOf(active);
	const out = {} as Record<StepId, StepStatus>;
	STEP_ORDER.forEach((id, index) => {
		out[id] = index < at ? "done" : index === at ? "active" : "todo";
	});
	return out;
}

/** The newest run, in words, for the card that shows how it ended. */
export function whatRun(run: NeoUpdateRun): string {
	return run.kind === "update"
		? `Update to ${run.toVersion}`
		: `Rollback to ${run.toVersion}`;
}

/**
 * Whether the undo of this update put the database copy back. `run.sh` does that only when the new release had other migrations
 * than the one that ran (`with-db`); with the same migrations it leaves the database as it is (`no-db`).
 */
export function databaseWasPutBack(run: NeoUpdateRun): boolean {
	return run.fromMigrations !== run.toMigrations;
}

/** What happened to the data when an update was undone, in words. */
export function undoneDataText(run: NeoUpdateRun): string {
	return databaseWasPutBack(run)
		? "The database from before the update was put back, so what neod saved since the update started is gone."
		: "The database was not changed, so what neod saved since the update started is still there.";
}
