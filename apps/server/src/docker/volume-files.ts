import { Readable } from "node:stream";
import {
	type DockerDriver,
	parseVolumeHeader,
	parseVolumeListing,
	type VolumeHeader,
} from "@neo/host";
import {
	FILES,
	looksSecret,
	NeoError,
	VOLUME_COPY_STOPPED,
	VOLUME_FILES,
	VOLUME_IMAGE_MISSING,
	type VolumeCopyOutInput,
	type VolumeCopyOutResult,
	type VolumeFileEntry,
	type VolumeFilesListing,
	type VolumeTextResult,
} from "@neo/shared";
import { textProblem } from "../files/ops.js";
import type { FilesService } from "../files/service.js";

/** The most a listing may print before it is cut off (2000 entries of at most 560 characters, with room to spare). */
const LIST_OUTPUT_MAX = 4 * 1024 * 1024;
const HEADER_MAX = 256;
const STDERR_MAX = 4096;
/** Listings at the same time; downloads are held to `VOLUME_FILES.READS_AT_ONCE`. */
const LISTS_AT_ONCE = 4;

/** How long a reader that has given all it has may take to end by itself, before it is killed. */
const EXIT_MS = 2_000;

/** The caller went away: the container is removed and there is nobody to tell more. */
const stopped = () => new NeoError("UNAVAILABLE", "The read was stopped");
/** A copy that was called off in time: nothing of it is there. */
const copyStopped = () => new NeoError("UNAVAILABLE", VOLUME_COPY_STOPPED);

export interface VolumeFilesOptions {
	docker: Pick<DockerDriver, "readVolume" | "volumes">;
	/** The backup tool's image (`NEO_RESTIC_IMAGE`): it has the few programs the reading script uses. */
	image: () => string | undefined;
	listMs?: number;
	exitMs?: number;
	readMaxBytes?: number;
	maxEntries?: number;
}

export interface VolumeDownload {
	name: string;
	size: number;
	body: Readable;
	/**
	 * Ends the read: a container that still has bytes to give is removed at once; one that has given all of them is left to
	 * end by itself. Resolves when the reader is gone or has been killed. Safe to call more than once.
	 */
	abort(): Promise<void>;
	/** The read ended by itself before it had given `size` bytes. */
	short(): boolean;
	/** All `size` bytes have been taken from the stream. */
	given(): boolean;
}

/** What a read said before any file data: how big the file is, or why it cannot be read. */
interface Opened {
	size: number;
	rest: Buffer;
	iterator: AsyncIterator<Buffer | string>;
	kill(): void;
	/** A kill was asked for: the exit may never come. */
	killed(): boolean;
	/** Kills, and closes the output here too: a client that has ended already is not killed, and its output may stay open. */
	giveUp(): void;
	done: Promise<number | null>;
	/** All the bytes are here: a caller that goes from now on does not kill the reader, which is about to end. */
	complete(): void;
}

/**
 * For a reader that has given all it has: it ends by itself in a moment, and `--rm` removes its container, so it is not
 * killed as well (a kill removes the container by name, twice). Resolves when it is gone, or when it was killed
 * because it did not go.
 */
function letEnd(opened: Opened, ms: number): Promise<void> {
	opened.complete();
	// whatever is behind the last byte is read away, so that the end of the output is seen
	void (async () => {
		while (!(await opened.iterator.next()).done);
	})().catch(() => {});
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			opened.kill();
			resolve();
		}, ms);
		timer.unref();
		void opened.done.then(() => {
			clearTimeout(timer);
			resolve();
		});
	});
}

const refusal: Record<string, [NeoError["code"], string]> = {
	NOT_FOUND: ["NOT_FOUND", "That path is not in the volume"],
	LINK: [
		"INVALID",
		"That path goes through a link; links in a volume are not followed",
	],
	NOT_DIR: ["INVALID", "That is not a folder"],
	NOT_FILE: ["INVALID", "That is not a regular file"],
	BAD_OP: ["INTERNAL", "The volume could not be read"],
};

