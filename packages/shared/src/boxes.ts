import { z } from "zod";
import { NeoErrorCode } from "./errors.js";

// The second box (a second server that box 1 runs): its id and the protocol between box 1 and the agent on box 2.
//
// Box 1 talks to the agent only through `ssh`, whose forced command runs `neo-agent` as one process per session. Both sides speak
// JSON lines (one JSON value per `\n`) on the process's stdin and stdout. The agent answers first with a hello. Box 1 then names
// what the session is for in its first line (`AgentOpen`). Every line is checked against a schema and a size limit on both sides;
// an unknown operation, a malformed line or an oversized one ends the session with a reason. A line never echoes what it refused.

// BoxId lives in ids.ts (machines.ts needs it, and boxes.ts needs machines.ts through box-vm.ts); it is exported here as well.
import { DOCKER_OPS } from "./box-docker.js";
import { VM_OPS } from "./box-vm.js";
import { BoxId } from "./ids.js";

export { BoxId };

/** The wire protocol number. The format of the core operations never changes without a new one. */
export const AGENT_PROTOCOL = 1;
/** A line is at most this many bytes, in both directions (the newline not counted). */
export const AGENT_MAX_LINE_BYTES = 1024 * 1024;
/** At most this many requests are open on one control session. */
export const AGENT_MAX_OPEN_REQUESTS = 64;
/** A request ends after this long unless its operation says otherwise. */
export const AGENT_DEFAULT_TIMEOUT_MS = 30_000;
/** The agent leaves a session whose first line does not come within this time. */
export const AGENT_OPEN_TIMEOUT_MS = 10_000;

/** What the agent says first on every session. */
export const AgentHello = z.strictObject({
	v: z.literal(AGENT_PROTOCOL),
	/** The release the agent runs (`<release>/VERSION`). */
	release: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+~-]{0,63}$/),
	/** A hash of the machine id (never the machine id itself): the same machine, the same value. */
	machineId: z.string().regex(/^[0-9a-f]{32}$/),
	role: z.literal("worker"),
});
export type AgentHello = z.infer<typeof AgentHello>;

/** The name of an operation: dotted lower case words, `box.info`. */
export const AgentOpName = z
	.string()
	.regex(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/)
	.max(64);

/** The first line from box 1: what this session is for. */
export const AgentOpen = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("control") }),
	/** One long operation, with progress; closing the session aborts it. */
	z.strictObject({
		kind: z.literal("call"),
		op: AgentOpName,
		args: z.unknown(),
	}),
	/** One JSON line of answer, then raw bytes. */
	z.strictObject({
		kind: z.literal("stream"),
		op: AgentOpName,
		args: z.unknown(),
	}),
]);
export type AgentOpen = z.infer<typeof AgentOpen>;

/** A request on the control session. */
export const AgentRequest = z.strictObject({
	id: z
		.number()
		.int()
		.min(0)
		.max(2 ** 31 - 1),
	op: AgentOpName,
	args: z.unknown(),
});
export type AgentRequest = z.infer<typeof AgentRequest>;

/** An error as it crosses the wire. The message is meant for the owner and never holds a secret. */
export const AgentError = z.strictObject({
	code: NeoErrorCode,
	message: z.string().max(500),
});
export type AgentError = z.infer<typeof AgentError>;

const Fatal = z.strictObject({ fatal: AgentError });
const Reply = z.union([
	z.strictObject({
		id: AgentRequest.shape.id,
		ok: z.literal(true),
		result: z.unknown(),
	}),
	z.strictObject({
		id: AgentRequest.shape.id,
		ok: z.literal(false),
		error: AgentError,
	}),
]);

/** A line from the agent on the control session: an answer, an event the agent pushes, or the reason it ends the session. */
export const AgentControlOut = z.union([
	Reply,
	z.strictObject({
		event: z.strictObject({
			topic: z.string().min(1).max(64),
			data: z.unknown(),
		}),
	}),
	Fatal,
]);
export type AgentControlOut = z.infer<typeof AgentControlOut>;

