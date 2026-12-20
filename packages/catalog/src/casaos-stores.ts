// The third-party CasaOS stores that Awesome-CasaOS lists, as candidates for the owner to review. Developer tool only:
// nothing here is enabled. Every byte is untrusted: the parser is line-based with anchored, linear expressions and caps.

import { plain } from "./source.js";

export interface StoreCandidate {
	name: string;
	description: string;
	zipUrls: string[];
	repo: string | null;
	ref: { kind: "branch" | "tag"; name: string } | null;
	problem: string | null;
}

const MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 200;
const MAX_ZIPS = 20;

const HEADING = /^## \d{1,4}\. (.*)$/;
const LINK = /\[GitHub Repo\]\(([^)\s]*)\)/;
const ZIP =
	/^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/archive\/refs\/(heads|tags)\/([^\s]+)\.zip$/;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

interface Draft {
	name: string;
	lines: string[];
	zips: string[];
	link: string | null;
}

/** `https://github.com/<owner>/<repo>` lower-cased, or null when the name is not a plain GitHub repository. */
function repoOf(owner: string, repo: string): string | null {
	const name = repo.replace(/\.git$/, "");
	if (!OWNER.test(owner) || !REPO.test(name) || /^\.{1,2}$/.test(name))
		return null;
	return `https://github.com/${owner.toLowerCase()}/${name.toLowerCase()}`;
}

/** The repository and branch or tag of a GitHub archive zip; null for any other zip. */
function githubZip(
	url: string,
): { repo: string; ref: NonNullable<StoreCandidate["ref"]> } | null {
	const m = ZIP.exec(url);
	if (!m) return null;
	const [, owner = "", repo = "", kind = "", name = ""] = m;
	const badName = name.includes("..") || name.endsWith("/") || !REF.test(name);
	const repoUrl = repoOf(owner, repo);
	if (!repoUrl || badName) return null;
	return {
		repo: repoUrl,
		ref: { kind: kind === "tags" ? "tag" : "branch", name },
	};
}

/** The repository of a `[GitHub Repo](...)` link, or a problem for it. */
function linkOf(link: string): { repo: string } | { problem: string } {
	if (!link.startsWith("https://github.com/"))
		return { problem: "repository is not on github.com" };
	const [owner = "", repo = ""] = link
		.slice("https://github.com/".length)
		.split(/[/?#]/);
	const repoUrl = repoOf(owner, repo);
	return repoUrl
		? { repo: repoUrl }
		: { problem: "repository link is not a GitHub repository" };
}

function finish(d: Draft): StoreCandidate {
	const zipUrls = [...new Set(d.zips)];
	const description = plain(d.lines.join(" "), 500);
	const base = { name: plain(d.name, 120), description, zipUrls };
	if (zipUrls.length === 0)
		return { ...base, repo: null, ref: null, problem: "no zip URL" };
	const github = zipUrls.map(githubZip).filter((g) => g !== null);
	const repos = new Set(github.map((g) => g.repo));
	if (repos.size > 1)
		return {
			...base,
			repo: null,
			ref: null,
			problem: "zip URLs name more than one repository",
		};
	const first = github[0];
	if (first)
		return { ...base, repo: first.repo, ref: first.ref, problem: null };
	if (d.link === null)
		return { ...base, repo: null, ref: null, problem: "no GitHub repository" };
	const link = linkOf(d.link);
	return "problem" in link
		? { ...base, repo: null, ref: null, problem: link.problem }
		: { ...base, repo: link.repo, ref: null, problem: null };
}

/**
 * The entries of Awesome-CasaOS's list: `## N. <Name>`, a description, a fenced block of zip URLs and an optional
 * `[GitHub Repo](...)` link. Nothing before the first entry (the frontmatter) is read. Over 256 KiB gives nothing,
 * and at most 200 entries are read.
 */
export function parseStoreList(markdown: string): StoreCandidate[] {
	if (Buffer.byteLength(markdown) > MAX_BYTES) return [];
	const drafts: Draft[] = [];
	let current: Draft | null = null;
	let fenced = false;
	for (const raw of markdown.split(/\r?\n/)) {
		const line = raw.trim();
		if (line.startsWith("```")) {
			fenced = !fenced;
			continue;
		}
		if (fenced) {
			if (current)
				for (const token of line.split(/\s+/))
					if (
						token.startsWith("https://") &&
						token.endsWith(".zip") &&
						current.zips.length < MAX_ZIPS
					)
						current.zips.push(token);
			continue;
		}
		const heading = HEADING.exec(line);
		if (heading) {
			if (drafts.length >= MAX_ENTRIES) break;
			current = { name: heading[1] ?? "", lines: [], zips: [], link: null };
			drafts.push(current);
			continue;
		}
		if (!current) continue;
		const link = LINK.exec(line);
		if (link) current.link = link[1] ?? "";
		else if (line !== "") current.lines.push(line);
	}
	return drafts.map(finish);
}
