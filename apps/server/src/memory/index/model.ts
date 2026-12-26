import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	chmod,
	mkdir,
	open,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";

// The search model: three files, pinned by revision, size and checksum, fetched once by the server (the index process has no
// network) or put into the folder by hand. A file that is not exactly the pinned one is never used. `verified.json` stands in
// the folder only while all of them are.

interface ModelFile {
	name: string;
	bytes: number;
	sha256: string;
}

export const MODEL = {
	id: "granite-107m",
	revision: "d6cffd338414d6a1c1f5decfad5fec62eebc90d5",
	license: "Apache-2.0",
	dims: 384,
	files: [
		{
			name: "model.onnx",
			bytes: 428_102_968,
			sha256:
				"387e6f91dce3c651cb3dc06661d74fb1d3947f20ed9c3ecf49d2b3b77086b954",
		},
		{
			name: "tokenizer.json",
			bytes: 9_081_382,
			sha256:
				"7fc9e475f2ac473f070052d92b0c46ec2b91d9cd672935feb6fd837a65d33f78",
		},
		{
			name: "tokenizer_config.json",
			bytes: 462,
			sha256:
				"740c9d63e16f34a7915b4c2be299db105d1fd2e6753f2a981769a353f8902280",
		},
	] satisfies ModelFile[],
} as const;

const SOURCE =
	"https://huggingface.co/ibm-granite/granite-embedding-107m-multilingual";
/** Kept free on neod's disk beyond what is still to fetch. */
const SPARE = 2 * 1024 ** 3;
const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
/** A wrong file is fetched again only so often before neod's next start: it is large. */
const WRONG_MOST = 3;
/** A download that gives nothing for this long is given up. */
const STALL_MS = 60_000;
const REDIRECTS_MOST = 5;

/** Where the files are below the top folder of the model files. */
export const modelFolder = (dir: string) =>
	join(dir, `${MODEL.id}-${MODEL.revision.slice(0, 8)}`);

export type ModelState = {
	state: "missing" | "downloading" | "ready" | "failed";
	doneBytes: number;
	totalBytes: number;
	reason?: "network" | "checksum" | "disk-full";
};

type Reason = NonNullable<ModelState["reason"]>;

class Failure extends Error {
	constructor(
		readonly reason: Reason,
		readonly code: string = reason,
	) {
		super(reason);
		this.name = "Failure";
	}
}

/** Only https, and only the model's host and the hosts it sends to. */
const allowed = ({ protocol, port, username, password, hostname }: URL) =>
	protocol === "https:" &&
	port === "" &&
	username === "" &&
	password === "" &&
	(hostname === "huggingface.co" ||
		hostname.endsWith(".huggingface.co") ||
		hostname.endsWith(".hf.co"));

const sizeOf = async (path: string) =>
	(await stat(path).catch(() => null))?.size ?? null;

