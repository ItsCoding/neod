/**
 * The project's one repository setting (spec §3.2). Everything the app links to (the source of this version, the releases feed,
 * the docs site) reads it from here. Files that cannot import TypeScript (README, docs, the `package.json` fields) are rewritten by
 * `node scripts/project.mjs sync`, and `node scripts/project.mjs check` fails when a tracked file names another slug of this
 * project. Renaming the project: edit `repo` below, run `sync`, commit.
 */
export const PROJECT = {
	name: "neod",
	repo: "ItsCoding/neod",
	copyright: "The neod authors",
} as const;

/** The repository's page on GitHub. */
export const repoUrl = (): string => `https://github.com/${PROJECT.repo}`;

/** The GitHub API list of releases (the update feed reads it; the server never sends it to a browser). */
export const releasesApiUrl = (): string =>
	`https://api.github.com/repos/${PROJECT.repo}/releases`;

/** A release is tagged `v<version>` and a plain semver names it. */
const TAG_VERSION = /^\d+\.\d+\.\d+$/;
/** A build from a checkout reports `<semver>-<short sha>`, with `-dirty` when the tree had changes. */
const BUILD_VERSION = /^\d+\.\d+\.\d+-([0-9a-f]{7,40})(?:-dirty)?$/;

/**
 * The page of the source code of one running version: the tag for a release, the commit for a build from a checkout. Anything
 * else (a version this rule does not know) links to the repository's page.
 */
export function sourceUrl(version: string): string {
	if (TAG_VERSION.test(version)) return `${repoUrl()}/tree/v${version}`;
	const build = BUILD_VERSION.exec(version);
	if (build) return `${repoUrl()}/commit/${build[1]}`;
	return repoUrl();
}

/** The docs site of the repository (GitHub Pages, `<owner>.github.io/<name>/`), at `path` below its root. */
export function docsUrl(path = ""): string {
	const [owner = "", name = ""] = PROJECT.repo.split("/");
	return `https://${owner.toLowerCase()}.github.io/${name}/${path.replace(/^\/+/, "")}`;
}
