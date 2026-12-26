// The update feed (spec 3.7 "Feed"): reads GitHub's list of releases, finds the newest signed build this host may take, and downloads
// it. Everything the feed says is untrusted until `verifyRelease` has checked the manifest with a key the host trusts; the notes
// shown (of the offer, and of the releases it skips) come only from a verified manifest. No token is sent and no header or body
// says anything about this host; which files are asked for does not follow from the version that runs while the newest build can
// be installed over it. Every request: https only, one of the GitHub hosts, at most 3 redirects (each checked again), a timeout
// for the answer, and a byte cap enforced while reading. The list, manifests and signatures also have a time limit for the body.
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
	candidateVerdict,
	channelOf,
	channelTakes,
	compareRelease,
	manifestName,
	NEO_RELEASE,
	type NeoUpdateBlocked,
	type NeoUpdateCheck,
	PROJECT,
	type ReleaseArch,
	type ReleaseChannel,
	signatureName,
	tarballName,
	type UpdateChannel,
} from "@neo/shared";
import { releaseCheckMessage, verifyRelease } from "./release-check.js";
import { type ReleaseKey, SignatureError } from "./signature.js";
import {
	loadNotes,
	pickSkipped,
	type SkippedRef,
	skippedRows,
} from "./skipped.js";

const REQUEST_MS = 15_000;
const MAX_REDIRECTS = 3;
const VERIFY_AT_MOST = 5;
const PER_PAGE = 30;
const USER_AGENT = "neod-update-check";
const API_HOST = "api.github.com";
/** Where a redirect may lead (and where an asset may start): the hosts of GitHub's release downloads. */
const REDIRECT_HOSTS = new Set([
	"github.com",
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
	API_HOST,
]);

export interface ReleaseFeedDeps {
	fetch: typeof fetch;
	/** `owner/name`; the default is the project's repository. */
	repo?: string;
	/** The keys this host trusts, read fresh (they are files). */
	keys: () => Promise<ReleaseKey[]>;
	channel: () => UpdateChannel;
	running: () => { version: string; migrations: number };
	/** The highest version installed here through the helper (root's `highest.json`); null when none. */
	highest: () => Promise<string | null>;
	hostArch: ReleaseArch | null;
	clock: () => number;
}

export interface FeedCandidate {
	version: string;
	channel: ReleaseChannel;
	size: number;
	sha256: string;
	manifest: string;
	signature: string;
	keyId: string;
}

export interface ReleaseFeed {
	/**
	 * Looks at the feed once, one look at a time. Never throws: a failure is `{ ok: false, error }` with what was known before
	 * kept. `onOffer` gets what was found as soon as the offer is proven, before the notes of the skipped releases are loaded
	 * (their rows say `loading`); the answer is the same with them filled in.
	 */
	check(onOffer?: (offer: NeoUpdateCheck) => void): Promise<NeoUpdateCheck>;
	/** Downloads the tarball of a candidate to `into`; the bytes are capped at the manifest's size. Returns its size and SHA-256. */
	download(
		candidate: Pick<FeedCandidate, "version" | "size">,
		into: string,
		onProgress: (bytes: number) => void,
	): Promise<{ bytes: number; sha256: string }>;
}

class FeedError extends Error {
	constructor(
		message: string,
		readonly retryAfter?: number,
	) {
		super(message);
		this.name = "FeedError";
	}
}

interface Listed {
	version: string;
	channel: ReleaseChannel;
	published: string;
	urls: { tarball: string; manifest: string; signature: string };
}

interface Listing {
	/** The builds that could be installed here: all three files are there. Newest first. */
	items: Listed[];
	/** Every release the channel takes, with or without its files (the ones an update may skip). */
	releases: SkippedRef[];
	/** Every version of the page, of any channel. */
	versions: string[];
	/** The page was full: GitHub may have more releases than it holds. */
	full: boolean;
	/** The list's tag, to ask next time whether it changed. */
	tag: string | null;
}

const TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