/** A line from the agent on a call session: progress, then the one final answer (or the reason it ends the session). */
export const AgentCallOut = z.union([
	z.strictObject({ progress: z.unknown() }),
	z.strictObject({ ok: z.literal(true), result: z.unknown() }),
	z.strictObject({ ok: z.literal(false), error: AgentError }),
	Fatal,
]);
export type AgentCallOut = z.infer<typeof AgentCallOut>;

/** The first line from the agent on a stream session; raw bytes follow an `ok`. */
export const AgentStreamOut = z.union([
	z.strictObject({ ok: z.literal(true), result: z.unknown() }),
	z.strictObject({ ok: z.literal(false), error: AgentError }),
	Fatal,
]);
export type AgentStreamOut = z.infer<typeof AgentStreamOut>;

export type WireParse<T> =
	{ ok: true; value: T } | { ok: false; reason: string };

/**
 * One line, size checked in bytes, parsed as JSON and checked against `schema`. The reason is a fixed phrase: it is shown to the
 * owner and written to logs, so it never holds any of the line.
 */
export function parseWireLine<T>(
	line: string,
	schema: z.ZodType<T>,
): WireParse<T> {
	if (
		line.length > AGENT_MAX_LINE_BYTES ||
		new TextEncoder().encode(line).length > AGENT_MAX_LINE_BYTES
	)
		return { ok: false, reason: "line too long" };
	let json: unknown;
	try {
		json = JSON.parse(line);
	} catch {
		return { ok: false, reason: "not JSON" };
	}
	const parsed = schema.safeParse(json);
	return parsed.success
		? { ok: true, value: parsed.data }
		: { ok: false, reason: "unexpected message" };
}

/** A version as Docker prints it. */
const DockerVersion = z.string().regex(/^[0-9][0-9A-Za-z.+~-]{0,63}$/);
/** Docker on a box: the Engine that answers neod there and its Compose plugin. */
export const BoxDocker = z.strictObject({
	version: DockerVersion,
	compose: DockerVersion,
});
export type BoxDocker = z.infer<typeof BoxDocker>;

/** What `box.info` tells about a box. */
export const BoxInfo = z.strictObject({
	hostName: z.string().min(1).max(253),
	os: z.string().max(200),
	kernel: z.string().max(200),
	uptimeSeconds: z.number().int().min(0),
	/** Processor threads. */
	threads: z.number().int().min(1).max(4096),
	memoryBytes: z.number().int().min(0),
	diskFreeBytes: z.number().int().min(0),
	/** MAC and IPv4 address of the interface that holds the default route. */
	mac: z
		.string()
		.regex(/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/)
		.nullable(),
	address: z
		.string()
		.regex(/^(?:\d{1,3}\.){3}\d{1,3}$/)
		.nullable(),
	/**
	 * "off": the owner left Docker out of this box (NEO_DOCKER=0). Null: it should have one and none answers. A box of an older
	 * release does not send the field.
	 */
	docker: BoxDocker.or(z.literal("off")).nullable().default(null),
});
export type BoxInfo = z.infer<typeof BoxInfo>;

/** How an operation is called: one answer on the control session, a long call with progress, or a byte stream. */
export type AgentMode = "request" | "call" | "stream";

export interface AgentOpDef {
	args: z.ZodType;
	result: z.ZodType;
	/** Checks `progress` lines of a call. Without it a call has none. */
	progress?: z.ZodType;
	/** Default `request`. A call or stream operation is refused on the control session and the other way round. */
	mode?: AgentMode;
	/** Still works when the two boxes run different releases. Their wire format never changes without a new protocol number. */
	core?: true;
	/**
	 * A call whose handler has something to remove when it is cut off: after an abort the agent waits (bounded) for the handler to
	 * end before the session, and with it the process, leaves.
	 */
	settle?: true;
	/** Default `AGENT_DEFAULT_TIMEOUT_MS`. A stream has none. */
	timeoutMs?: number;
}

