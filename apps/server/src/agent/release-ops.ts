import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	statfs,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	type AgentError,
	NEO_UPDATE_PATHS,
	NeoError,
	NeoRunStatusFile,
	type ReleaseApplyResult,
	type ReleasePutArgs,
	type ReleasePutDone,
	type ReleaseRollbackArgs,
	type ReleaseStatus,
} from "@neo/shared";
import { z } from "zod";
import type { AgentHelper } from "./ops.js";
import type { StreamStart } from "./session.js";

// The operations that keep this box on the release of box 1 (`release.*` in @neo/shared/boxes). The agent runs as the unprivileged
// service user, so all it does itself is to put the bytes where neo-helper looks (`/var/lib/neo/updates/pending.*`, the same
// place and names as the self-update of a panel). Whether the build is signed by a key this host trusts, is newer, fits the disk
// and unpacks to what its manifest says is decided by the root helper (`neo.update.stage`), with the verifier the self-update uses:
// nothing here reads the signature, and there is no way to start an installer without that check.

export interface ReleaseOpsDeps {
	/** Where neo-helper reads `pending.*` (`/var/lib/neo/updates`): the service user's, mode 0700. */
	uploadsDir: string;
	/** `/opt/neo/releases`. */
	releasesDir: string;
	/** `/var/lib/neo-update/status.json`, written by root's scripts. */
	statusFile: string;
	/** The release this process runs from. */
	running(): string;
	/** Free bytes for this user on the file system holding `path` (or its nearest existing parent). */
	diskFree(path: string): Promise<number>;
	helper?: AgentHelper;
}

export const defaultReleaseOpsDeps = (
	running: () => string,
	helper?: AgentHelper,
): ReleaseOpsDeps => ({
	uploadsDir: NEO_UPDATE_PATHS.uploads,
	releasesDir: NEO_UPDATE_PATHS.releases,
	statusFile: NEO_UPDATE_PATHS.status,
	running,
	diskFree: async (path) => {
		let at = path;
		for (;;) {
			try {
				const s = await statfs(at);
				return Number(s.bavail) * Number(s.bsize);
			} catch (error) {
				const parent = dirname(at);
				if (parent === at) throw error;
				at = parent;
			}
		}
	},
	helper,
});

/** Room kept free beyond the tarball itself. */
const SPACE_MARGIN = 64 * 1024 * 1024;
const TARBALL = "pending.tar.gz";
const MANIFEST = "pending.manifest.json";
const SIGNATURE = "pending.manifest.json.minisig2";
const VERSION_DIR = /^[0-9A-Za-z][0-9A-Za-z._-]{0,79}$/;

const failed = (code: AgentError["code"], message: string): ReleasePutDone => ({
	failed: { code, message },
});

const isNoSpace = (error: unknown): boolean =>
	(error as NodeJS.ErrnoException | undefined)?.code === "ENOSPC";

const StageAnswer = z.object({ version: z.string().max(80) });
const RunAnswer = z.object({ runId: z.string().regex(/^[a-f0-9]{16}$/) });

export interface ReleaseHandlers {
	put(args: ReleasePutArgs, ctx: { signal: AbortSignal }): Promise<StreamStart>;
	apply(
		args: Record<string, never>,
		ctx: { signal: AbortSignal },
	): Promise<ReleaseApplyResult>;
	rollback(
		args: ReleaseRollbackArgs,
		ctx: { signal: AbortSignal },
	): Promise<{ runId: string }>;
	status(): Promise<ReleaseStatus>;
}

