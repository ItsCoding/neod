import { execFile } from "node:child_process";
import { posix } from "node:path";
import type { HostExec, JobRunner, JobSnapshot, JobSpec } from "@neo/host";
import { JobId, NeoError } from "@neo/shared";
import {
	closeQuietly,
	jobDir,
	openLog,
	readProgress,
	readStatus,
	writeStatus,
} from "./files.js";

const STATE_DIR = "/var/lib/neo";

/**
 * What a unit that switches or merges a machine's disks is ordered after (`JobSpec.after`): at a shutdown it is stopped before
 * these, so its stop still has them. libvirt asks polkit about every connection of the account neo, and a polkit that stopped
 * cannot be started again during a shutdown. libvirt-guests would save or shut down the machine in the middle of the merge.
 * D-Bus needs no entry of its own: libvirtd is ordered after it.
 */
export const LIBVIRT_STOP_ORDER = [
	"polkit.service",
	"libvirtd.service",
	"libvirt-guests.service",
] as const;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVICE_NAME = /^[a-z][a-z0-9-]*\.service$/;
/**
 * A plain, quote-free alphabet: the paths are joined with spaces into one property, and systemd-run unquotes that
 * value (a `"`, `'` or `\` would make the path the unit gets differ from the path that was checked).
 */
export const PATH_CHARS = /^[A-Za-z0-9._/@:+-]+$/;

/** Until 2a.8 brings `execFileResult` to @neo/host: runs a program to the end, never throws for a non-zero exit. */
const defaultExec: HostExec = (file, args, opts) =>
	new Promise((resolve) => {
		const child = execFile(
			file,
			args,
			{
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
				timeout: opts?.timeoutMs ?? 60_000,
			},
			(error, stdout, stderr) => {
				const code =
					error === null
						? 0
						: typeof (error as NodeJS.ErrnoException).code === "number"
							? ((error as NodeJS.ErrnoException).code as unknown as number)
							: 1;
				resolve({ code, stdout, stderr: stderr || (error?.message ?? "") });
			},
		);
		if (opts?.input !== undefined) child.stdin?.end(opts.input);
	});

/**
 * The sandbox every job unit gets (the `--property` arguments of `systemd-run`, up to the ones that depend on the job's log and
 * environment). `SystemdRunner.start` uses it, and so does the real-host test that starts a unit on the dev target, so the two cannot
 * drift apart. `readWritePaths` is the list `ReadWritePaths=` gets.
 */
export function jobUnitProperties(
	id: string,
	readWritePaths: readonly string[],
	stopTimeoutSec?: number,
): string[] {
	return [
		"--property=UMask=0077",
		"--property=NoNewPrivileges=yes",
		"--property=ProtectSystem=strict",
		"--property=ProtectHome=yes",
		"--property=PrivateTmp=yes",
		// the ssh key of the job's boxes lives here (memory); systemd removes it when the unit ends, SIGKILL included
		`--property=RuntimeDirectory=neo-job-${id}`,
		"--property=RuntimeDirectoryMode=0700",
		`--property=ReadWritePaths=${readWritePaths.join(" ")}`,
		"--property=ProtectKernelTunables=yes",
		"--property=ProtectControlGroups=yes",
		"--property=RestrictSUIDSGID=yes",
		"--property=LockPersonality=yes",
		...(stopTimeoutSec ? [`--property=TimeoutStopSec=${stopTimeoutSec}`] : []),
	];
}

/** What an `offline` job unit gets on top of the sandbox of every job unit. */
const OFFLINE_PROPERTIES = [
	"--property=PrivateNetwork=yes",
	"--property=RestrictAddressFamilies=AF_UNIX",
	"--property=CapabilityBoundingSet=",
	"--property=SystemCallFilter=@system-service",
	// A call outside the filter fails with EPERM; the default would kill the process with SIGSYS.
	"--property=SystemCallErrorNumber=EPERM",
	"--property=ProtectProc=invisible",
	"--property=ProtectKernelModules=yes",
	"--property=ProtectKernelLogs=yes",
	"--property=ProtectClock=yes",
	"--property=RestrictNamespaces=yes",
];

