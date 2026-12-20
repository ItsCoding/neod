import { CHANGELOG_LIMITS } from "@neo/shared";
import { byteLength, capBytes, clean } from "./text.js";

// GitHub release notes for an image whose `org.opencontainers.image.source` is a GitHub repository (spec 7.2). Unauthenticated,
// at most 3 pages of 100 releases. A rate limit skips the source with a note; it never fails the report.

export const RATE_LIMIT_NOTE = "GitHub rate limit; skipped";
const MAX_PAGES = 3;
const PER_PAGE = 100;
/** One page of releases may be large (release notes run long); more than this ends the read. */
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

export interface GithubRepo {
	owner: string;
	repo: string;
}

/** `owner/repo` of a GitHub source label: an https or http URL (a `.git` suffix and deeper paths are fine) or `git@github.com:o/r`. */
export function parseGithubSource(
	source: string | null | undefined,
): GithubRepo | null {
	if (!source) return null;
	const text = source.trim();
	const match =
		/^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:|git\+https:\/\/github\.com\/)([^/\s]+)\/([^/\s#?]+)/i.exec(
			text,
		);
	if (!match) return null;
	const owner = match[1] ?? "";
	const repo = (match[2] ?? "").replace(/\.git$/i, "");
	return NAME.test(owner) && NAME.test(repo) ? { owner, repo } : null;
}

/** A tag or label as a version: a leading `v` is dropped. */
export const normalizeVersion = (value: string): string =>
	value.trim().replace(/^[vV](?=\d)/, "");

/**
 * Compares two release versions: dotted numbers first (numerically), then a suffix, where a pre-release suffix (`-rc1`,
 * `-beta.2`) is older than none. Null when either is not a version of that shape.
 */
export function compareReleaseVersions(
	a: string,
	b: string,
): -1 | 0 | 1 | null {
	const parse = (value: string) => {
		const m = /^(\d+(?:\.\d+)*)(.*)$/.exec(normalizeVersion(value));
		return m
			? { nums: (m[1] ?? "").split(".").map(Number), rest: m[2] ?? "" }
			: null;
	};
	const x = parse(a);
	const y = parse(b);
	if (!x || !y) return null;
	for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
		const p = x.nums[i] ?? 0;
		const q = y.nums[i] ?? 0;
		if (p !== q) return p < q ? -1 : 1;
	}
	if (x.rest === y.rest) return 0;
	if (x.rest === "") return 1;
	if (y.rest === "") return -1;
	return x.rest < y.rest ? -1 : 1;
}

interface Release {
	tag_name?: unknown;
	name?: unknown;
	body?: unknown;
	draft?: unknown;
	published_at?: unknown;
}

export interface GithubCollected {
	text: string;
	bytes: number;
	/** How many releases the text holds. */
	releases: number;
	notes: string[];
}

export interface GithubDeps {
	fetch?: typeof fetch;
}

async function readLimited(res: Response, max: number): Promise<string | null> {
	const reader = res.body?.getReader();
	if (!reader) return null;
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > max) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/**
 * The release notes of the releases after `from` up to and including `to`, newest first. A tag matches a version with or
 * without a leading `v`. Tags that are not versions are matched exactly against `from` and `to` only.
 */
export async function collectReleases(
	deps: GithubDeps,
	repo: GithubRepo,
	from: string,
	to: string,
	signal?: AbortSignal,
): Promise<GithubCollected> {
	const doFetch = deps.fetch ?? fetch;
	const notes: string[] = [];
	const picked: { tag: string; at: string; body: string }[] = [];
	let reachedFrom = false;
	for (let page = 1; page <= MAX_PAGES && !reachedFrom; page++) {
		const url = `https://api.github.com/repos/${repo.owner}/${repo.repo}/releases?per_page=${PER_PAGE}&page=${page}`;
		let res: Response;
		try {
			res = await doFetch(url, {
				headers: {
					accept: "application/vnd.github+json",
					"user-agent": "neod",
					"x-github-api-version": "2022-11-28",
				},
				signal: signal
					? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
					: AbortSignal.timeout(TIMEOUT_MS),
				redirect: "error",
			});
		} catch {
			notes.push("GitHub did not answer; skipped");
			break;
		}
		if (res.status === 403 || res.status === 429) {
			await res.body?.cancel();
			notes.push(RATE_LIMIT_NOTE);
			break;
		}
		if (res.status === 404) {
			await res.body?.cancel();
			notes.push(`GitHub has no releases for ${repo.owner}/${repo.repo}`);
			break;
		}
		if (res.status !== 200) {
			await res.body?.cancel();
			notes.push(`GitHub answered ${res.status}; skipped`);
			break;
		}
		const raw = await readLimited(res, MAX_PAGE_BYTES);
		let list: unknown;
		try {
			list = raw === null ? null : JSON.parse(raw);
		} catch {
			list = null;
		}
		if (!Array.isArray(list)) {
			notes.push("GitHub sent something unexpected; skipped");
			break;
		}
		for (const item of list as Release[]) {
			if (item.draft === true || typeof item.tag_name !== "string") continue;
			const tag = item.tag_name;
			const newer = compareReleaseVersions(tag, from);
			const notNewerThanTo = compareReleaseVersions(tag, to);
			const exactTo = normalizeVersion(tag) === normalizeVersion(to);
			const exactFrom = normalizeVersion(tag) === normalizeVersion(from);
			if (exactFrom || (newer !== null && newer <= 0)) {
				reachedFrom = true;
				continue;
			}
			if (newer === null && !exactTo) continue;
			if (notNewerThanTo !== null && notNewerThanTo > 0) continue;
			picked.push({
				tag,
				at:
					typeof item.published_at === "string"
						? item.published_at.slice(0, 10)
						: "",
				body: typeof item.body === "string" ? item.body : "",
			});
		}
		if (list.length < PER_PAGE) break;
	}
	picked.sort((a, b) => compareReleaseVersions(b.tag, a.tag) ?? 0);
	let text = "";
	let releases = 0;
	for (const r of picked) {
		const block = `## ${clean(r.tag).slice(0, 100)}${r.at ? ` (${r.at})` : ""}\n${clean(r.body).trim()}\n\n`;
		if (byteLength(text) + byteLength(block) > CHANGELOG_LIMITS.imageBytes) {
			const room = CHANGELOG_LIMITS.imageBytes - byteLength(text);
			if (room > 200) {
				text += capBytes(block, room).text;
				releases += 1;
			}
			notes.push("The release notes were cut to 128 KB");
			break;
		}
		text += block;
		releases += 1;
	}
	if (picked.length === 0 && notes.length === 0)
		notes.push(`No GitHub release between ${from} and ${to}`);
	return { text: text.trim(), bytes: byteLength(text.trim()), releases, notes };
}