export type AgentOpTable = Readonly<Record<string, AgentOpDef>>;

/**
 * The helper operations the agent passes on to `neo-helper` for box 1: reboot, switch off, let go of this box, the terminal
 * switch (which can only move the key line the installer wrote, see helper/box.ts), and what a machine on the box needs from root:
 * its UEFI variables and TPM state (read and write), the tail of its QEMU log and the header of a disk image.
 */
export const AGENT_HELPER_OPS: readonly string[] = [
	"system.reboot",
	"system.poweroff",
	"box.release",
	"box.terminal.set",
	"vm.firmware.read",
	"vm.firmware.write",
	"qemu.log.tail",
	"qemu-img.info",
	// the hardware check of the box (box 1 starts, reads and stops it; the unit and its script are fixed)
	"hwcheck.start",
	"hwcheck.status",
	"hwcheck.cancel",
	"smart.read",
];

// ---- the release on a box (milestone 4: both boxes on one release) ----
//
// Box 1 sends the signed build it runs to the box (`release.put`: the tarball's bytes, and its manifest and signature as text),
// which stores it where neo-helper's update operations look (`/var/lib/neo/updates/pending.*`). The box's own `neo-helper` then
// checks the signature as root with the keys root owns, exactly like a self-update (`release.apply` = `neo.update.stage` +
// `neo.update.apply`). There is no other way in: no unsigned build and no checksum given by box 1 stands in for the signature.
// A rollback (`release.rollback`) only goes back to a release that is installed on the box already.

/** The same bounds `NEO_RELEASE` and `NEO_UPDATE` (neo-update.ts) give; a test holds the two equal. */
export const BOX_RELEASE_LIMITS = {
	MANIFEST_MAX_BYTES: 65_536,
	SIGNATURE_MAX_BYTES: 16_384,
	TARBALL_MAX_BYTES: 1_073_741_824,
} as const;

/** `<package version>-<short sha>`, the shape neo-helper accepts for a release (`ReleaseVersion` in neo-update.ts). */
const BoxReleaseVersion = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,79}$/);
const RunId = z.string().regex(/^[a-f0-9]{16}$/);

/** What box 1 says about the build it sends. The bytes follow on the same session; the box answers once more when they are in. */
export const ReleasePutArgs = z.strictObject({
	/** SHA-256 (hex) of the tarball's bytes: the box compares it with what arrived. The signed manifest holds the one that counts. */
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	bytes: z.number().int().min(1).max(BOX_RELEASE_LIMITS.TARBALL_MAX_BYTES),
	/** The signed manifest and its signature, as the release workflow made them. Checked only by the root helper of the box. */
	manifest: z.string().min(1).max(BOX_RELEASE_LIMITS.MANIFEST_MAX_BYTES),
	signature: z.string().min(1).max(BOX_RELEASE_LIMITS.SIGNATURE_MAX_BYTES),
});
export type ReleasePutArgs = z.infer<typeof ReleasePutArgs>;

/** The first line of `release.put`: the box is ready for exactly `bytes` bytes. */
export const ReleasePutReady = z.strictObject({ ready: z.literal(true) });
/** The line after the bytes: they arrived whole, or why not (never anything the box read from them). */
export const ReleasePutDone = z.union([
	z.strictObject({ done: z.literal(true) }),
	z.strictObject({ failed: AgentError }),
]);
export type ReleasePutDone = z.infer<typeof ReleasePutDone>;

export const ReleaseApplyResult = z.strictObject({
	runId: RunId,
	/** The version the box's helper staged (what the manifest says). */
	version: BoxReleaseVersion,
});
export type ReleaseApplyResult = z.infer<typeof ReleaseApplyResult>;

export const ReleaseRollbackArgs = z.strictObject({
	version: BoxReleaseVersion,
});
export type ReleaseRollbackArgs = z.infer<typeof ReleaseRollbackArgs>;

