import { z } from "zod";
import { BoxId } from "./ids.js";
import type { JobKind } from "./jobs.js";
import { OpsServiceId } from "./ops.js";
import { EpochMs } from "./terminal.js";

// Settings > Power & services, between the server and the page: what a restart or a switch-off would do, the run that does it, and the
// services with their states. The sentences are written by the server: it knows the network, the box and the encryption, and a page of
// an older release must not leave a warning out.

export const HostPowerAction = z.enum(["reboot", "poweroff"]);
export type HostPowerAction = z.infer<typeof HostPowerAction>;

/**
 * What the owner has to tick, each time anew. `at-host`: someone can press the power button there. `password`: the password of the
 * system disk is at hand. `unlock-at-host`: someone can type it there. `keyboard`: the owner can get to the server with a keyboard.
 */
export const PowerAck = z.enum([
	"at-host",
	"password",
	"unlock-at-host",
	"keyboard",
]);
export type PowerAck = z.infer<typeof PowerAck>;

export const PowerImpactInput = z.strictObject({
	box: BoxId,
	action: HostPowerAction,
});
export const PowerStartInput = z.strictObject({
	box: BoxId,
	action: HostPowerAction,
	/** The name the page shows for this computer. Never stored, never logged. */
	confirmName: z.string().max(200),
	acks: z.array(PowerAck).max(10).default([]),
});
export type PowerStartInput = z.infer<typeof PowerStartInput>;

/** What a kind of job is called in a sentence. Every kind is here, or the build fails. */
export const JOB_WORDS: Record<JobKind, string> = {
	"app.archive": "Archiving an app",
	"autoupdate.run": "Auto-update",
	"backup.maintain": "Tidying up the backups",
	"catalog.folder": "Reading an app catalogue",
	"catalog.refresh": "Refreshing the app catalogue",
	"changelog.run": "Reading the change logs",
	"disk.attach": "Connecting a data disk",
	"disk.export": "Exporting a disk",
	"disk.scan": "Measuring the disk",
	"docker.images-move": "Moving Docker's images",
	"dump.restore": "Restoring a database",
	"files.restore": "Restoring files",
	"folder.backup": "Backup of a folder",
	"folder.restore": "Restoring a folder",
	"geoip.update": "Updating the country list",
	"icloud.folder": "Looking at the iCloud folder",
	"icloud.move": "Moving the iCloud backup",
	"icloud.sync": "Backup of iCloud",
	"icloud.test": "Testing the iCloud sign-in",
	"image.build": "Building an image",
	"image.from-disk": "Making an image of a machine's disk",
	"image.pull": "Downloading an image",
	"image.update": "Downloading newer images",
	"iso.download": "Downloading an ISO",
	"iso.upload": "Storing an ISO",
	"machine.create": "Creating a machine",
	"machine.disk-move": "Moving a machine's disk",
	"machine.move": "Moving a machine",
	"machine.moveback": "Moving a machine back",
	"maintenance.vm.upgrade": "Updating a machine",
	"media.scan": "Looking through the media",
	"media.tidy": "Tidying up the media",
	"media.tv-version": "Making a version for the TV",
	"memory.move": "Moving Memory",
	"neo.backup": "Backup of neod",
	"neo.restore": "Restoring neod",
	"preboot.refresh": "Rebuilding the unlock environment",
	"server.backup": "Backup of a server",
	"server.restore": "Restoring a server",
	"stack.action": "Working on an app",
	"stack.apply": "Applying Docker's settings",
	"stack.data-delete": "Deleting an app's old data",
	"stack.data-move": "Moving an app's data",
	"stack.delete": "Deleting an app",
	"stack.deploy": "Deploying an app",
	"system-move.erase": "Erasing the old system disk",
	"takeout.apply": "Sorting a Google Takeout",
	"takeout.audit": "Checking a Google Takeout",
	"takeout.close": "Closing a Google Takeout",
	"takeout.duplicates": "Looking for duplicates",
	"takeout.folder": "Looking at the Takeout folder",
	"takeout.import": "Importing a Google Takeout",
	"takeout.move": "Moving a Google Takeout",
	"takeout.plan": "Planning a Google Takeout",
	"takeout.survey": "Reading a Google Takeout",
	"takeout.undo": "Taking back a Google Takeout",
	"vm.backup": "Backup of a machine",
	"vm.backup.folder": "Looking at a machine's backups",
	"vm.backup.prune": "Deleting old backups of machines",
	"vm.backup.verify": "Checking a machine's backup",
	"vm.export.remove": "Deleting an exported machine",
	"vm.restore": "Restoring a machine",
	"volume.backup": "Backup of a volume",
	"volume.restore": "Restoring a volume",
	"vuln.db.update": "Updating the list of known holes",
	"vuln.image.check": "Checking an image",
	"vuln.scan": "Looking for known holes",
};

export const jobWords = (kind: string): string =>
	Object.hasOwn(JOB_WORDS, kind) ? JOB_WORDS[kind as JobKind] : "A job";

/** A sentence and how much it matters. */
export const PowerNote = z.strictObject({
	tone: z.enum(["info", "warn", "danger"]),
	/** Only what must not be read past has one. */
	title: z.string().max(200).optional(),
	text: z.string().max(800),
});
export type PowerNote = z.infer<typeof PowerNote>;

export const PowerJob = z.strictObject({
	/** `jobWords`, and what it works on where this network may see that. */
	text: z.string().max(400),
	percent: z.number().min(0).max(100).nullable(),
});
export type PowerJob = z.infer<typeof PowerJob>;

