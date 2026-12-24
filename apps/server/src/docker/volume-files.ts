import { Readable } from "node:stream";
import {
	type DockerDriver,
	parseVolumeHeader,
	parseVolumeListing,
	type VolumeHeader,
} from "@neo/host";
import {
	looksSecret,
	NeoError,
	VOLUME_FILES,
	VOLUME_IMAGE_MISSING,
	type VolumeFileEntry,
	type VolumeFilesListing,
} from "@neo/shared";

/** The most a listing may print before it is cut off (2000 entries of at most 560 characters, with room to spare). */
const LIST_OUTPUT_MAX = 4 * 1024 * 1024;
const HEADER_MAX = 256;
const STDERR_MAX = 4096;
/** Listings at the same time; downloads are held to `VOLUME_FILES.READS_AT_ONCE`. */
const LISTS_AT_ONCE = 4;

/** The caller went away: the container is removed and there is nobody to tell more. */
const stopped = () => new NeoError("UNAVAILABLE", "The read was stopped");

export interface VolumeFilesOptions {
	docker: Pick<DockerDriver, "readVolume" | "volumes">;
	/** The backup tool's image (`NEO_RESTIC_IMAGE`): it has the few programs the reading script uses. */
	image: () => string | undefined;
	listMs?: number;
	readMaxBytes?: number;
	maxEntries?: number;
}

export interface VolumeDownload {
	name: string;
	size: number;
	body: Readable;
	/** Breaks the read off and removes the container. Safe to call more than once. */
	abort(): void;
}

/** What a read said before any file data: how big the file is, or why it cannot be read. */
interface Opened {
	size: number;
	rest: Buffer;
	iterator: AsyncIterator<Buffer | string>;
	kill(): void;
	/** A kill was asked for: the exit may never come. */
	killed(): boolean;
	done: Promise<number | null>;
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

/**
 * Looks into a Docker volume, read only. A throwaway container (the driver's `readVolume`) lists one folder or sends one
 * file; the panel never mounts the volume itself and never uses the Engine socket. The path is checked by the schema, again
 * by the driver and once more by the script (which refuses a path with a link in it).
 */
export class VolumeFiles {
	#reads = 0;
	#lists = 0;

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

	/** Starts a read and takes its first line; the rest of stdout stays with the returned iterator. */
	async #open(
		volume: string,
		path: string,
		op: "list" | "read",
		signal?: AbortSignal,
	): Promise<{ header: VolumeHeader; opened: Opened }> {
		const image = await this.#image();
		if (signal?.aborted) throw stopped();
		const child = this.o.docker.readVolume({
			image,
			volume,
			op,
			path,
			maxEntries: this.o.maxEntries ?? VOLUME_FILES.LIST_MAX_ENTRIES,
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
		const iterator = (child.stdout as Readable)[
			Symbol.asyncIterator
		]() as AsyncIterator<Buffer | string>;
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
							done,
						},
					};
				}
				if (buffered.length > HEADER_MAX) throw this.#startError(stderr);
				// A kill destroys the stream, and the driver closes it under the read when the client outlives the kill: both throw
				// here, and are said as what they were, not as "aborted".
				const next = await iterator.next().catch((error: unknown) => {
					if (killed) return { done: true as const, value: undefined };
					throw error;
				});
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
				"Several folders are being read already; try again in a moment",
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
					const next = await opened.iterator
						.next()
						.catch(() => ({ done: true as const, value: undefined }));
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

	/** Size and name of a file, checked now: the read is started and stopped after its first line. */
	async stat(
		volume: string,
		path: string,
	): Promise<{ name: string; size: number }> {
		await this.#mustExist(volume);
		// A stat starts a container like a listing does, so it takes a listing's place while it runs.
		if (this.#lists >= LISTS_AT_ONCE)
			throw new NeoError(
				"UNAVAILABLE",
				"Several folders are being read already; try again in a moment",
			);
		this.#lists += 1;
		let header: VolumeHeader;
		try {
			const started = await this.#open(volume, path, "read");
			started.opened.kill();
			header = started.header;
		} finally {
			this.#lists -= 1;
		}
		if (header.kind === "error") {
			const [code, message] = refusal[header.code] ?? [
				"INTERNAL",
				"The volume could not be read",
			];
			throw new NeoError(code, message);
		}
		if (header.kind !== "file")
			throw new NeoError("INTERNAL", "The volume could not be read");
		const limit = this.o.readMaxBytes ?? VOLUME_FILES.READ_MAX_BYTES;
		if (header.size > limit)
			throw new NeoError(
				"INVALID",
				`That file is larger than ${Math.floor(limit / 1024 ** 3)} GiB, the most that can be downloaded from a volume`,
			);
		return { name: path.slice(path.lastIndexOf("/") + 1), size: header.size };
	}

	/**
	 * The file as a stream, with its exact size known before the first byte. A file that ends early (it shrank while it was
	 * read) or a read that fails ends the stream with an error, so the browser sees a broken download and not a short file.
	 */
	async download(volume: string, path: string): Promise<VolumeDownload> {
		await this.#mustExist(volume);
		if (this.#reads >= VOLUME_FILES.READS_AT_ONCE)
			throw new NeoError(
				"UNAVAILABLE",
				"Two files are being read from volumes already; try again when one has finished",
			);
		this.#reads += 1;
		let released = false;
		const release = () => {
			if (!released) {
				released = true;
				this.#reads -= 1;
			}
		};
		try {
			const { header, opened } = await this.#open(volume, path, "read");
			if (header.kind === "error") {
				const [code, message] = refusal[header.code] ?? [
					"INTERNAL",
					"The volume could not be read",
				];
				throw new NeoError(code, message);
			}
			if (header.kind !== "file")
				throw new NeoError("INTERNAL", "The volume could not be read");
			const limit = this.o.readMaxBytes ?? VOLUME_FILES.READ_MAX_BYTES;
			if (header.size > limit)
				throw new NeoError(
					"INVALID",
					"That file is too large to download from a volume",
				);
			const size = header.size;
			const generate = async function* () {
				let sent = 0;
				if (opened.rest.length > 0) {
					const part = opened.rest.subarray(0, size);
					sent += part.length;
					yield part;
				}
				while (sent < size) {
					const next = await opened.iterator.next();
					if (next.done) break;
					const chunk =
						typeof next.value === "string"
							? Buffer.from(next.value)
							: next.value;
					const part = chunk.subarray(0, size - sent);
					sent += part.length;
					yield part;
				}
				if (sent < size)
					throw new NeoError("INTERNAL", "The file ended before its size");
			};
			const body = Readable.from(generate(), { objectMode: false });
			const finish = () => {
				opened.kill();
				release();
			};
			body.once("close", finish);
			void opened.done.then(() => release());
			return {
				name: path.slice(path.lastIndexOf("/") + 1),
				size,
				body,
				abort: () => {
					opened.kill();
					body.destroy();
					release();
				},
			};
		} catch (error) {
			release();
			throw error;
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
