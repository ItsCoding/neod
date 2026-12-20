// Where an app's README comes from, and which hosts neo may fetch from for it. Everything here is a decision about untrusted
// text (a template's header and image names, a README's links): it only ever names a GitHub repository or a host of the list.

import { type CatalogSource, catalogRepository } from "@neo/shared";

/** The one host a README is read from: GitHub's raw file host, which serves text as `text/plain`. */
export const README_HOST = "raw.githubusercontent.com";

/**
 * Hosts an image of a README may come from: GitHub's own (files of the repository, uploaded images, their redirects). The
 * project's documentation host is added by `imageHosts` when it is the host of the template's documentation address.
 */
const GITHUB_IMAGE_HOSTS = new Set([
	"raw.githubusercontent.com",
	"github.com",
	"user-images.githubusercontent.com",
	"private-user-images.githubusercontent.com",
	"objects.githubusercontent.com",
	"media.githubusercontent.com",
	"camo.githubusercontent.com",
	"avatars.githubusercontent.com",
	"repository-images.githubusercontent.com",
]);

/** `github.com/<first>/...` names that are not a user or organisation. */
const NOT_OWNERS = new Set([
	"orgs",
	"sponsors",
	"topics",
	"marketplace",
	"features",
	"apps",
	"settings",
	"enterprise",
	"about",
	"pricing",
	"login",
	"pulls",
	"issues",
	"notifications",
	"collections",
	"trending",
	"search",
	"explore",
	"readme",
	"security",
	"customer-stories",
	"resources",
	"solutions",
	"team",
]);

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

export interface Repo {
	owner: string;
	name: string;
}

export const repoUrl = (r: Repo): string =>
	`https://github.com/${r.owner}/${r.name}`;

function valid(
	owner: string | undefined,
	name: string | undefined,
): Repo | null {
	if (!owner || !name) return null;
	const repo = name.replace(/\.git$/, "");
	if (
		!NAME.test(owner) ||
		!NAME.test(repo) ||
		NOT_OWNERS.has(owner.toLowerCase())
	)
		return null;
	if (repo === "." || repo === "..") return null;
	return { owner, name: repo };
}

/** `https://github.com/owner/repo/...` (also `www.`) as the repository; null for any other address. */
export function repoOfUrl(address: string | null): Repo | null {
	if (!address) return null;
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	const host = url.hostname.toLowerCase();
	const [first, second] = url.pathname.split("/").filter(Boolean);
	if (host === "github.com" || host === "www.github.com")
		return valid(first, second);
	// `https://owner.github.io/repo/` is the pages site of `owner/repo`; `https://owner.github.io/` of `owner/owner.github.io`
	const pages = /^([a-z0-9][a-z0-9-]{0,38})\.github\.io$/.exec(host);
	if (pages) return valid(pages[1], first ?? host);
	return null;
}

/** `ghcr.io/owner/repo:tag` as the repository of the same name; Docker Hub and other registries say nothing reliable. */
export function repoOfImage(image: string | null): Repo | null {
	if (!image) return null;
	const [host, owner, name, ...rest] = image.split("/");
	if (host?.toLowerCase() !== "ghcr.io" || rest.length > 0) return null;
	return valid(owner, name?.split(/[:@]/)[0]);
}

/**
 * Projects whose template says nothing about where they live (their documentation is a site of their own, their image is on
 * Docker Hub). Kept small and by hand: an entry is a repository known to be the project's own, never a guess.
 */
export const REPO_OVERRIDES: Record<string, string> = {
	actualbudget: "https://github.com/actualbudget/actual",
};

/**
 * The repository of an app, from what the template itself says, best first: its documentation address (github.com, or a
 * github.io pages site), the repositories its image labels and comments link to, the repository its ghcr.io image is
 * published under, and last the small table above. Nothing is asked of the network.
 */
export function repoOfApp(app: {
	appId?: string;
	documentation: string | null;
	repoHints?: string[];
	services: { image: string | null }[];
}): Repo | null {
	return (
		repoOfUrl(app.documentation) ??
		(app.repoHints ?? []).map(repoOfUrl).find((r) => r !== null) ??
		app.services.map((s) => repoOfImage(s.image)).find((r) => r !== null) ??
		repoOfUrl(
			app.appId && Object.hasOwn(REPO_OVERRIDES, app.appId)
				? (REPO_OVERRIDES[app.appId] ?? null)
				: null,
		) ??
		null
	);
}

/** The host of the documentation address, for the images of a README that live on the project's own site. */
export function docsHostOf(documentation: string | null): string | null {
	if (!documentation) return null;
	try {
		const url = new URL(documentation);
		return url.protocol === "https:" ? url.hostname.toLowerCase() : null;
	} catch {
		return null;
	}
}

export function imageHosts(
	documentation: string | null,
): (host: string) => boolean {
	const docs = docsHostOf(documentation);
	return (host) =>
		GITHUB_IMAGE_HOSTS.has(host) || (docs !== null && host === docs);
}

/** The template in its catalog repository; every path part came from a checked-out directory entry and is encoded again. */
export function templateUrl(
	source: CatalogSource,
	file: string | null,
): string | null {
	if (!file || file.length > 500) return null;
	const repository = catalogRepository(source);
	// A manifest of v1 (still stored until the next refresh) names the Coolify file alone, not its place in the repository.
	const path =
		source === "coolify" && !file.includes("/")
			? `${repository.catalogPath}/${file}`
			: file;
	const parts = path.split("/");
	if (
		parts.length > 12 ||
		parts.some(
			(part) =>
				!part ||
				part === "." ||
				part === ".." ||
				!/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(part),
		)
	)
		return null;
	// A Dokploy template and a plain Compose app are folders; the other formats name one file.
	const page =
		repository.format === "dokploy" || repository.format === "compose"
			? "tree"
			: "blob";
	return `${repository.url}/${page}/${encodeURIComponent(repository.branch)}/${parts.map(encodeURIComponent).join("/")}`;
}

/** The names a README goes by, in the order they are tried. */
export const README_NAMES = [
	"README.md",
	"readme.md",
	"Readme.md",
	"README.markdown",
	"README",
];

export const readmeUrl = (repo: Repo, name: string): URL =>
	new URL(
		`https://${README_HOST}/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/HEAD/${encodeURIComponent(name)}`,
	);

/** Where the README's relative image paths lead: its folder in the repository's raw files. */
export const rawBase = (repo: Repo): string =>
	`https://${README_HOST}/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/HEAD/`;

/** Where the README's relative links lead: the repository's page for that path. */
export const blobBase = (repo: Repo): string => `${repoUrl(repo)}/blob/HEAD/`;
