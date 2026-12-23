import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import type { BoxSession, BoxTransport } from "@neo/host";
import { type AgentHello, NeoError } from "@neo/shared";
import { createAgentOps, hashMachineId, readBoxInfo } from "../agent/ops.js";
import { runAgentSession } from "../agent/session.js";
import type { UpdateSource } from "./updater.js";

// Test support for the updater: one box whose agent is the real agent code (release operations included) behind in-memory streams,
// with a fake root helper that behaves like `neo.update.*` of a worker: it checks what the agent stored, "installs" after a moment,
// and writes the status file the scripts write. What a test varies is what the box does, never what box 1 does.

export const MACHINE_ID = hashMachineId("machine-of-box-2");

export const RELEASE_OLD = "0.1.0-old0001";
export const RELEASE_NEW = "0.2.0-new0002";

/** How the installer of the box ends. */
export type InstallEnd =
	"succeeds" | "fails" | "rolls-back" | "never-returns" | "refused";

export class UpdateBox {
	up = true;
	/** What a new session says in its hello: the release that is `current`. */
	release = RELEASE_OLD;
	installed: string[] = [RELEASE_OLD];
	end: InstallEnd = "succeeds";
	/** Free bytes the box says it has. */
	free = 100 * 1024 * 1024 * 1024;
	/** What the helper says when it refuses (end `refused`). */
	refusal = "The signature does not match the manifest";
	installMs = 15;
	/** Every operation box 1 used, in order (`release.put`, `release.apply` ...). */
	ops: string[] = [];
	helperCalls: Array<{ op: string; args: unknown }> = [];
	/** What the helper found in the files of the service user when it was asked to stage. */
	stagedWith: { tarball: Buffer; manifest: string; signature: string } | null =
		null;
	opened = 0;
	private runCounter = 0;
	readonly dir = mkdtempSync(join(tmpdir(), "neo-update-box-"));
	readonly uploads = join(this.dir, "updates");
	readonly releases = join(this.dir, "releases");
	readonly statusFile = join(this.dir, "status.json");
	private readonly sessions = new Set<{ kill(): void }>();
	private readonly timers = new Set<ReturnType<typeof setTimeout>>();

	constructor() {
		mkdirSync(this.releases);
		for (const name of this.installed)
			mkdirSync(join(this.releases, name), { recursive: true });
	}

	/** A release folder on the box (it is listed by `release.status`, and a rollback may go to it). */
	install(name: string): void {
		if (!this.installed.includes(name)) this.installed.push(name);
		mkdirSync(join(this.releases, name), { recursive: true });
	}

	dispose(): void {
		for (const timer of this.timers) clearTimeout(timer);
		this.dropAll();
		rmSync(this.dir, { recursive: true, force: true });
	}

	dropAll(): void {
		for (const session of [...this.sessions]) session.kill();
	}

	transport(): BoxTransport {
		return { open: () => this.open() };
	}

	private writeStatus(
		runId: string,
		kind: "update" | "rollback",
		state: string,
		version: string,
		reason: string | null = null,
	): void {
		writeFileSync(
			this.statusFile,
			`${JSON.stringify({
				runId,
				kind,
				state,
				exitCode: null,
				version,
				message: null,
				at: 1,
				...(reason ? { reason } : {}),
			})}\n`,
		);
	}

	/** The helper of the box (the agent's `helper.call` target for the fixed update operations). */
	private helper = {
		call: async (
			op: string,
			args: unknown,
			_opts: { signal: AbortSignal },
		): Promise<unknown> => {
			this.helperCalls.push({ op, args });
			if (op === "neo.update.stage") {
				// the root check: the three files are there and the checksum is the manifest's (the signature is the helper's business)
				const tarball = readFileSync(join(this.uploads, "pending.tar.gz"));
				this.stagedWith = {
					tarball,
					manifest: readFileSync(
						join(this.uploads, "pending.manifest.json"),
						"utf8",
					),
					signature: readFileSync(
						join(this.uploads, "pending.manifest.json.minisig2"),
						"utf8",
					),
				};
				if (this.end === "refused") throw new NeoError("INVALID", this.refusal);
				const manifest = JSON.parse(this.stagedWith.manifest) as {
					version: string;
				};
				return {
					version: manifest.version,
					arch: "amd64",
					migrations: 1,
					entries: 1,
					unpackedBytes: 1,
					channel: "release",
					keyId: "0123456789ABCDEF",
				};
			}
			if (op === "neo.update.apply") {
				const version = (
					JSON.parse(this.stagedWith?.manifest ?? "{}") as { version?: string }
				).version as string;
				return this.startRun("update", version);
			}
			if (op === "neo.update.rollback") {
				const release = (args as { release: string }).release;
				if (!this.installed.includes(release))
					throw new NeoError("NOT_FOUND", "That release is not installed");
				return this.startRun("rollback", release);
			}
			throw new NeoError("FORBIDDEN", "not a fixed operation");
		},
	};