/** A stop waits for the job to undo what it did, up to its own stop timeout (at most an hour). */
const STOP_EXEC_MS = 65 * 60_000;

function unitOf(id: string): string {
	if (!JobId.safeParse(id).success)
		throw new NeoError("INVALID", "invalid job id");
	return `neo-job-${id}.service`;
}

function readWritePath(path: string): string {
	if (
		!path.startsWith("/") ||
		path === "/" ||
		path.endsWith("/") ||
		path.length > 4096 ||
		!PATH_CHARS.test(path) ||
		posix.normalize(path) !== path
	) {
		throw new NeoError(
			"INVALID",
			"a read-write path must be absolute, normalised and free of spaces and control characters",
		);
	}
	return path;
}

/**
 * Runs a job as a transient systemd unit `neo-job-<id>` (user neo, sandboxed, restart-proof): the unit outlives
 * neo.service, so a restart of the server does not touch a running job. The polkit rule installed by stage 66 lets
 * the `neo` user start and stop units with exactly this name pattern and nothing else.
 */
export class SystemdRunner implements JobRunner {
	private readonly root: string;
	private readonly exec: HostExec;
	private readonly inaccessible: string[];

	constructor(opts: {
		root: string;
		exec?: HostExec;
		/**
		 * Files and directories an `offline` job (one that handles images of unknown origin) cannot see at all: the vault
		 * key, the database, the settings. A job that is made to read a file by a crafted image then finds nothing.
		 */
		inaccessiblePaths?: string[];
	}) {
		// The root lands in StandardOutput=append: and, outside /var/lib/neo, in ReadWritePaths=.
		this.root = readWritePath(opts.root);
		this.exec = opts.exec ?? defaultExec;
		this.inaccessible = (opts.inaccessiblePaths ?? []).map(readWritePath);
	}

	async start(spec: JobSpec): Promise<void> {
		const unit = unitOf(spec.id);
		if (spec.argv.length === 0 || spec.argv.some((a) => a.includes("\0")))
			throw new NeoError("INVALID", "invalid job command line");
		// ProtectSystem=strict: a jobs root outside the state directory must be writable too, or progress and status fail.
		const paths = [
			...(spec.stateReadOnly
				? []
				: [
						STATE_DIR,
						...(this.root.startsWith(`${STATE_DIR}/`) ? [] : [this.root]),
					]),
			...(spec.readWritePaths ?? []).map(readWritePath),
		];
		const setenv = Object.entries(spec.env ?? {}).map(([name, value]) => {
			if (!ENV_NAME.test(name) || /[\0\n\r]/.test(value))
				throw new NeoError("INVALID", "invalid job environment");
			return `--setenv=${name}=${value}`;
		});
		// The job's directory and an empty log (owned by us, 0600) exist before the unit appends to it.
		closeQuietly(openLog(this.root, spec.id));
		const log = `append:${jobDir(this.root, spec.id)}/log`;
		const stop = spec.stopTimeoutSec;
		if (
			stop !== undefined &&
			!(Number.isInteger(stop) && stop >= 1 && stop <= 3600)
		)
			throw new NeoError("INVALID", "invalid job stop timeout");
		const after = spec.after ?? [];
		if (after.some((service) => !SERVICE_NAME.test(service)))
			throw new NeoError("INVALID", "invalid service to start a job after");
		const r = await this.exec("systemd-run", [
			"--system",
			"--no-ask-password",
			"--quiet",
			"--collect",
			`--unit=${unit.replace(/\.service$/, "")}`,
			"--uid=neo",
			"--gid=neo",
			`--working-directory=${STATE_DIR}`,
			...jobUnitProperties(spec.id, paths, stop),
			...after.map((service) => `--property=After=${service}`),
			// SIGTERM to the job's own process only: what it started (a virsh that changes a machine) ends by itself, and the job
			// ends it or waits for it. SIGKILL still reaches everything when the stop time is over.
			...(spec.signalMainOnly ? ["--property=KillMode=mixed"] : []),
			// qemu-img and xz read files of unknown origin: such a job gets no network (libvirt is a unix socket), no
			// capability, a narrow set of system calls and none of neo's own secrets. None of it touches virsh over its
			// unix socket or qemu-img on a file. (No PrivateDevices: it needs /dev/kvm in the future.)
			...(spec.offline ? OFFLINE_PROPERTIES : []),
			...(spec.offline && this.inaccessible.length > 0
				? [
						`--property=InaccessiblePaths=${this.inaccessible.map((p) => `-${p}`).join(" ")}`,
					]
				: []),
			`--property=StandardOutput=${log}`,
			`--property=StandardError=${log}`,
			...setenv,
			"--",
			...spec.argv,
		]);
		if (r.code !== 0) {
			throw new NeoError(
				"UNAVAILABLE",
				`could not start the job unit: ${r.stderr.trim().split("\n")[0] ?? "unknown error"}`,
			);
		}
	}

