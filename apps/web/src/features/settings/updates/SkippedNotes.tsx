import {
	compareRelease,
	type NeoSkippedRelease,
	type NeoSkippedReleases,
} from "@neo/shared";
import { useId } from "react";
import { Badge } from "@/components/ui/badge";
import { formatDate } from "@/lib/format";
import { noteLead, ReleaseNotes } from "./ReleaseNotes";

/** What the update brings besides the notes of the offered release: one row for each release it skips, folded. */
export function SkippedNotes({
	skipped,
	running,
}: {
	skipped: NeoSkippedReleases;
	running: string;
}) {
	const id = useId();
	// the stored look may be older than what runs (a build installed from a file since)
	const releases = skipped.releases.filter(
		(r) => compareRelease(r.version, running) > 0,
	);
	if (releases.length === 0) return null;
	const { more, moreNightly, older } = skipped;
	return (
		<section className="upd-skipped" aria-labelledby={id}>
			<h3 id={id} className="upd-skipped-h">
				Also new since your version
			</h3>
			{releases.map((release) => (
				<Skipped key={release.version} release={release} />
			))}
			{moreNightly > 0 ? (
				<p className="upd-skipped-more">
					{moreNightly === 1
						? "1 more nightly build is not listed."
						: `${moreNightly} more nightly builds are not listed.`}
				</p>
			) : null}
			{more > 0 ? (
				<p className="upd-skipped-more">
					{more === 1
						? "1 more version is not listed."
						: `${more} more versions are not listed.`}
				</p>
			) : null}
			{older ? (
				<p className="upd-skipped-more">
					There may be older versions that are not listed.
				</p>
			) : null}
		</section>
	);
}

/** Why a release has nothing to open. */
function whyNot(release: NeoSkippedRelease, lead: string): string | null {
	if (release.state === "loading") return "Its notes are being loaded";
	if (release.state === "unchecked") return "Its notes could not be checked";
	if (release.state === "left-out")
		return "Its notes are not shown here: the list is long";
	if (lead !== "") return null;
	return release.state === "cut"
		? "Its notes are too long to show here"
		: "It has no notes";
}

function Skipped({ release }: { release: NeoSkippedRelease }) {
	const lead = noteLead(release.notes);
	const why = whyNot(release, lead);
	const head = (
		<span className="upd-skip-head">
			<span className="mono">{release.version}</span>
			{release.published ? (
				<span className="muted">
					{formatDate(Date.parse(release.published))}
				</span>
			) : null}
			{release.security ? <Badge kind="warn">Security fixes</Badge> : null}
		</span>
	);
	if (why !== null)
		return (
			<div className="upd-skip">
				{head}
				<span className="upd-skip-why">{why}</span>
			</div>
		);
	return (
		<details className="upd-skip">
			<summary>
				{head}
				<span className="upd-skip-lead">{lead}</span>
			</summary>
			<ReleaseNotes
				notes={release.notes}
				label={`Release notes of ${release.version}`}
			/>
			{release.state === "cut" ? (
				<p className="upd-skipped-more">
					The rest of these notes is not shown.
				</p>
			) : null}
		</details>
	);
}