	private startRun(kind: "update" | "rollback", version: string) {
		this.runCounter += 1;
		const runId = this.runCounter.toString(16).padStart(16, "0");
		this.writeStatus(runId, kind, "running", version);
		if (this.end === "never-returns") return { runId };
		const timer = setTimeout(() => {
			this.timers.delete(timer);
			if (this.end === "fails") {
				this.writeStatus(
					runId,
					kind,
					"failed",
					version,
					"The installer failed (exit code 1) before the release was switched",
				);
				return;
			}
			if (this.end === "rolls-back") {
				this.writeStatus(
					runId,
					kind,
					"rolled-back",
					version,
					"the agent did not answer with the new release",
				);
				return;
			}
			this.install(version);
			this.release = version;
			this.writeStatus(runId, kind, "succeeded", version);
		}, this.installMs);
		this.timers.add(timer);
		return { runId };
	}

	private open(): BoxSession {
		this.opened += 1;
		const toAgent = new PassThrough();
		const fromAgent = new PassThrough();
		const stderr = new PassThrough();
		const stream = new Duplex({
			read() {
				fromAgent.resume();
			},
			write(chunk, _encoding, callback) {
				toAgent.write(chunk, (error) => callback(error ?? undefined));
			},
			final(callback) {
				toAgent.end(() => callback());
			},
			destroy(error, callback) {
				fromAgent.destroy();
				toAgent.destroy();
				callback(error);
			},
		});
		fromAgent.on("data", (chunk: Buffer) => {
			if (!stream.push(chunk)) fromAgent.pause();
		});
		fromAgent.on("end", () => stream.push(null));
		const handle = { kill: () => stream.destroy() };
		if (!this.up) {
			stderr.end("ssh: connect to host 192.168.1.20 port 22: No route to host");
			fromAgent.end();
			return {
				stream,
				stderr,
				done: Promise.resolve({ code: 255 }),
				kill: handle.kill,
			};
		}
		this.sessions.add(handle);
		const hello: AgentHello = {
			v: 1,
			release: this.release,
			machineId: MACHINE_ID,
			role: "worker",
		};
		const running = this.release;
		const done = runAgentSession({
			input: toAgent,
			output: fromAgent,
			hello,
			ops: createAgentOps({
				info: () =>
					readBoxInfo({
						readFile: async () => {
							throw new Error("none");
						},
						hostName: () => "box-2",
						kernel: () => "6.12.0",
						uptime: () => 10,
						threads: () => 2,
						totalMemory: () => 4_000_000_000,
						diskFree: async () => this.free,
						interfaces: () => ({}),
					}),
				now: Date.now,
				helper: this.helper,
				release: {
					uploadsDir: this.uploads,
					releasesDir: this.releases,
					statusFile: this.statusFile,
					running: () => running,
					diskFree: async () => this.free,
				},
			}),
			log: () => {},
		}).then((end) => {
			this.sessions.delete(handle);
			fromAgent.end();
			return { code: end.code };
		});
		return { stream, stderr, done, kill: handle.kill };
	}

	pendingFiles(): boolean {
		return ["pending.tar.gz", "pending.manifest.json"].some((f) =>
			existsSync(join(this.uploads, f)),
		);
	}
}

/** The signed build box 1 sends: a tarball on disk and the manifest and signature that came with it. */
export function makeSource(
	dir: string,
	version = RELEASE_NEW,
	bytes = 300_000,
): UpdateSource {
	const body = Buffer.alloc(bytes, "n");
	const path = join(dir, `neo-${version}-linux-amd64.tar.gz`);
	writeFileSync(path, body);
	return {
		version,
		path,
		sha256: createHash("sha256").update(body).digest("hex"),
		bytes: body.length,
		manifest: `${JSON.stringify({ format: "neo-release", version })}\n`,
		signature: "untrusted comment: signature of the release\nRWQexample\n",
	};
}