/** What the box tells about its releases and the last update run (read from the files root keeps for the helper's scripts). */
export const ReleaseStatus = z.strictObject({
	/** The release the agent process that answers runs from: the release that was `current` when the session began. */
	release: BoxReleaseVersion,
	/** The releases installed on the box (folders of `/opt/neo/releases`), newest first. A rollback may go to one of these. */
	installed: z.array(BoxReleaseVersion).max(20),
	/** The last run of `neo-update` (an update or a rollback), or null when there was none. */
	run: z
		.strictObject({
			runId: RunId,
			kind: z.enum(["update", "rollback"]),
			state: z.enum([
				"starting",
				"running",
				"succeeded",
				"failed",
				"rolled-back",
			]),
			version: z.string().max(80),
			/** A fixed phrase of the scripts, never a path or a log line. */
			message: z.string().max(300).nullable(),
			reason: z.string().max(300).nullable(),
		})
		.nullable(),
	/** Free bytes for the agent's user on the file system of the staging folder. */
	diskFreeBytes: z.number().int().min(0),
});
export type ReleaseStatus = z.infer<typeof ReleaseStatus>;

// ---- the network part of the hardware check ----
//
// Box 1 measures the speed to a box through the agent session (ssh), once in each direction. `net.sink`: box 1 sends bytes for
// `seconds` seconds and the box says what it counted. `net.source`: the box sends bytes for `seconds` seconds and box 1 counts.
// The bytes are random but never stored or read; nothing of them is kept. Not core: both boxes run one release for this.

export const NetTestArgs = z.strictObject({
	/** How long the stream runs. */
	seconds: z.number().int().min(1).max(30),
});
export type NetTestArgs = z.infer<typeof NetTestArgs>;
/** The answer line before the bytes: the box is ready. */
export const NetTestReady = z.strictObject({ ready: z.literal(true) });
/** What `net.sink` counted, as its last line after the bytes. */
export const NetTestCount = z.strictObject({
	bytes: z.number().int().min(0),
	ms: z.number().int().min(0),
});
export type NetTestCount = z.infer<typeof NetTestCount>;

/** A login user name as the installer accepts it (stage 59): what ssh may be given as `user@`. Never starts with a dash. */
export const BoxLoginUser = z.string().regex(/^[a-z_][a-z0-9_.-]{0,31}$/);

export const AGENT_OPS = {
	"box.info": {
		args: z.strictObject({}),
		result: BoxInfo,
		core: true,
	},
	"box.ping": {
		args: z.strictObject({}),
		result: z.strictObject({ t: z.number().int().min(0) }),
		core: true,
	},
	// The account box 1's terminal key opens a shell as (NEO_LOGIN_USER of the box). Not core: only a terminal needs it.
	"terminal.info": {
		args: z.strictObject({}),
		result: z.strictObject({ loginUser: BoxLoginUser }),
	},
	"net.sink": {
		args: NetTestArgs,
		result: NetTestReady,
		mode: "stream",
		timeoutMs: 15_000,
	},
	"net.source": {
		args: NetTestArgs,
		result: NetTestReady,
		mode: "stream",
		timeoutMs: 15_000,
	},
	"helper.call": {
		args: z.strictObject({ op: z.string().min(1).max(64), args: z.unknown() }),
		result: z.unknown(),
		progress: z.unknown(),
		mode: "call",
		timeoutMs: 120_000,
	},
	// The four operations that keep both boxes on one release. They are core: an older box must still take a newer release.
	"release.put": {
		args: ReleasePutArgs,
		result: ReleasePutReady,
		mode: "stream",
		core: true,
	},
	"release.apply": {
		args: z.strictObject({}),
		result: ReleaseApplyResult,
		mode: "call",
		core: true,
		// the root check unpacks the release (a few minutes on a slow disk) before the installer is started
		timeoutMs: 600_000,
	},
	"release.rollback": {
		args: ReleaseRollbackArgs,
		result: z.strictObject({ runId: RunId }),
		core: true,
		timeoutMs: 45_000,
	},
	// A call, so that each answer comes from a session of its own: a new session runs the release that is installed now.
	"release.status": {
		args: z.strictObject({}),
		result: ReleaseStatus,
		mode: "call",
		core: true,
	},
	// The virtual machine operations of phase 2 (box-vm.ts); none is core: an older box must not be asked to run machines.
	...VM_OPS,
	// Docker of the box (box-docker.ts, phase 3); not core either.
	...DOCKER_OPS,
} as const satisfies AgentOpTable;