	async attach(id: string): Promise<JobSnapshot | null> {
		const unit = unitOf(id);
		const progress = readProgress(this.root, id);
		const status = readStatus(this.root, id);
		// a cancel writes its status before it stops the unit, and the job goes on to undo what it did: it is over when the unit is
		if (
			status &&
			!(
				status.state === "failed" &&
				status.message === "cancelled" &&
				(await this.active(id))
			)
		) {
			return {
				id,
				state: status.state,
				progress:
					status.state === "succeeded" ? 100 : (progress?.progress ?? null),
				message: status.message,
			};
		}
		const r = await this.exec("systemctl", [
			"show",
			"--property=LoadState,ActiveState,Result",
			unit,
		]);
		if (r.code !== 0)
			throw new NeoError("UNAVAILABLE", "could not ask systemd about the job");
		const props = new Map<string, string>();
		for (const line of r.stdout.split("\n")) {
			const at = line.indexOf("=");
			if (at > 0) props.set(line.slice(0, at), line.slice(at + 1));
		}
		const active = props.get("ActiveState");
		if (
			props.get("LoadState") !== "not-found" &&
			(active === "active" ||
				active === "activating" ||
				active === "deactivating")
		) {
			return {
				id,
				state: "running",
				progress: progress?.progress ?? null,
				message: progress?.message ?? "",
			};
		}
		// Gone, or ended without writing a status: the job did not finish.
		return {
			id,
			state: "interrupted",
			progress: progress?.progress ?? null,
			message: "The job ended without a result",
		};
	}

	/** Whether the unit of this job runs, whatever its files say. */
	async active(id: string): Promise<boolean> {
		const r = await this.exec("systemctl", [
			"show",
			"--property=ActiveState",
			unitOf(id),
		]);
		if (r.code !== 0)
			throw new NeoError("UNAVAILABLE", "could not ask systemd about the job");
		return /^ActiveState=(active|activating|deactivating|reloading)$/m.test(
			r.stdout,
		);
	}

	async cancel(id: string): Promise<void> {
		const unit = unitOf(id);
		// The status goes first, so the job's own exit on SIGTERM cannot turn "cancelled" into another failure.
		writeStatus(this.root, id, {
			state: "failed",
			message: "cancelled",
			result: null,
		});
		const r = await this.exec(
			"systemctl",
			["stop", "--no-ask-password", unit],
			{
				timeoutMs: STOP_EXEC_MS,
			},
		);
		// A unit that is not loaded has already ended.
		if (r.code !== 0 && !/not loaded|not found/i.test(r.stderr)) {
			throw new NeoError(
				"UNAVAILABLE",
				`could not stop the job unit: ${r.stderr.trim().split("\n")[0] ?? "unknown error"}`,
			);
		}
	}
}
