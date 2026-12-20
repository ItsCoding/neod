/**
 * Where the project lives on the web: the About dialog and the Help menu read these. neo is not published yet, so they are
 * empty, and every row or menu item whose address is empty is hidden (P-91). The open-source step fills this one object.
 */
export const PROJECT_LINKS = {
	repository: "",
	documentation: "",
	issues: "",
	releaseNotes: "",
};

export type ProjectLinkId = keyof typeof PROJECT_LINKS;

/** The links as a list for the About dialog and the Help menu; `links` is injectable for tests. */
export function projectLinks(
	links: Readonly<Record<ProjectLinkId, string>> = PROJECT_LINKS,
): { id: ProjectLinkId; label: string; href: string }[] {
	const rows: { id: ProjectLinkId; label: string }[] = [
		{ id: "repository", label: "Repository" },
		{ id: "documentation", label: "Documentation" },
		{ id: "issues", label: "Report an issue" },
		{ id: "releaseNotes", label: "Release notes" },
	];
	return rows.flatMap((row) => {
		const href = links[row.id].trim();
		return /^https:\/\//.test(href) ? [{ ...row, href }] : [];
	});
}

/**
 * The version and the commit of this build from the version string the server reports (`health.get`): a build made from a
 * commit says it after a plus sign (`1.2.0+3f9c2ab`) or as `git describe` does (`1.2.0-4-g3f9c2ab`). The server has no
 * commit field of its own, so a plain version shows no commit.
 */
export function parseVersion(raw: string): {
	version: string;
	commit: string | null;
} {
	const plus = /^(.+?)\+([0-9a-f]{7,40})$/i.exec(raw);
	if (plus) return { version: plus[1] as string, commit: plus[2] as string };
	const described = /^(.+?-\d+)-g([0-9a-f]{7,40})$/i.exec(raw);
	if (described)
		return { version: described[1] as string, commit: described[2] as string };
	return { version: raw, commit: null };
}