/** The arguments an operation takes, and the result it gives, as its schemas say. */
export type AgentArgsOf<D extends AgentOpDef> = z.input<D["args"]>;
export type AgentResultOf<D extends AgentOpDef> = z.output<D["result"]>;

export type AgentOp = keyof typeof AGENT_OPS;
export type AgentArgs<O extends AgentOp> = z.input<
	(typeof AGENT_OPS)[O]["args"]
>;
export type AgentResult<O extends AgentOp> = z.output<
	(typeof AGENT_OPS)[O]["result"]
>;

/** Whether `op` is one that still works across two different releases. */
export function isCoreOp(op: string, table: AgentOpTable = AGENT_OPS): boolean {
	return table[op]?.core === true;
}

// ---- Adding, showing and removing a box (box 1's own side) ----

export const BOX_COLORS = [
	"blue",
	"green",
	"amber",
	"red",
	"violet",
	"teal",
	"pink",
	"gray",
] as const;
export const BoxColor = z.enum(BOX_COLORS);
export type BoxColor = z.infer<typeof BoxColor>;

/** What the owner calls a box: letters, digits, spaces, dots, dashes and underscores. `local` is box 1's own id, never a name. */
export const BoxName = z
	.string()
	.trim()
	.regex(
		/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u,
		"Use letters, digits, spaces, dots and dashes",
	)
	.refine((name) => name.toLowerCase() !== "local", "That name is taken");
export type BoxName = z.infer<typeof BoxName>;

export const BoxLinkView = z.enum([
	"connecting",
	"online",
	"offline",
	"mismatch",
	"refused",
]);

/** Where a box is on its way to the release box 1 runs (`current` when it runs it already). */
export const BoxUpdateView = z.strictObject({
	step: z.enum(["current", "sending", "installing", "waiting", "failed"]),
	/** What is happening, or why it failed: a sentence for the owner. */
	message: z.string().max(500).nullable(),
});
export type BoxUpdateView = z.infer<typeof BoxUpdateView>;

/** A box as the panel shows it. `local` is box 1 itself and is always online. */
export const BoxView = z.strictObject({
	id: BoxId,
	name: z.string(),
	color: BoxColor,
	address: z.string(),
	link: BoxLinkView,
	/** When the link last changed (epoch ms). */
	since: z.number(),
	/** Why it is offline or refused: a fixed phrase, never anything the box sent. */
	reason: z.string().nullable(),
	release: z.string().nullable(),
	memoryBytes: z.number().nullable(),
	memoryFreeBytes: z.number().nullable(),
	diskBytes: z.number().nullable(),
	diskFreeBytes: z.number().nullable(),
	threads: z.number().nullable(),
	terminalEnabled: z.boolean(),
	/** A MAC address is known, so Wake-on-LAN can be tried. */
	canWake: z.boolean(),
	/** Docker on a box: null while it does not answer. Absent for box 1, a box without Docker by choice, one not online or not heard. */
	docker: BoxDocker.nullable().optional(),
	/** The update to box 1's release; absent for a box that is up to date and for box 1 itself. */
	update: BoxUpdateView.optional(),
});
export type BoxView = z.infer<typeof BoxView>;

export const BoxAddStartInput = z.strictObject({
	name: BoxName,
	color: BoxColor,
});
export type BoxAddStartInput = z.infer<typeof BoxAddStartInput>;

/** The command is shown once to the owner; it holds the one-time secret. */
export const BoxAddStartResult = z.strictObject({
	id: BoxId,
	command: z.string(),
	expiresAt: z.number(),
});
export type BoxAddStartResult = z.infer<typeof BoxAddStartResult>;