const Names = z.strictObject({
	count: z.number().int().nonnegative(),
	/** Null where this network does not see the app they belong to. */
	names: z.array(z.string().max(200)).max(1000).nullable(),
});

export const PowerPhase = z.enum(["jobs", "machines", "host", "back"]);
export type PowerPhase = z.infer<typeof PowerPhase>;

export const PowerRun = z.strictObject({
	id: z.uuid(),
	box: BoxId,
	name: z.string().max(200),
	action: HostPowerAction,
	/** The phase it is in, or ended in: backups end, machines stop, the host is told, a box comes back. */
	phase: PowerPhase,
	/** `unknown`: the connection was lost in the moment the box was told. */
	state: z.enum(["running", "done", "failed", "cancelled", "unknown"]),
	startedAt: EpochMs,
	endedAt: EpochMs.nullable(),
	/** What happens now, or why it ended. */
	text: z.string().max(800),
	/** The machines this run switched off and has not started again. */
	stopped: Names,
	canCancel: z.boolean(),
	/** Takes the power from the machines that are still on. */
	canForce: z.boolean(),
	canStartAgain: z.boolean(),
});
export type PowerRun = z.infer<typeof PowerRun>;

export const PowerImpact = z.strictObject({
	box: BoxId,
	/** What has to be typed. */
	name: z.string().max(200),
	action: HostPowerAction,
	network: z.enum(["lan", "tailscale", "internet"]),
	remote: z.boolean(),
	/**
	 * One sentence for the dialog: the address is one of the home network, so neod takes the owner to be at home, which a VPN or a
	 * subnet router can make wrong. Null when they are connected from elsewhere.
	 */
	assumed: z.string().max(500).nullable(),
	/** Where the owner is, what the disk's password means, and whatever else has to be known, the first thing first. */
	notes: z.array(PowerNote).max(20),
	/** What has to be ticked. */
	needs: z.array(z.strictObject({ ack: PowerAck, text: z.string().max(300) })),
	/** Why it is not possible now, all of it. */
	blockers: z
		.array(
			z.strictObject({
				text: z.string().max(800),
				href: z.string().max(200).nullable(),
			}),
		)
		.max(100),
	machines: Names,
	/** Null: not known. */
	containers: z.number().int().nonnegative().nullable(),
	terminals: z.number().int().nonnegative().nullable(),
	/** Ended cleanly first; they run again another time. */
	stopFirst: z.array(PowerJob).max(200),
	/** End with the host. */
	cut: z.array(PowerJob).max(200),
	/**
	 * This server waits for the password of its system disk at its next start: the panel's name on https, where the unlock page answers in
	 * the home network, and the Tailscale device it answers on. Null: it does not wait, or it is another computer.
	 */
	unlock: z
		.strictObject({
			page: z.string().max(300).nullable(),
			node: z.string().max(100).nullable(),
		})
		.nullable(),
});
export type PowerImpact = z.infer<typeof PowerImpact>;

export const PowerStatus = z.strictObject({
	/** The run that is going, else the last one of this start of neod. */
	run: PowerRun.nullable(),
	/** Boxes the owner restarted or switched off and that have not answered since. */
	expected: z.array(
		z.strictObject({ box: BoxId, action: HostPowerAction, at: EpochMs }),
	),
});
export type PowerStatus = z.infer<typeof PowerStatus>;

// ---- services ----

export const OpsServiceState = z.enum([
	"healthy",
	"degraded",
	"down",
	"restarting",
	"off",
	"unknown",
]);
export type OpsServiceState = z.infer<typeof OpsServiceState>;

export const OpsRestart = z.strictObject({
	id: z.uuid(),
	box: BoxId,
	service: OpsServiceId,
	requestedAt: EpochMs,
	state: z.enum(["requested", "done", "failed"]),
	finishedAt: EpochMs.nullable(),
	/** Why it failed. */
	message: z.string().max(500).nullable(),
});
export type OpsRestart = z.infer<typeof OpsRestart>;

export const OpsServiceView = z.strictObject({
	id: OpsServiceId,
	label: z.string(),
	hint: z.string(),
	state: OpsServiceState,
	/** Why it is in that state; null where the state says it all. */
	detail: z.string().max(300).nullable(),
	since: EpochMs.nullable(),
	memoryBytes: z.number().int().nonnegative().nullable(),
	/** Null: the page has no restart for it. */
	restart: z
		.strictObject({
			/** What a restart means for the owner. */
			effect: z.string().max(300),
			/** Why there is none now. */
			blocked: z.string().max(500).nullable(),
		})
		.nullable(),
	last: OpsRestart.nullable(),
});
export type OpsServiceView = z.infer<typeof OpsServiceView>;

export const OpsServiceList = z.strictObject({
	box: BoxId,
	/** When the states were read; null when they never were. */
	at: EpochMs.nullable(),
	/** The computer does not answer: the states are the last known ones and say so themselves. */
	away: z.string().max(300).nullable(),
	/** When the computer was started. */
	startedAt: EpochMs.nullable(),
	services: z.array(OpsServiceView),
});
export type OpsServiceList = z.infer<typeof OpsServiceList>;

export const OpsBoxInput = z.strictObject({ box: BoxId });
export const OpsServiceRestartInput = z.strictObject({
	box: BoxId,
	service: OpsServiceId,
});
