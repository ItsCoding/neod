/** A failure of a backup repository call in the owner's words: what happened and the step to take next. */
export type RepositoryProblem = {
	title: string;
	/** The next step. */
	next: string;
	/** What the server said, kept for the owner who wants the exact words; null when it adds nothing. */
	detail: string | null;
};

const KNOWN: { match: RegExp; title: string; next: string }[] = [
	{
		match: /secret key is not loaded/i,
		title: "The host's secret key is not loaded",
		next: "Run `sudo neo secrets init` on the host (or unlock it after a restart), then try again.",
	},
	{
		match: /^nas-down/i,
		title: "The NAS share does not answer",
		next: "Check that the NAS is on and the share is mounted in Disk, then try again.",
	},
	{
		match: /restic image is not installed/i,
		title: "The backup program is not installed",
		next: "Run the neod installer again on the host, then try again.",
	},
	{
		match: /is not set up for backups/i,
		title: "That share is not meant for backups",
		next: "Open Disk › NAS shares, tick “Backups” for it, then try again.",
	},
	{
		match: /read only/i,
		title: "That share is read only",
		next: "Choose a share that neod may write to.",
	},
	{
		match: /no nas share/i,
		title: "That share is gone",
		next: "Choose another share, or add it again in Disk › NAS shares.",
	},
	{
		match: /backup folder could not be made/i,
		title: "The backup folder could not be made",
		next: "Check that the share is mounted and neod may write to it, then try again.",
	},
	{
		match: /repository has no password/i,
		title: "The repository has no password yet",
		next: "Create the repository first.",
	},
	{
		match: /choose a share and create the repository/i,
		title: "The schedule needs a repository",
		next: "Create the repository above, then switch the schedule on.",
	},
];

/** Maps the message of a repository or schedule call to a title and a next step; an unknown one keeps the server's words. */
export function describeRepositoryError(message: string): RepositoryProblem {
	const text = message.trim();
	for (const known of KNOWN) {
		if (known.match.test(text))
			return {
				title: known.title,
				next: known.next,
				detail: text === known.title ? null : text,
			};
	}
	return { title: "That did not work", next: text, detail: null };
}
