import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	READY_SYSTEMS,
	type ReadyArch,
	type ReadySystem,
	type ReadySystemId,
	type Regional,
	utcDay,
} from "@neo/shared";
import {
	type Checksum,
	ChecksumError,
	DownloadError,
	type FetchOptions,
	type fetchToFile,
} from "../iso/download.js";
import { ALMALINUX_9, type MakerKey, ROCKY_9, UBUNTU } from "./maker-keys.js";
import { signedAt } from "./openpgp.js";

// Fetches a ready system: the maker's checksum file, the signature over it where the maker makes one, then the image, which has to have the
// checksum. Nothing of it can be said by a client: it names a system of the list, and everything else is in the code.

const KEYS: Record<ReadySystemId, MakerKey | null> = {
	"debian-13": null,
	"debian-12": null,
	"ubuntu-26.04": UBUNTU,
	"ubuntu-24.04": UBUNTU,
	"almalinux-9": ALMALINUX_9,
	"rocky-9": ROCKY_9,
};
const MAX_LIST_BYTES = 1024 * 1024;

export const readySystem = (id: ReadySystemId): ReadySystem =>
	READY_SYSTEMS.find((s) => s.id === id) as ReadySystem;

/**
 * The checksum of `file` in a maker's list: `<hash>  <file>`, `<hash> *<file>`, or `SHA256 (<file>) = <hash>`. There has to be exactly one
 * line for exactly this name.
 */
export function checksumIn(
	list: string,
	file: string,
	algo: Checksum["algo"],
): string {
	const digits = algo === "sha256" ? 64 : 128;
	const found = list.split(/\r?\n/).flatMap((line) => {
		const plain = /^([0-9a-fA-F]+) [ *](.+)$/.exec(line);
		if (plain) return plain[2] === file ? [plain[1] as string] : [];
		const named = /^(SHA\d+) \((.+)\) = ([0-9a-fA-F]+)$/.exec(line);
		return named?.[2] === file && named[1]?.toLowerCase() === algo
			? [named[3] as string]
			: [];
	});
	const [hash] = found;
	if (found.length !== 1 || hash?.length !== digits)
		throw new DownloadError(
			`The maker's list has no single checksum for ${file}`,
		);
	return hash.toLowerCase();
}

export interface ReadyFetch {
	fetch: typeof fetchToFile;
	/** Where the two small files lie for a moment: `<dir>/dl-<id>.<...>.part`. */
	dir: string;
	id: string;
	signal: AbortSignal;
	/** Called when the list is checked and the image is next. */
	onList(): void;
	onProgress: FetchOptions["onProgress"];
	maxBytes: number;
	now: () => number;
	/** The time of the newest list of this system that neod has used. */
	newest?: number | undefined;
	/** The owner's form of a date, for what is said about the list. */
	regional: Regional;
}

const DAY_MS = 24 * 3_600_000;

/** How old the maker's list is, for the job's log. */
export function listAge(at: number, now: number, regional: Regional): string {
	const days = Math.max(0, Math.floor((now - at) / DAY_MS));
	return `The maker's list is from ${utcDay(at, regional)}, ${days === 1 ? "1 day" : `${days} days`} ago`;
}

/** Fetches the image of `id` into `target`. Throws, and leaves nothing, when a signature or a checksum does not fit. */
export async function fetchReady(
	id: ReadySystemId,
	arch: ReadyArch,
	target: string,
	o: ReadyFetch,
): Promise<
	Awaited<ReturnType<typeof fetchToFile>> & {
		/** When the maker signed the list; where nobody signs it, the time the server says it has. */
		listAt: number | null;
	}
> {
	const system = readySystem(id);
	const key = KEYS[id];
	// a system that is said to be signed has a key here, and the other way round
	if ((key === null) !== (system.signature === null))
		throw new Error(`the key of ${id} is missing`);
	const word = system.arch[arch];
	const folder = new URL(system.folder.replace("<arch>", word));
	const file = system.file.replace("<arch>", word);

	const small = async (name: string, what: string) => {
		const path = join(o.dir, `dl-${o.id}.${what}.part`);
		try {
			const { lastModified } = await o.fetch(new URL(name, folder), path, {
				allowLan: false,
				maxBytes: MAX_LIST_BYTES,
				signal: o.signal,
				onProgress: () => {},
				// Where no signature covers the list, only the maker's own server is asked for it, not a mirror.
				...(system.signature ? {} : { hosts: [folder.hostname] }),
			});
			return { bytes: await readFile(path), lastModified };
		} finally {
			await rm(path, { force: true });
		}
	};
	const wanted = async () => {
		const list = await small(system.checksums, "sums");
		let listAt = list.lastModified;
		if (system.signature && key) {
			const signature = await small(system.signature, "sig").catch(
				(error: unknown) => {
					throw o.signal.aborted
						? error
						: new DownloadError(
								`The signature of ${system.label} could not be fetched, so the image is not used: ${error instanceof Error ? error.message : "unknown error"}`,
							);
				},
			);
			listAt = signedAt(list.bytes, signature.bytes, key, o.now());
			if (listAt === null)
				throw new DownloadError(
					`The list of checksums of ${system.label} is not signed by its maker, so the image is not used`,
				);
			const now = o.now();
			if (listAt > now + DAY_MS)
				throw new DownloadError(
					`The list of checksums of ${system.label} was signed on ${utcDay(listAt, o.regional)}, but by the clock of this computer it is ${utcDay(now, o.regional)}, so the image is not used. Set the clock, and try again`,
				);
			// a mirror, or somebody in between, can serve an old list with its good signature, and with it an image with known holes
			if (o.newest !== undefined && listAt < o.newest)
				throw new DownloadError(
					`The list of ${system.label} is from ${utcDay(listAt, o.regional)}, older than the one neod has seen before (${utcDay(o.newest, o.regional)}), so the image is not used. Try again later. If the maker has taken a newer build back, fetch the image by its address, with the checksum from the maker's own page`,
				);
		}
		return {
			sum: checksumIn(list.bytes.toString("utf8"), file, system.algo),
			listAt,
		};
	};
	const image = (hex: string) =>
		o.fetch(new URL(file, folder), target, {
			allowLan: false,
			maxBytes: o.maxBytes,
			signal: o.signal,
			onProgress: o.onProgress,
			expected: { algo: system.algo, hex },
		});

	const first = await wanted();
	o.onList();
	try {
		return { ...(await image(first.sum)), listAt: first.listAt };
	} catch (error) {
		// The maker may have put a new build there in the meantime: then its list says another checksum now, and that one is tried once.
		if (!(error instanceof ChecksumError)) throw error;
		const second = await wanted();
		if (second.sum === first.sum) throw error;
		return { ...(await image(second.sum)), listAt: second.listAt };
	}
}
