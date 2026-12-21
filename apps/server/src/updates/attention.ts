import type { AttentionItem, NeoUpdateCheck, NeoUpdateRun } from "@neo/shared";

// Home's attention items for neod's own update: a new release is there, the last run failed or was rolled back, or the newest
// build was refused by the signature rules. Everything is read from what is stored; Home never asks GitHub.

const HREF = "/settings/updates";
/** A failed run stays on Home this long, or until the next run. */
const FAILED_FOR_MS = 7 * 24 * 60 * 60 * 1000;

const cut = (text: string, max: number): string =>
	text.length > max ? `${text.slice(0, max - 1)}…` : text;

export function neoUpdateAttention(input: {
	check: NeoUpdateCheck | null;
	last: NeoUpdateRun | null;
	now: number;
	/** The release is installing: no "available" item then. */
	active: boolean;
}): AttentionItem[] {
	const out: AttentionItem[] = [];
	const { check, last, now } = input;
	if (
		last &&
		(last.state === "failed" || last.state === "rolled-back") &&
		last.finishedAt !== null &&
		now - last.finishedAt < FAILED_FOR_MS
	) {
		const what =
			last.kind === "rollback"
				? "The rollback"
				: last.state === "rolled-back"
					? `The update to ${last.toVersion} was undone`
					: `The update to ${last.toVersion} failed`;
		out.push({
			id: `neo-update-failed:${last.id}`,
			level: "error",
			title: cut(last.kind === "rollback" ? "neod rollback failed" : what, 300),
			detail: cut(
				last.state === "rolled-back"
					? `neod went back to ${last.fromVersion}.${last.reason ? ` ${last.reason}` : ""}`
					: (last.reason ?? last.message ?? ""),
				500,
			),
			href: HREF,
		});
	}
	if (!check?.ok || input.active) return out;
	if (check.blocked === "signature-invalid" && check.latestSeen) {
		out.push({
			id: `neo-update-blocked:${check.latestSeen.version}`,
			level: "error",
			title: cut(
				`neod ${check.latestSeen.version} was refused: its signature does not match`,
				300,
			),
			detail:
				"The release on GitHub is not signed by a key this host trusts for it. Nothing was downloaded.",
			href: HREF,
		});
	} else if (check.blocked === "unknown-key" && check.latestSeen) {
		out.push({
			id: `neo-update-blocked:${check.latestSeen.version}`,
			level: "warn",
			title: cut(
				`neod ${check.latestSeen.version} is signed with a key this host does not know`,
				300,
			),
			detail:
				"It cannot be installed here. A release you install by hand may carry the key.",
			href: HREF,
		});
	}
	if (check.candidate) {
		out.push({
			id: `neo-update-available:${check.candidate.version}`,
			level: "warn",
			title: cut(`neod ${check.candidate.version} is available`, 300),
			detail: check.candidate.security
				? "It contains security fixes. Update now in Settings › Updates."
				: "Update now in Settings › Updates.",
			href: HREF,
		});
	}
	return out;
}