export const BoxAdoptionState = z.union([
	z.enum(["waiting", "installing", "connecting", "done", "expired"]),
	z.strictObject({ failed: z.string() }),
]);
export type BoxAdoptionState = z.infer<typeof BoxAdoptionState>;

export const BoxIdInput = z.strictObject({ id: BoxId });
export const BoxRenameInput = z.strictObject({
	id: BoxId,
	name: BoxName,
	color: BoxColor,
});
export type BoxRenameInput = z.infer<typeof BoxRenameInput>;
/** The terminal switch of a box: on lets box 1 open a shell on it, off ends the ones that are open and puts the key line away. */
export const BoxTerminalInput = z.strictObject({
	id: BoxId,
	enabled: z.boolean(),
});
export type BoxTerminalInput = z.infer<typeof BoxTerminalInput>;
/** `applied` is false when box 1 stopped at once but the box could not be asked to remove the key line (it is asked again when it is back). */
export const BoxTerminalResult = z.strictObject({ applied: z.boolean() });
export type BoxTerminalResult = z.infer<typeof BoxTerminalResult>;

export const BoxRemoveInput = z.strictObject({
	id: BoxId,
	/** Remove the box although neo still lists machines on it (they keep running there). */
	forget: z.boolean().default(false),
});
export type BoxRemoveInput = z.infer<typeof BoxRemoveInput>;

/** What the setup script sends when the installer is done (`POST /api/boxes/setup/:id/ready`). */
export const BoxReady = z.strictObject({
	/** The same hash the agent says in its hello. */
	machineId: z.string().regex(/^[0-9a-f]{32}$/),
	port: z.number().int().min(1).max(65535),
	/** `ssh-ed25519 AAAA...` of the box's sshd. */
	hostKey: z.string().max(300),
	/** HMAC-SHA256 over `machineId`, `port` and `hostKey` (see `boxReadyMessage`), hex. */
	hmac: z.string().regex(/^[0-9a-f]{64}$/),
});
export type BoxReady = z.infer<typeof BoxReady>;

/** The text the HMAC of `ready` covers: one line per value, so no value can run into the next. */
export const boxReadyMessage = (
	r: Pick<BoxReady, "machineId" | "port" | "hostKey">,
): string => `neo-box-ready\n${r.machineId}\n${r.port}\n${r.hostKey}`;

/** What the setup script asks before it installs anything (`POST /api/boxes/setup/:id/check`): may this computer become the box? */
export const BoxCheck = z.strictObject({
	/** The same hash the agent says in its hello. */
	machineId: z.string().regex(/^[0-9a-f]{32}$/),
	/** HMAC-SHA256 over `boxCheckMessage`, hex, keyed like the one of `ready`. */
	hmac: z.string().regex(/^[0-9a-f]{64}$/),
});
export type BoxCheck = z.infer<typeof BoxCheck>;

/** The text the HMAC of `check` covers. It differs from the one of `ready`, so neither proof can stand in for the other. */
export const boxCheckMessage = (r: Pick<BoxCheck, "machineId">): string =>
	`neo-box-check\n${r.machineId}`;

// ---- What a job process is given to reach a box (phase 2) ----
//
// A job runs in a process of its own and opens its own connections to the boxes it works on. The server writes this, once, into a 0600
// file of the job's folder; the job reads and deletes the file before it does anything else. It is never part of the job's parameters,
// its log or its result.

export const BoxCredential = z.strictObject({
	id: BoxId,
	name: z.string().min(1).max(100),
	address: z.string().min(1).max(253),
	port: z.number().int().min(1).max(65535),
	hostKey: z.string().min(1).max(2000),
	privateKey: z.string().min(1).max(20_000),
});
export type BoxCredential = z.infer<typeof BoxCredential>;
export const BoxCredentials = z.array(BoxCredential).max(8);
export type BoxCredentials = z.infer<typeof BoxCredentials>;