export function createReleaseFeed(deps: ReleaseFeedDeps): ReleaseFeed {
	const repo = deps.repo ?? PROJECT.repo;
	const downloads = `https://github.com/${repo}/releases/download/`;
	/** A list's tag with what came of it: kept only when everything of that list was proven to the end. */
	let proven: { tag: string; result: NeoUpdateCheck } | null = null;
	/** What the last look that worked found. */
	let last: NeoUpdateCheck | null = null;
	/** The looks, one behind the other; `newest` ends what the one asked for before it still loads for notes. */
	let queue: Promise<unknown> = Promise.resolve();
	let newest: AbortController | null = null;
	let backoffUntil = 0;
	let urls = new Map<string, string>();

	/** One request with the redirect rules; the body is not read yet. */
	async function get(
		start: string,
		headers: Record<string, string>,
		stop?: AbortSignal,
	): Promise<Response> {
		let url = new URL(start);
		for (let hop = 0; ; hop += 1) {
			if (
				url.protocol !== "https:" ||
				!REDIRECT_HOSTS.has(url.hostname) ||
				url.port !== "" ||
				url.username !== "" ||
				url.password !== ""
			)
				throw new FeedError("The feed pointed to an address neod does not use");
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), REQUEST_MS);
			let res: Response;
			try {
				res = await deps.fetch(url.toString(), {
					headers,
					redirect: "manual",
					signal: stop
						? AbortSignal.any([controller.signal, stop])
						: controller.signal,
				});
			} catch {
				throw new FeedError("GitHub could not be reached");
			} finally {
				clearTimeout(timer);
			}
			if (res.status >= 300 && res.status < 400 && res.status !== 304) {
				const location = res.headers.get("location");
				await res.body?.cancel().catch(() => undefined);
				if (!location || hop >= MAX_REDIRECTS)
					throw new FeedError("GitHub redirected too often");
				try {
					url = new URL(location, url);
				} catch {
					throw new FeedError(
						"The feed pointed to an address neod does not use",
					);
				}
				continue;
			}
			return res;
		}
	}

	/** The body, read with a cap and a time limit: more bytes than `max`, too long, or `stop` end the read. */
	async function body(
		res: Response,
		max: number,
		stop?: AbortSignal,
	): Promise<Buffer> {
		const declared = Number(res.headers.get("content-length") ?? "0");
		if (declared > max) {
			await res.body?.cancel().catch(() => undefined);
			throw new FeedError("An answer of GitHub was larger than allowed");
		}
		const chunks: Buffer[] = [];
		let seen = 0;
		const reader = res.body?.getReader();
		if (!reader) return Buffer.alloc(0);
		let ended = false;
		const end = () => {
			ended = true;
			void reader.cancel().catch(() => undefined);
		};
		const timer = setTimeout(end, REQUEST_MS);
		stop?.addEventListener("abort", end, { once: true });
		if (stop?.aborted) end();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				seen += value.length;
				if (seen > max) {
					await reader.cancel().catch(() => undefined);
					throw new FeedError("An answer of GitHub was larger than allowed");
				}
				chunks.push(Buffer.from(value));
			}
		} finally {
			clearTimeout(timer);
			stop?.removeEventListener("abort", end);
		}
		// a read that was ended ends like a whole one
		if (ended) throw new FeedError("GitHub did not finish its answer in time");
		return Buffer.concat(chunks);
	}

	function limited(res: Response): void {
		if (
			(res.status === 403 || res.status === 429) &&
			(res.headers.get("x-ratelimit-remaining") === "0" ||
				res.headers.get("retry-after"))
		) {
			const reset = Number(res.headers.get("x-ratelimit-reset") ?? "0") * 1000;
			const wait = Number(res.headers.get("retry-after") ?? "0") * 1000;
			backoffUntil = Math.max(reset, wait > 0 ? deps.clock() + wait : 0);
			if (backoffUntil <= deps.clock()) backoffUntil = deps.clock() + 3_600_000;
			throw new FeedError("GitHub asked neod to wait before it looks again");
		}
	}

	async function list(
		channel: UpdateChannel,
		knownTag: string | null,
	): Promise<Listing | "same"> {
		const headers: Record<string, string> = {
			accept: "application/vnd.github+json",
			"x-github-api-version": "2022-11-28",
			"user-agent": USER_AGENT,
		};
		if (knownTag !== null) headers["if-none-match"] = knownTag;
		const res = await get(
			`https://${API_HOST}/repos/${repo}/releases?per_page=${PER_PAGE}`,
			headers,
		);
		if (res.status === 304) return "same";
		if (res.status !== 200) await res.body?.cancel().catch(() => undefined);
		limited(res);
		if (res.status !== 200)
			throw new FeedError(`GitHub answered ${res.status}`);
		const raw = await body(res, NEO_RELEASE.FEED_LIST_MAX_BYTES);
		const tag = res.headers.get("etag");
		let json: unknown;
		try {
			json = JSON.parse(raw.toString("utf8"));
		} catch {
			throw new FeedError("GitHub answered with something that is not a list");
		}
		if (!Array.isArray(json))
			throw new FeedError("GitHub answered with something that is not a list");
		const out: Listed[] = [];
		const releases: SkippedRef[] = [];
		const versions: string[] = [];
		urls = new Map();
		for (const entry of json) {
			const e = entry as {
				tag_name?: unknown;
				draft?: unknown;
				prerelease?: unknown;
				published_at?: unknown;
				assets?: unknown;
			};
			if (typeof e.tag_name !== "string" || !e.tag_name.startsWith("v"))
				continue;
			if (e.draft === true) continue;
			const version = e.tag_name.slice(1);
			const built = channelOf(version);
			if (built === null || built === "local") continue;
			if (versions.includes(version)) continue;
			versions.push(version);
			// GitHub's own flag must agree with the version: a release is not a pre-release and every other channel is.
			if ((built === "release") === (e.prerelease === true)) continue;
			if (!channelTakes(channel, built)) continue;
			if (deps.hostArch === null) continue;
			const wanted = {
				tarball: tarballName(version, deps.hostArch),
				manifest: manifestName(version, deps.hostArch),
				signature: signatureName(version, deps.hostArch),
			};
			const found: Partial<Record<keyof typeof wanted, string>> = {};
			for (const asset of Array.isArray(e.assets) ? e.assets : []) {
				const a = asset as { name?: unknown; browser_download_url?: unknown };
				if (typeof a.name !== "string") continue;
				for (const kind of ["tarball", "manifest", "signature"] as const) {
					if (
						a.name === wanted[kind] &&
						typeof a.browser_download_url === "string" &&
						a.browser_download_url === `${downloads}v${version}/${a.name}`
					)
						found[kind] = a.browser_download_url;
				}
			}
			releases.push({
				version,
				channel: built,
				urls:
					found.manifest && found.signature
						? { manifest: found.manifest, signature: found.signature }
						: null,
			});
			if (!found.tarball || !found.manifest || !found.signature) continue;
			const published =
				typeof e.published_at === "string" && TIME.test(e.published_at)
					? e.published_at
					: new Date(deps.clock()).toISOString().slice(0, 19).concat("Z");
			out.push({
				version,
				channel: built,
				published,
				urls: found as Listed["urls"],
			});
			urls.set(version, found.tarball);
		}
		return {
			items: out.sort((a, b) => compareRelease(b.version, a.version)),
			releases,
			versions,
			full: json.length >= PER_PAGE,
			tag,
		};
	}

	/** A release's manifest and signature, fetched and checked: the only way anything of a manifest is ever used. */
	type Proof =
		| {
				ok: true;
				verified: ReturnType<typeof verifyRelease>;
				manifestBytes: Buffer;
				signatureBytes: Buffer;
		  }
		| { ok: false; reason: "skip" | "unknown-key" | "signature-invalid" };

	async function prove(
		version: string,
		from: { manifest: string; signature: string },
		keys: ReleaseKey[],
		channel: UpdateChannel,
		stop?: AbortSignal,
	): Promise<Proof> {
		const answers = await Promise.allSettled([
			get(from.manifest, { "user-agent": USER_AGENT }, stop),
			get(from.signature, { "user-agent": USER_AGENT }, stop),
		]);
		let manifestBytes: Buffer;
		let signatureBytes: Buffer;
		try {
			const [manifest, signature] = answers;
			if (manifest.status === "rejected") throw manifest.reason;
			if (signature.status === "rejected") throw signature.reason;
			if (manifest.value.status !== 200 || signature.value.status !== 200)
				return { ok: false, reason: "skip" };
			manifestBytes = await body(
				manifest.value,
				NEO_RELEASE.MANIFEST_MAX_BYTES,
				stop,
			);
			signatureBytes = await body(
				signature.value,
				NEO_RELEASE.SIGNATURE_MAX_BYTES,
				stop,
			);
		} finally {
			// whatever was not read is closed; a body that was read is locked and stays as it is
			for (const answer of answers)
				if (answer.status === "fulfilled")
					void answer.value.body?.cancel().catch(() => undefined);
		}
		let verified: ReturnType<typeof verifyRelease>;
		try {
			verified = verifyRelease(manifestBytes, signatureBytes, keys);
		} catch (error) {
			if (error instanceof SignatureError && error.reason === "unknown-key")
				return { ok: false, reason: "unknown-key" };
			if (releaseCheckMessage(error) !== null)
				return { ok: false, reason: "signature-invalid" };
			throw error;
		}
		const { manifest } = verified;
		// What the signature vouches for must be the build the tag named, for this host, in a channel this host takes.
		if (
			manifest.version !== version ||
			manifest.arch !== deps.hostArch ||
			!channelTakes(channel, manifest.channel)
		)
			return { ok: false, reason: "signature-invalid" };
		return { ok: true, verified, manifestBytes, signatureBytes };
	}

	/**
	 * The releases whose manifests a look loads: the builds that could be offered and everything a list of skipped releases can
	 * hold, for a host of any version. So the files asked for do not tell which version runs.
	 */
	function toLoad(listing: Listing): SkippedRef[] {
		const [first] = listing.items;
		if (!first) return [];
		const builds = new Set(
			listing.items.slice(0, VERIFY_AT_MOST).map((item) => item.version),
		);
		const listable = new Set(
			pickSkipped(listing.releases, null, first.version).picked,
		);
		return listing.releases.filter(
			(r) => builds.has(r.version) || listable.has(r),
		);
	}

	type Status =
		| {
				kind: "ok";
				candidate: FeedCandidate;
				security: boolean;
				notes: string;
				published: string;
		  }
		| { kind: "blocked"; reason: NeoUpdateBlocked | "lower" | "skip" };

	async function evaluate(
		proof: Proof,
		highest: string | null,
	): Promise<Status> {
		const running = deps.running();
		if (!proof.ok) return { kind: "blocked", reason: proof.reason };
		const { manifestBytes, signatureBytes } = proof;
		const { manifest, key } = proof.verified;
		const verdict = candidateVerdict({
			running: running.version,
			runningMigrations: running.migrations,
			highest,
			candidate: manifest.version,
			minFrom: manifest.minFrom,
			migrations: manifest.migrations,
		});
		if (verdict === "min-from") return { kind: "blocked", reason: "min-from" };
		if (verdict === "migrations")
			return { kind: "blocked", reason: "migrations" };
		if (verdict !== "ok") return { kind: "blocked", reason: "lower" };
		return {
			kind: "ok",
			security: manifest.security,
			notes: manifest.notes,
			published: manifest.published,
			candidate: {
				version: manifest.version,
				channel: manifest.channel,
				size: manifest.size,
				sha256: manifest.sha256,
				manifest: manifestBytes.toString("utf8"),
				signature: signatureBytes.toString("utf8"),
				keyId: key.id,
			},
		};
	}

	/** What a look found, and the list's tag when all of it was proven to the end (null: ask for the list again in full). */
	interface Look {
		result: NeoUpdateCheck;
		tag: string | null;
	}

	async function look(
		stop: AbortSignal,
		onOffer?: (offer: NeoUpdateCheck) => void,
	): Promise<Look> {
		const channel = deps.channel();
		const now = deps.clock();
		const base: NeoUpdateCheck = { checkedAt: now, ok: true, channel };
		const known = proven?.result.channel === channel ? proven : null;
		const listing = await list(channel, known?.tag ?? null);
		if (listing === "same") {
			if (!known) throw new FeedError("GitHub answered 304");
			return {
				result: { ...known.result, checkedAt: now, ok: true },
				tag: known.tag,
			};
		}
		// the list is a new one: what was kept of the one before goes
		proven = null;
		const { items, tag } = listing;
		const running = deps.running();
		const newest = items[0];
		if (!newest) return { result: base, tag };
		const latest = {
			version: newest.version,
			channel: newest.channel,
			published: newest.published,
		};
		const keys = await deps.keys();
		if (keys.length === 0)
			return {
				result: { ...base, latestSeen: latest, blocked: "no-key" },
				tag: null,
			};
		const highest = await deps.highest();
		// each release's files are asked for once in a look
		const proofs = new Map<string, Promise<Proof>>();
		const proofOf = (
			version: string,
			from: { manifest: string; signature: string },
			signal?: AbortSignal,
		) => {
			let proof = proofs.get(version);
			if (!proof) {
				proof = prove(version, from, keys, channel, signal);
				proofs.set(version, proof);
			}
			return proof;
		};
		const statuses: Status[] = [];
		for (const item of items.slice(0, VERIFY_AT_MOST)) {
			const proof = await proofOf(item.version, item.urls);
			const status = await evaluate(proof, highest);
			statuses.push(status);
			// below a build that is not newer than what runs there is none that is: the rest is loaded with the notes, at the same
			// pace as on a host that takes the newest one
			if (status.kind === "ok" || status.reason === "lower") break;
		}
		const passed = statuses.find((s) => s.kind === "ok");
		const result: NeoUpdateCheck = { ...base, latestSeen: latest };
		if (passed && passed.kind === "ok") {
			result.candidate = {
				version: passed.candidate.version,
				channel: passed.candidate.channel,
				published: passed.published,
				security: passed.security,
				notes: passed.notes,
				size: passed.candidate.size,
				keyId: passed.candidate.keyId,
				manifest: passed.candidate.manifest,
				signature: passed.candidate.signature,
			};
		}
		const first = statuses[0];
		if (first && first.kind === "blocked") {
			// The newest listed build is not what is offered (or nothing is): say why.
			if (first.reason === "lower") {
				// Not newer than what runs. Only "behind" when the chosen channel's newest is OLDER than the running version.
				if (compareRelease(newest.version, running.version) < 0)
					result.behind = { channel, newest: newest.version };
			} else if (first.reason === "min-from")
				result.blocked = passed ? "two-steps" : "min-from";
			else if (first.reason !== "skip") result.blocked = first.reason;
		}
		// a build that did not answer may answer next time
		const answered = !statuses.some(
			(s) => s.kind === "blocked" && s.reason === "skip",
		);

		// the offer is there; what the update skips is only there to read and is loaded after it
		const offer = result.candidate;
		const skipped = offer
			? pickSkipped(listing.releases, running.version, offer.version)
			: null;
		const load = toLoad(listing);
		for (const ref of skipped?.picked ?? [])
			if (!load.includes(ref)) load.push(ref);
		const withRows = (
			loaded: Parameters<typeof skippedRows>[1],
		): NeoUpdateCheck => {
			if (!offer || !skipped || skipped.picked.length === 0) return result;
			return {
				...result,
				candidate: {
					...offer,
					skipped: {
						releases: skippedRows(skipped.picked, loaded),
						more: skipped.more,
						moreNightly: skipped.moreNightly,
						older:
							listing.full &&
							!listing.versions.some(
								(v) => compareRelease(v, running.version) <= 0,
							),
					},
				},
			};
		};
		if (channel === deps.channel()) onOffer?.(withRows(null));
		const notes = await loadNotes(
			load,
			async (ref, signal) => {
				if (!ref.urls) return null;
				const proof = await proofOf(ref.version, ref.urls, signal);
				if (proof.ok) return proof.verified.manifest;
				if (proof.reason === "skip") throw new FeedError("A file is not there");
				return null;
			},
			stop,
		);
		return {
			result: withRows(notes.proven),
			tag: answered && !notes.failed ? tag : null,
		};
	}

	/**
	 * What a failed check still shows of the last good one. What the last look found belongs to the channel it looked at: after a
	 * switch of channel, the candidate and what goes with it are dropped, so a nightly build is never kept as the offer of a host
	 * that has since chosen the release channel.
	 */
	function fromLast(now: number): NeoUpdateCheck {
		const channel = deps.channel();
		if (!last || last.channel !== channel)
			return { checkedAt: now, ok: true, channel };
		return { ...last, checkedAt: now, channel };
	}

	/** One look and what is kept of it. Never throws. */
	async function once(
		stop: AbortSignal,
		onOffer?: (offer: NeoUpdateCheck) => void,
	): Promise<NeoUpdateCheck> {
		const now = deps.clock();
		if (backoffUntil > now) {
			return {
				...fromLast(now),
				ok: false,
				error: "GitHub asked neod to wait before it looks again",
			};
		}
		try {
			const { result, tag } = await look(stop, onOffer);
			// a channel that was left while its list was looked at keeps nothing
			if (result.channel === deps.channel()) {
				last = result;
				proven = tag === null ? null : { tag, result };
			}
			return result;
		} catch (error) {
			const message =
				error instanceof FeedError ? error.message : "The check failed";
			return { ...fromLast(now), ok: false, error: message };
		}
	}

	return {
		check(onOffer) {
			// what the look before still loads for its notes is given up: this one reads anew
			newest?.abort();
			const stop = new AbortController();
			newest = stop;
			const run = queue.then(() => once(stop.signal, onOffer));
			// the next look takes its turn however this one ends
			queue = run.catch(() => undefined);
			return run;
		},

		async download(candidate, into, onProgress) {
			const url = urls.get(candidate.version);
			const target =
				url ??
				`${downloads}v${candidate.version}/${tarballName(candidate.version, deps.hostArch ?? "amd64")}`;
			if (!target.startsWith(downloads))
				throw new FeedError("The build is not from this project's releases");
			let lastError: unknown;
			for (let attempt = 0; attempt < 3; attempt += 1) {
				try {
					return await fetchTo(target, into, candidate.size, onProgress);
				} catch (error) {
					lastError = error;
					if (error instanceof FeedError && error.message.includes("larger"))
						break;
					await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
				}
			}
			throw lastError instanceof FeedError
				? lastError
				: new FeedError("The download failed");
		},
	};

	async function fetchTo(
		url: string,
		into: string,
		max: number,
		onProgress: (bytes: number) => void,
	): Promise<{ bytes: number; sha256: string }> {
		const res = await get(url, { "user-agent": USER_AGENT });
		if (res.status !== 200) {
			await res.body?.cancel().catch(() => undefined);
			throw new FeedError(`GitHub answered ${res.status}`);
		}
		const declared = Number(res.headers.get("content-length") ?? "0");
		if (declared > max) {
			await res.body?.cancel().catch(() => undefined);
			throw new FeedError("The download is larger than its manifest says");
		}
		const reader = res.body?.getReader();
		if (!reader) throw new FeedError("The download is empty");
		const hash = createHash("sha256");
		const out = createWriteStream(into, { flags: "w", mode: 0o600 });
		// An I/O error (a full disk, a folder that is gone) is an event on the stream: without a listener it would be thrown from
		// nowhere and take neod down. It fails this download instead; the stream is closed by then, so nothing waits for a drain.
		let writeFailed = false;
		out.on("error", () => {
			writeFailed = true;
		});
		const closed = new Promise<void>((r) => out.once("close", () => r()));
		const writeError = () =>
			new FeedError("The download could not be written to disk");
		let bytes = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (writeFailed) {
					await reader.cancel().catch(() => undefined);
					throw writeError();
				}
				bytes += value.length;
				if (bytes > max) {
					await reader.cancel().catch(() => undefined);
					throw new FeedError("The download is larger than its manifest says");
				}
				hash.update(value);
				if (!out.write(value))
					await Promise.race([
						new Promise<void>((r) => out.once("drain", () => r())),
						closed,
					]);
				onProgress(bytes);
			}
		} finally {
			if (!out.destroyed) out.end();
			await closed;
		}
		if (writeFailed) throw writeError();
		return { bytes, sha256: hash.digest("hex") };
	}
}