/** What the header of a read of one file says, or why the file cannot be read. */
function fileHeader(header: VolumeHeader): { size: number; version: string } {
	if (header.kind === "error") {
		const [code, message] = refusal[header.code] ?? [
			"INTERNAL",
			"The volume could not be read",
		];
		throw new NeoError(code, message);
	}
	if (header.kind !== "file")
		throw new NeoError("INTERNAL", "The volume could not be read");
	return header;
}

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * Looks into a Docker volume, read only. A throwaway container (the driver's `readVolume`) lists one folder or sends one
 * file; the panel never mounts the volume itself and never uses the Engine socket. The path is checked by the schema, again
 * by the driver and once more by the script (which refuses a path with a link in it).
 */
export class VolumeFiles {
	#reads = 0;
	#lists = 0;
	/** Reads that have given all they have and wait for their reader to end; each resolves when its place is free. */
	readonly #ending = new Set<Promise<void>>();
	/** The copies that "Stop" can reach, by the key each was started under. */
	readonly #stops = new Map<string, AbortController>();

	constructor(private readonly o: VolumeFilesOptions) {}

	async #image(): Promise<string> {
		const image = this.o.image();
		if (!image) throw new NeoError("UNAVAILABLE", VOLUME_IMAGE_MISSING.unset);
		return image;
	}

	/** A name that is not a volume would be made by `docker run` as an empty one: look first. */
	async #mustExist(volume: string): Promise<void> {
		const volumes = await this.o.docker.volumes();
		if (!volumes.some((v) => v.name === volume))
			throw new NeoError("NOT_FOUND", "No such volume");
	}

	#startError(stderr: string): NeoError {
		if (
			/No such image|Unable to find image|pull access denied|not found/i.test(
				stderr,
			)
		)
			return new NeoError("UNAVAILABLE", VOLUME_IMAGE_MISSING.absent);
		if (
			/Cannot connect to the Docker daemon|Is the docker daemon running/i.test(
				stderr,
			)
		)
			return new NeoError("UNAVAILABLE", "Docker is not running");
		const line =
			stderr
				.split("\n")
				.map((l) => l.trim())
				.find((l) => l.length > 0) ?? "";
		return new NeoError(
			"INTERNAL",
			`The volume could not be read${line ? ` (${line.slice(0, 200)})` : ""}`,
		);
	}

	/**
	 * The next chunk of a reader. One that says nothing at all, no bytes and no end, for as long as a listing may take is
	 * given up, and the wait for it ends. Only the wait for the reader is counted: a slow writer or a paused player takes
	 * as long as it likes.
	 */
	#next(
		iterator: AsyncIterator<Buffer | string>,
		giveUp: () => void,
	): Promise<IteratorResult<Buffer | string>> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				giveUp();
				reject(new NeoError("UNAVAILABLE", "Reading the volume took too long"));
			}, this.o.listMs ?? VOLUME_FILES.LIST_MS);
			timer.unref();
			iterator
				.next()
				.then(resolve, reject)
				.finally(() => clearTimeout(timer));
		});
	}

	/** Starts a read and takes its first line; the rest of stdout stays with the returned iterator. */
	async #open(
		volume: string,
		path: string,
		op: "list" | "read" | "range",
		signal?: AbortSignal,
		part?: { start: number; size: number },
	): Promise<{ header: VolumeHeader; opened: Opened }> {
		const image = await this.#image();
		if (signal?.aborted) throw stopped();
		const child = this.o.docker.readVolume({
			image,
			volume,
			op,
			path,
			maxEntries: this.o.maxEntries ?? VOLUME_FILES.LIST_MAX_ENTRIES,
			...(part ? { offset: part.start, length: part.size } : {}),
		});
		let stderr = "";
		child.stderr?.on("data", (chunk: Buffer | string) => {
			if (stderr.length < STDERR_MAX) stderr += chunk.toString("utf8");
		});
		let exitCode: number | null | undefined;
		const done = new Promise<number | null>((resolve) =>
			child.onExit((code) => {
				exitCode = code;
				resolve(code);
			}),
		);
		let killed = false;
		const kill = () => {
			if (killed) return;
			killed = true;
			if (exitCode === undefined) child.kill();
		};
		signal?.addEventListener("abort", kill, { once: true });
		const stdout = child.stdout as Readable;
		const iterator = stdout[Symbol.asyncIterator]() as AsyncIterator<
			Buffer | string
		>;
		const giveUp = () => {
			kill();
			stdout.destroy();
		};
		const timer = setTimeout(kill, this.o.listMs ?? VOLUME_FILES.LIST_MS);
		timer.unref();
		try {
			let buffered = Buffer.alloc(0);
			for (;;) {
				const at = buffered.indexOf(0x0a);
				if (at >= 0) {
					const line = buffered.subarray(0, at).toString("utf8");
					const header = parseVolumeHeader(line);
					if (!header) throw this.#startError(`${line}\n${stderr}`);
					return {
						header,
						opened: {
							size: header.kind === "file" ? header.size : 0,
							rest: buffered.subarray(at + 1),
							iterator,
							kill,
							killed: () => killed,
							giveUp,
							done,
							complete: () => signal?.removeEventListener("abort", kill),
						},
					};
				}
				if (buffered.length > HEADER_MAX) throw this.#startError(stderr);
				// A kill destroys the stream, and the driver closes it under the read when the client outlives the kill: both throw
				// here, and are said as what they were, not as "aborted".
				const next = await this.#next(iterator, giveUp).catch(
					(error: unknown) => {
						if (killed) return { done: true as const, value: undefined };
						throw error;
					},
				);
				if (next.done) {
					// after a kill nothing depends on the exit, which a stuck client may never give
					if (!killed) await done;
					if (signal?.aborted) throw stopped();
					throw killed
						? new NeoError("UNAVAILABLE", "Reading the volume took too long")
						: this.#startError(stderr);
				}
				buffered = Buffer.concat([
					buffered,
					typeof next.value === "string" ? Buffer.from(next.value) : next.value,
				]);
			}
		} catch (error) {
			kill();
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	/** `signal`: the caller's; a listing nobody waits for any more stops its container. */
	async list(
		volume: string,
		path: string,
		signal?: AbortSignal,
	): Promise<VolumeFilesListing> {
		if (signal?.aborted) throw stopped();
		await this.#mustExist(volume);
		if (this.#lists >= LISTS_AT_ONCE)
			throw new NeoError(
				"UNAVAILABLE",
				"Several files or folders are being read already; try again in a moment",
			);
		this.#lists += 1;
		try {
			const { header, opened } = await this.#open(volume, path, "list", signal);
			const timer = setTimeout(
				opened.kill,
				this.o.listMs ?? VOLUME_FILES.LIST_MS,
			);
			timer.unref();
			try {
				if (header.kind === "error") {
					const [code, message] = refusal[header.code] ??
						refusal.BAD_OP ?? ["INTERNAL", "The volume could not be read"];
					throw new NeoError(code, message);
				}
				if (header.kind !== "list")
					throw new NeoError("INTERNAL", "The volume could not be read");
				let text = opened.rest.toString("utf8");
				let size = opened.rest.length;
				if (size > LIST_OUTPUT_MAX)
					throw new NeoError("INTERNAL", "The listing was too large");
				for (;;) {
					// A stream that is destroyed under the loop (the time limit killed the container) ends the listing.
					const next = await this.#next(opened.iterator, opened.giveUp).catch(
						() => ({ done: true as const, value: undefined }),
					);
					if (next.done) break;
					const chunk =
						typeof next.value === "string"
							? Buffer.from(next.value)
							: next.value;
					size += chunk.length;
					if (size > LIST_OUTPUT_MAX)
						throw new NeoError("INTERNAL", "The listing was too large");
					text += chunk.toString("utf8");
				}
				if (!opened.killed()) await opened.done;
				if (signal?.aborted) throw stopped();
				const lines = text.split("\n");
				if (lines.at(-1) === "") lines.pop();
				const parsed = parseVolumeListing(lines);
				const entries: VolumeFileEntry[] = parsed.entries
					.map((e) => ({
						...e,
						secret: e.type === "file" && looksSecret(e.name),
					}))
					.sort((a, b) => a.name.localeCompare(b.name));
				return {
					volume,
					path,
					entries,
					truncated: parsed.truncated,
					unshown: parsed.unshown,
				};
			} catch (error) {
				// A listing the timer cut off ends without its END: say what happened.
				if (
					error instanceof NeoError &&
					error.code === "INTERNAL" &&
					/cut off/.test(error.message)
				)
					throw new NeoError("UNAVAILABLE", "Reading the folder took too long");
				throw error;
			} finally {
				clearTimeout(timer);
				opened.kill();
			}
		} finally {
			this.#lists -= 1;
		}
	}

	#readMax(): number {
		return this.o.readMaxBytes ?? VOLUME_FILES.READ_MAX_BYTES;
	}

	/**
	 * Takes one of the places of downloads (a download, an opened text, a copy out); the function returned gives it back.
	 * Where none is free but a finished read still waits for its reader to end, this waits for that place.
	 */
	async #takeRead(): Promise<() => void> {
		while (this.#reads >= VOLUME_FILES.READS_AT_ONCE && this.#ending.size > 0)
			await Promise.race(this.#ending);
		if (this.#reads >= VOLUME_FILES.READS_AT_ONCE)
			throw new NeoError(
				"UNAVAILABLE",
				"Two files are being read from volumes already; try again when one has finished",
			);
		this.#reads += 1;
		let released = false;
		return () => {
			if (!released) {
				released = true;
				this.#reads -= 1;
			}
		};
	}

	/** Gives a download's place back once its reader is gone. */
	#backWhen(gone: Promise<void>, release: () => void): Promise<void> {
		const freed: Promise<void> = gone.then(() => {
			release();
			this.#ending.delete(freed);
		});
		this.#ending.add(freed);
		return freed;
	}

	/**
	 * Name, size and version of a file, checked now: the read is started and stopped after its first line. `max`: the most
	 * the caller can use, with `tooLarge` as the refusal (null: any size, for a player, which reads in pieces).
	 */
	async stat(
		volume: string,
		path: string,
		options: {
			max?: number | null;
			tooLarge?: string;
			/** The caller's: a link nobody waits for any more stops its container. */
			signal?: AbortSignal | undefined;
		} = {},
	): Promise<{ name: string; size: number; version: string }> {
		await this.#mustExist(volume);
		// A stat starts a container like a listing does, so it takes a listing's place while it runs.
		if (this.#lists >= LISTS_AT_ONCE)
			throw new NeoError(
				"UNAVAILABLE",
				"Several files or folders are being read already; try again in a moment",
			);
		this.#lists += 1;
		let header: VolumeHeader;
		try {
			const started = await this.#open(volume, path, "read", options.signal);
			started.opened.kill();
			header = started.header;
		} finally {
			this.#lists -= 1;
		}
		const { size, version } = fileHeader(header);
		const max = options.max === undefined ? this.#readMax() : options.max;
		if (max !== null && size > max)
			throw new NeoError(
				"INVALID",
				options.tooLarge ??
					`That file is larger than ${Math.floor(max / 1024 ** 3)} GiB, the most that can be downloaded from a volume`,
			);
		return { name: baseName(path), size, version };
	}

	/**
	 * A file's text for the editor, by the rules of Files. It takes a download's place. A file too large for the editor is
	 * not read: the container is ended at the header.
	 */
	async text(
		volume: string,
		path: string,
		signal?: AbortSignal,
	): Promise<VolumeTextResult> {
		if (signal?.aborted) throw stopped();
		await this.#mustExist(volume);
		const release = await this.#takeRead();
		// set once all of the file is here: the reader is then left to end, and holds its place until it has
		let ending: Promise<void> | undefined;
		try {
			const { header, opened } = await this.#open(volume, path, "read", signal);
			const timer = setTimeout(
				opened.kill,
				this.o.listMs ?? VOLUME_FILES.LIST_MS,
			);
			timer.unref();
			try {
				const { size } = fileHeader(header);
				if (size > FILES.MAX_EDIT_BYTES) return { kind: "toolarge", size };
				const chunks = [opened.rest];
				let got = opened.rest.length;
				while (got < size) {
					const next = await this.#next(opened.iterator, opened.giveUp).catch(
						(error: unknown) => {
							if (opened.killed())
								return { done: true as const, value: undefined };
							throw error;
						},
					);
					if (next.done) break;
					const chunk =
						typeof next.value === "string"
							? Buffer.from(next.value)
							: next.value;
					chunks.push(chunk);
					got += chunk.length;
				}
				if (got >= size) ending = letEnd(opened, this.o.exitMs ?? EXIT_MS);
				if (signal?.aborted) throw stopped();
				if (got < size)
					throw opened.killed()
						? new NeoError("UNAVAILABLE", "Reading the file took too long")
						: new NeoError("CONFLICT", "The file changed while it was read");
				const content = Buffer.concat(chunks).subarray(0, size);
				const problem = textProblem(content);
				if (problem !== null) return { kind: problem, size };
				return { kind: "text", content: content.toString("utf8"), size };
			} finally {
				clearTimeout(timer);
				if (!ending) opened.kill();
			}
		} finally {
			if (ending) void this.#backWhen(ending, release);
			else release();
		}
	}

	/**
	 * The `size` bytes after the header as a stream. A read that gives fewer ends the stream with an error, so whoever takes
	 * it sees a broken transfer and not a short file. `release` runs when the container is over.
	 */
	#bytes(
		name: string,
		size: number,
		opened: Opened,
		/** Gives the download's place back; a player's piece has none here. */
		release?: () => void,
	): VolumeDownload {
		let short = false;
		let sent = 0;
		const count = (part: Buffer) => {
			sent += part.length;
			if (sent >= size) opened.complete();
			return part;
		};
		// given up here for saying nothing: that kill is not a caller's, the read is short
		let silent = false;
		const giveUp = () => {
			silent = true;
			opened.giveUp();
		};
		const more = () =>
			// an output that fails is a reader that gives no more, like one that ends
			this.#next(opened.iterator, giveUp).catch(() => ({
				done: true as const,
				value: undefined,
			}));
		const generate = async function* () {
			if (opened.rest.length > 0) yield count(opened.rest.subarray(0, size));
			while (sent < size) {
				const next = await more();
				if (next.done) break;
				const chunk =
					typeof next.value === "string" ? Buffer.from(next.value) : next.value;
				yield count(chunk.subarray(0, size - sent));
			}
			if (sent < size) {
				// Not a stream this server ended itself: the container stopped or fell silent, or the file shrank.
				short = silent || !opened.killed();
				throw new NeoError("INTERNAL", "The file ended before its size");
			}
		};
		const exitMs = this.o.exitMs ?? EXIT_MS;
		let ending: Promise<void> | undefined;
		// Once: a reader that still has bytes to give is killed, one that has given them all is left to end.
		const end = () => {
			if (ending) return ending;
			if (sent < size) {
				opened.kill();
				release?.();
				ending = Promise.resolve();
			} else {
				const gone = letEnd(opened, exitMs);
				ending = release ? this.#backWhen(gone, release) : gone;
			}
			return ending;
		};
		const body = Readable.from(generate(), { objectMode: false });
		body.once("close", () => void end());
		void opened.done.then(() => release?.());
		return {
			name,
			size,
			body,
			short: () => short,
			given: () => sent >= size,
			abort: () => {
				const gone = end();
				body.destroy();
				return gone;
			},
		};
	}

	/**
	 * The whole file as a stream, with its exact size known before the first byte. It takes a download's place until the
	 * container is over.
	 */
	async download(
		volume: string,
		path: string,
		signal?: AbortSignal,
	): Promise<VolumeDownload> {
		await this.#mustExist(volume);
		const release = await this.#takeRead();
		try {
			const { header, opened } = await this.#open(volume, path, "read", signal);
			try {
				const { size } = fileHeader(header);
				if (size > this.#readMax())
					throw new NeoError(
						"INVALID",
						"That file is too large to download from a volume",
					);
				return this.#bytes(baseName(path), size, opened, release);
			} catch (error) {
				opened.kill();
				throw error;
			}
		} catch (error) {
			release();
			throw error;
		}
	}

	/**
	 * One piece of a file for a player or a PDF viewer, and only of the version its link was made for: a file that is not
	 * that version any more is an error before the first byte, never a mix of two. The caller counts these
	 * (`VIEWS_AT_ONCE`): a player takes no download's place.
	 */
	async view(
		volume: string,
		path: string,
		of: { size: number; version: string },
		part: { start: number; size: number },
		signal?: AbortSignal,
	): Promise<VolumeDownload> {
		await this.#mustExist(volume);
		const { header, opened } = await this.#open(
			volume,
			path,
			"range",
			signal,
			part,
		);
		try {
			const now = fileHeader(header);
			if (now.size !== of.size || now.version !== of.version)
				throw new NeoError(
					"CONFLICT",
					"The file changed since it was opened; open it again",
				);
			return this.#bytes(baseName(path), part.size, opened);
		} catch (error) {
			opened.kill();
			throw error;
		}
	}

	/**
	 * The signal of one copy: it ends with the caller's (`signal`), or by `stopCopy` with the same key. A stop is a call of
	 * its own so that the copy's call stays open and says what happened. `done` forgets the key.
	 */
	stoppable(
		key: string,
		signal?: AbortSignal,
	): { signal: AbortSignal; done(): void } {
		const stop = new AbortController();
		this.#stops.set(key, stop);
		return {
			signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
			done: () => void this.#stops.delete(key),
		};
	}

	stopCopy(key: string): void {
		this.#stops.get(key)?.abort();
	}

	/**
	 * Copies a file into a folder of this server through the Files service: the login user writes it, under a temporary name
	 * that becomes `name` only when all of it is there. Nothing is replaced. The size is known before the first byte is
	 * written, and a read that breaks off leaves nothing behind.
	 *
	 * `signal` stops the copy as long as the volume has not given every byte: nothing is left then, and the error says so.
	 * After that the writer has, or is about to have, the whole file and puts it in place whatever is done to it: the stop
	 * is too late, the writer's answer is waited for, and that is what the caller is told.
	 */
	async copyOut(
		input: VolumeCopyOutInput,
		into: Pick<FilesService, "upload" | "stat" | "maxUploadBytes">,
		signal?: AbortSignal,
	): Promise<VolumeCopyOutResult> {
		// Looked at before anything is read: a name that is taken, or a folder that is not reached, starts no container. The
		// helper refuses a taken name itself too, should one appear in between.
		const to = `${input.dir === "/" ? "" : input.dir}/${input.name}`;
		const taken = await into.stat(to).then(
			() => true,
			(error: unknown) => {
				if (error instanceof NeoError && error.code === "NOT_FOUND")
					return false;
				throw error;
			},
		);
		if (taken) throw new NeoError("CONFLICT", "Already exists");
		const source = await this.download(input.volume, input.path, signal).catch(
			(error: unknown) => {
				throw signal?.aborted ? copyStopped() : error;
			},
		);
		// The writer's own signal: it ends with `signal` only while the writer cannot have the whole file.
		const off = new AbortController();
		const stop = () => {
			if (!source.given()) off.abort();
		};
		signal?.addEventListener("abort", stop, { once: true });
		if (signal?.aborted) stop();
		// an upload that is refused never reads it, and a stream nobody listens to must not be able to end the process
		source.body.on("error", () => {});
		try {
			if (source.size > into.maxUploadBytes)
				throw new NeoError(
					"INVALID",
					"That file is larger than the most that can be copied out of a volume (the upload limit of Files)",
				);
			return await into.upload({
				dir: input.dir,
				name: input.name,
				size: source.size,
				overwrite: false,
				stream: source.body,
				signal: off.signal,
			});
		} catch (error) {
			if (off.signal.aborted) throw copyStopped();
			if (source.short())
				throw new NeoError(
					"UNAVAILABLE",
					"The file could not be read from the volume to its end; nothing was copied",
				);
			throw error;
		} finally {
			signal?.removeEventListener("abort", stop);
			source.abort();
		}
	}
}

/** Remembers which volumes a session has looked into, so that opening one is audited once (not once per folder). */
export class FirstListings {
	readonly #seen = new Set<string>();

	/** True the first time `session` looks into `volume`. */
	first(session: string, volume: string): boolean {
		const key = `${session}\n${volume}`;
		if (this.#seen.has(key)) return false;
		if (this.#seen.size >= 5000) this.#seen.clear();
		this.#seen.add(key);
		return true;
	}
}