export function createReleaseHandlers(deps: ReleaseOpsDeps): ReleaseHandlers {
	const at = (name: string) => join(deps.uploadsDir, name);

	/** Whatever an earlier send left: the helper keeps its own copy once it has staged, so these are of no use afterwards. */
	async function clearPending(): Promise<void> {
		for (const name of [
			TARBALL,
			`${TARBALL}.partial`,
			MANIFEST,
			`${MANIFEST}.partial`,
			SIGNATURE,
			`${SIGNATURE}.partial`,
		])
			await rm(at(name), { force: true }).catch(() => {});
	}

	async function writeSmall(name: string, text: string): Promise<void> {
		const partial = at(`${name}.partial`);
		const handle = await open(
			partial,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			0o600,
		);
		try {
			await handle.writeFile(text);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(partial, at(name));
	}

	/** Takes exactly `args.bytes` bytes from `io.input`, hashes them and keeps them as `pending.tar.gz`. */
	async function receive(
		args: ReleasePutArgs,
		io: { input: AsyncIterable<unknown>; signal: AbortSignal },
	): Promise<ReleasePutDone> {
		const partial = at(`${TARBALL}.partial`);
		const handle = await open(
			partial,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			0o600,
		);
		const hash = createHash("sha256");
		let got = 0;
		try {
			// not `for await`: leaving that loop early would destroy the session's input, and box 1 waits for the answer on it
			const chunks = io.input[Symbol.asyncIterator]();
			while (got < args.bytes) {
				if (io.signal.aborted) throw new Error("aborted");
				const next = await chunks.next();
				if (next.done) break;
				const whole = Buffer.from(next.value as Uint8Array);
				const take = whole.subarray(
					0,
					Math.min(whole.length, args.bytes - got),
				);
				hash.update(take);
				let done = 0;
				while (done < take.length) {
					const { bytesWritten } = await handle.write(
						take,
						done,
						take.length - done,
					);
					done += bytesWritten;
				}
				got += take.length;
			}
			if (got === args.bytes) await handle.sync();
		} finally {
			await handle.close().catch(() => {});
		}
		if (got !== args.bytes)
			return failed("UNAVAILABLE", "The release did not arrive whole");
		if (hash.digest("hex") !== args.sha256)
			return failed("INVALID", "The release did not arrive intact");
		await rename(partial, at(TARBALL));
		await writeSmall(MANIFEST, args.manifest);
		await writeSmall(SIGNATURE, args.signature);
		return { done: true };
	}

	return {
		async put(args, ctx) {
			try {
				await mkdir(deps.uploadsDir, { recursive: true, mode: 0o700 });
				const free = await deps.diskFree(deps.uploadsDir);
				if (free < args.bytes + SPACE_MARGIN)
					throw new NeoError(
						"CONFLICT",
						"There is not enough free disk space for the release",
					);
				await clearPending();
			} catch (error) {
				if (error instanceof NeoError) throw error;
				if (isNoSpace(error))
					throw new NeoError(
						"CONFLICT",
						"There is not enough free disk space for the release",
					);
				throw new NeoError("UNAVAILABLE", "The release could not be saved");
			}
			return {
				result: { ready: true },
				run: async (io) => {
					let done: ReleasePutDone;
					try {
						done = await receive(args, { input: io.input, signal: ctx.signal });
					} catch (error) {
						done = isNoSpace(error)
							? failed(
									"CONFLICT",
									"There is not enough free disk space for the release",
								)
							: failed("INTERNAL", "The release could not be saved");
					}
					if ("failed" in done) await clearPending();
					io.output.write(`${JSON.stringify(done)}\n`);
				},
			};
		},

		async apply(_args, ctx) {
			const helper = deps.helper;
			if (!helper)
				throw new NeoError("UNAVAILABLE", "neo-helper is not available");
			try {
				// the root check: the signature against the keys root owns, the version rules, the room, the contents
				const staged = StageAnswer.parse(
					await helper.call("neo.update.stage", {}, { signal: ctx.signal }),
				);
				const run = RunAnswer.parse(
					await helper.call("neo.update.apply", {}, { signal: ctx.signal }),
				);
				return { runId: run.runId, version: staged.version };
			} catch (error) {
				if (error instanceof NeoError) throw error;
				throw new NeoError("INTERNAL", "The update could not be started");
			} finally {
				await clearPending();
			}
		},

		async rollback(args, ctx) {
			const helper = deps.helper;
			if (!helper)
				throw new NeoError("UNAVAILABLE", "neo-helper is not available");
			try {
				// the helper refuses a release that is not installed here, or the one that runs; a worker has no database to restore
				return RunAnswer.parse(
					await helper.call(
						"neo.update.rollback",
						{ release: args.version, restoreDatabase: false },
						{ signal: ctx.signal },
					),
				);
			} catch (error) {
				if (error instanceof NeoError) throw error;
				throw new NeoError("INTERNAL", "The rollback could not be started");
			}
		},

		async status() {
			const names = await readdir(deps.releasesDir).catch(() => [] as string[]);
			const dated: { name: string; at: number }[] = [];
			for (const name of names) {
				if (name.startsWith(".") || !VERSION_DIR.test(name)) continue;
				const info = await stat(join(deps.releasesDir, name)).catch(() => null);
				if (info?.isDirectory()) dated.push({ name, at: info.mtimeMs });
			}
			dated.sort((a, b) => b.at - a.at);
			let run: ReleaseStatus["run"] = null;
			try {
				const text = await readFile(deps.statusFile, "utf8");
				if (text.length <= 4096) {
					const file = NeoRunStatusFile.parse(JSON.parse(text));
					run = {
						runId: file.runId,
						kind: file.kind,
						state: file.state,
						version: file.version,
						message: file.message,
						reason: file.reason ?? null,
					};
				}
			} catch {
				// no run yet, or a file that is not whole: "none"
			}
			return {
				release: deps.running(),
				installed: dated.slice(0, 20).map((d) => d.name),
				run,
				diskFreeBytes: Math.max(
					0,
					Math.floor(await deps.diskFree(deps.uploadsDir).catch(() => 0)),
				),
			};
		},
	};
}