export function createModel(deps: {
	/** The top folder of the model files; it is never removed. */
	dir: string;
	fetch: typeof fetch;
	clock: () => number;
	/** The free bytes of the disk `path` is on. */
	free: (path: string) => Promise<number>;
	log?: (message: string, detail?: Record<string, unknown>) => void;
	retryMs?: number[];
	stallMs?: number;
	/** For tests: files small enough to make. */
	files?: readonly ModelFile[];
}): {
	folder: string;
	state(): ModelState;
	ensure(): Promise<void>;
	stop(): void;
} {
	const files = deps.files ?? MODEL.files;
	const retryMs = deps.retryMs ?? RETRY_MS;
	const folder = modelFolder(deps.dir);
	const verified = join(folder, "verified.json");
	const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);

	let state: ModelState["state"] = "missing";
	let reason: Reason | undefined;
	let doneBytes = 0;
	let running: Promise<void> | undefined;
	let timer: NodeJS.Timeout | undefined;
	let abort = new AbortController();
	let stopped = false;
	let failures = 0;
	let wrong = 0;

	const path = (file: ModelFile) => join(folder, file.name);

	async function hash(file: string) {
		const sum = createHash("sha256");
		for await (const chunk of createReadStream(file)) {
			if (stopped) throw new Failure("network");
			sum.update(chunk as Buffer);
		}
		return sum.digest("hex");
	}

	/** True when the mark of checked files still says what is in the folder. */
	async function marked() {
		try {
			const mark = JSON.parse(await readFile(verified, "utf8")) as {
				files: { name: string; mtime: number; sha256: string }[];
			};
			for (const file of files) {
				const entry = mark.files.find((f) => f.name === file.name);
				const found = await stat(path(file));
				if (
					entry?.sha256 !== file.sha256 ||
					entry.mtime !== found.mtimeMs ||
					found.size !== file.bytes
				)
					return false;
			}
			return true;
		} catch {
			return false;
		}
	}

	/** Written beside and renamed, the owner's alone. */
	async function put(name: string, text: string) {
		const next = join(folder, `${name}.tmp`);
		await writeFile(next, text, { mode: 0o600 });
		await rename(next, join(folder, name));
	}

	async function mark() {
		const entries = [];
		for (const file of files) {
			// a file put there by another user keeps its mode: it can be read, or its checksum would not have held
			await chmod(path(file), 0o600).catch(() => {});
			const { size, mtimeMs } = await stat(path(file));
			entries.push({
				name: file.name,
				size,
				mtime: mtimeMs,
				sha256: file.sha256,
			});
		}
		await put(
			"NOTICE",
			[
				"Granite Embedding 107M Multilingual, by IBM",
				`Source: ${SOURCE}`,
				`Revision: ${MODEL.revision}`,
				`Licence: ${MODEL.license}, https://www.apache.org/licenses/LICENSE-2.0`,
				"",
			].join("\n"),
		);
		await put(
			"verified.json",
			JSON.stringify({ at: deps.clock(), files: entries }),
		);
	}

	/** The response for the file from byte `from` on, after its redirects. */
	async function get(
		name: string,
		from: number,
		signal: AbortSignal,
		aborted: Promise<never>,
	) {
		let at = new URL(`${SOURCE}/resolve/${MODEL.revision}/${name}`);
		for (let hop = 0; hop <= REDIRECTS_MOST; hop++) {
			const response = await Promise.race([
				deps.fetch(at, {
					redirect: "manual",
					signal,
					headers: {
						// the sizes and the range are those of the file as it is
						"accept-encoding": "identity",
						...(from ? { range: `bytes=${from}-` } : {}),
					},
				}),
				aborted,
			]);
			if (![301, 302, 303, 307, 308].includes(response.status)) return response;
			response.body?.cancel().catch(() => {});
			const location = response.headers.get("location");
			if (!location) break;
			at = new URL(location, at);
			if (!allowed(at)) throw new Failure("network", "redirect-refused");
		}
		throw new Failure("network", "redirect");
	}

	/** Fetches into `<name>.part`, going on where it stops, and renames it once the checksum of the whole holds. */
	async function fetchFile(file: ModelFile, before: number) {
		const part = `${path(file)}.part`;
		let have = (await sizeOf(part)) ?? 0;
		doneBytes = before + have;
		if (have < file.bytes) {
			// no wait stands between this and the listener below, so a stop cannot fall between them
			if (stopped) throw new Failure("network");
			abort = new AbortController();
			const { signal } = abort;
			const aborted = new Promise<never>((_, reject) => {
				signal.addEventListener(
					"abort",
					() => reject(new Failure("network", "gave-up")),
					{ once: true },
				);
			});
			aborted.catch(() => {});
			const stall = setTimeout(() => abort.abort(), deps.stallMs ?? STALL_MS);
			try {
				const response = await get(file.name, have, signal, aborted);
				const resumed =
					have > 0 &&
					response.status === 206 &&
					response.headers.get("content-range")?.startsWith(`bytes ${have}-`);
				if (!resumed) {
					if (response.status !== 200) {
						response.body?.cancel().catch(() => {});
						// a range it will not give: the next try starts at the beginning
						if ([206, 416].includes(response.status))
							await rm(part, { force: true });
						throw new Failure("network", `http-${response.status}`);
					}
					have = 0;
				}
				const handle = await open(part, have ? "a" : "w", 0o600);
				const reader = response.body?.getReader();
				try {
					while (reader) {
						const chunk = await Promise.race([reader.read(), aborted]);
						if (chunk.done) break;
						stall.refresh();
						have += chunk.value.length;
						if (have > file.bytes) throw new Failure("checksum", "too-long");
						await handle.writeFile(chunk.value);
						doneBytes = before + have;
					}
				} finally {
					reader?.cancel().catch(() => {});
					await handle.close();
				}
				if (have < file.bytes) throw new Failure("network", "short");
			} finally {
				clearTimeout(stall);
			}
		}
		if ((await hash(part)) !== file.sha256) throw new Failure("checksum");
		await rename(part, path(file));
		doneBytes = before + file.bytes;
	}

	async function fetchMissing() {
		await mkdir(folder, { recursive: true, mode: 0o700 });
		await chmod(folder, 0o700);
		if (await marked()) {
			doneBytes = totalBytes;
			return;
		}
		await rm(verified, { force: true });
		let have = 0;
		let need = 0;
		const missing: ModelFile[] = [];
		for (const file of files) {
			const part = `${path(file)}.part`;
			// what was put here by hand, or checked before and since touched
			if (
				(await sizeOf(path(file))) === file.bytes &&
				(await hash(path(file))) === file.sha256
			) {
				have += file.bytes;
				await rm(part, { force: true });
				continue;
			}
			let started = (await sizeOf(part)) ?? 0;
			if (started > file.bytes) {
				await rm(part, { force: true });
				started = 0;
			}
			missing.push(file);
			need += file.bytes - started;
		}
		doneBytes = have;
		if (missing.length) {
			if ((await deps.free(folder)) < need + SPARE)
				throw new Failure("disk-full");
			state = "downloading";
			for (const file of missing) {
				try {
					await fetchFile(file, have);
				} catch (error) {
					const failed = error as Failure & NodeJS.ErrnoException;
					// kept only when it can be gone on with: not a wrong one, and not on a full disk
					if (failed.reason === "checksum" || failed.code === "ENOSPC") {
						await rm(`${path(file)}.part`, { force: true });
						doneBytes = have;
					}
					throw Object.assign(failed, { file: file.name });
				}
				have += file.bytes;
			}
		}
		await mark();
	}

	async function attempt() {
		clearTimeout(timer);
		try {
			await fetchMissing();
			state = "ready";
			reason = undefined;
			failures = 0;
			wrong = 0;
		} catch (error) {
			if (stopped) {
				state = "missing";
				return;
			}
			const failed = error as Error & {
				reason?: Reason;
				code?: string;
				file?: string;
				cause?: { code?: string };
			};
			state = "failed";
			reason =
				failed.reason ?? (failed.code === "ENOSPC" ? "disk-full" : "network");
			// codes only: a message may quote an address with its signature
			deps.log?.("memory: the search model could not be fetched", {
				reason,
				code: failed.cause?.code ?? failed.code ?? failed.name,
				file: failed.file,
			});
			if (reason === "checksum") wrong += 1;
			if (retryMs.length === 0 || wrong >= WRONG_MOST) return;
			const wait = retryMs[Math.min(failures, retryMs.length - 1)];
			failures += 1;
			timer = setTimeout(() => void ensure(), wait);
			timer.unref();
		}
	}

	function ensure(): Promise<void> {
		if (stopped) return Promise.resolve();
		running ??= attempt().finally(() => {
			running = undefined;
		});
		return running;
	}

	return {
		folder,
		state: () => ({
			state,
			doneBytes,
			totalBytes,
			...(state === "failed" ? { reason } : {}),
		}),
		ensure,
		stop() {
			stopped = true;
			clearTimeout(timer);
			abort.abort();
		},
	};
}
