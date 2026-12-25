import { dayOf } from "@neo/shared";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useWideLayout } from "@/features/native/app-host";
import { plural } from "./model";
import { visible } from "./safe-text";
import { type Ctx, Lines } from "./TimelineEntry";
import {
	addDays,
	type Entry,
	rangeText,
	shortWeekday,
	type Totals,
	tokensText,
	totalLine,
	totals,
	weekday,
} from "./timeline-model";

// Weeks in numbers: what was done per day and per project.

interface ProjectSum extends Totals {
	id: string;
}

function perProject(entries: Entry[]): ProjectSum[] {
	const ids = new Set(entries.flatMap((e) => (e.project ? [e.project] : [])));
	return [...ids]
		.map((id) => ({ id, ...totals(entries.filter((e) => e.project === id)) }))
		.filter((p) => p.sessions || p.commits || p.prs)
		.sort((a, b) => b.sessions - a.sessions || b.commits - a.commits);
}

function Projects({ ctx, rows }: { ctx: Ctx; rows: ProjectSum[] }) {
	const wide = useWideLayout();
	if (!wide)
		return (
			<div className="list">
				{rows.map((p) => (
					<div className="lrow" key={p.id}>
						<div className="name-2">
							<b>
								<bdi>{ctx.project(p.id)}</bdi>
							</b>
							<span className="mm-wrap">{totalLine({ ...p, notes: 0 })}</span>
						</div>
						<div className="lrow-trail">
							<Lines added={p.added} removed={p.removed} />
						</div>
					</div>
				))}
			</div>
		);
	return (
		<table className="tbl compact">
			<thead>
				<tr>
					<th>Project</th>
					<th className="r">Sessions</th>
					<th className="r">Commits</th>
					<th className="r">Lines</th>
					<th className="r">Pull requests</th>
					<th className="r">Tokens</th>
				</tr>
			</thead>
			<tbody>
				{rows.map((p) => (
					<tr key={p.id}>
						<td>
							<b>
								<bdi>{ctx.project(p.id)}</bdi>
							</b>
						</td>
						<td className="r num">{p.sessions}</td>
						<td className="r num">{p.commits}</td>
						<td className="r">
							<Lines added={p.added} removed={p.removed} />
						</td>
						<td className="r num">{p.prs || "—"}</td>
						<td className="r num">{p.tokens ? tokensText(p.tokens) : "—"}</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

export function Week({
	ctx,
	start,
	today,
	thisWeek,
	entries,
	dayEnds,
	showDays,
}: {
	ctx: Ctx;
	/** The week's first day. */
	start: string;
	today: string;
	thisWeek: string;
	/** Those of this week. */
	entries: Entry[];
	dayEnds: number;
	showDays: () => void;
}) {
	const end = addDays(start, 6);
	const t = totals(entries);
	const name =
		start === thisWeek
			? "This week"
			: start === addDays(thisWeek, -7)
				? "Last week"
				: "";
	const title = rangeText(start, end > today ? today : end);
	const days = Array.from({ length: 7 }, (_, i) => {
		const day = addDays(start, i);
		const n = entries.filter(
			(e) => e.kind === "session" && dayOf(e.at, dayEnds) === day,
		).length;
		return { day, n, future: day > today };
	});
	const projects = perProject(entries);
	const prs = entries.filter((e) => e.kind === "pr");
	const notes = entries.filter((e) => e.kind === "note");
	return (
		<section className="card" aria-label={title}>
			<div className="card-h">
				<h2 className="card-title">
					{title} {name ? <Badge kind="outline">{name}</Badge> : null}{" "}
					{t.sessions > 0 && t.sessions <= 2 ? (
						<Badge>A quiet week</Badge>
					) : null}
				</h2>
				<Button size="sm" onClick={showDays}>
					Show the days
				</Button>
			</div>
			<div className="card-b flush">
				<div className="tl-weektop">
					<p>
						{entries.length > 0 ? totalLine(t) : "Nothing this week."}
						{t.commits ? (
							<>
								{" · "}
								<Lines added={t.added} removed={t.removed} />
							</>
						) : null}
					</p>
					{/* biome-ignore lint/a11y/useSemanticElements: a row of seven bars, no form field */}
					<div className="tl-strip" role="group" aria-label="Sessions per day">
						{days.map(({ day, n, future }) => (
							<span
								key={day}
								className={future ? "tl-cell is-future" : "tl-cell"}
								title={`${weekday(day)}: ${future ? "not yet" : plural(n, "session")}`}
							>
								<i aria-hidden="true">{shortWeekday(day)}</i>
								<b style={{ "--h": `${Math.min(100, n * 10)}%` } as object} />
								<em aria-hidden="true">{future ? "" : n}</em>
								<span className="sr-only">
									{weekday(day)}: {future ? "not yet" : plural(n, "session")}
								</span>
							</span>
						))}
					</div>
				</div>
				{projects.length > 0 ? <Projects ctx={ctx} rows={projects} /> : null}
				{prs.length + notes.length > 0 ? (
					<ul className="tl-sub tl-weeksub">
						{prs.map((pr) =>
							pr.kind === "pr" ? (
								<li key={`${pr.project}#${pr.number}@${pr.at}`}>
									<span className="tl-subrow">
										<Icon name="git" size="sm" />
										<span className="tl-sub-t">
											<bdi>{ctx.project(pr.project)}</bdi> {pr.number}
											{pr.title ? `: ${visible(pr.title)}` : ""}
										</span>
										<Badge kind={pr.state === "merged" ? "info" : "outline"}>
											{pr.state === "merged"
												? "Merged"
												: pr.state === "closed"
													? "Closed"
													: "Open"}
										</Badge>
									</span>
								</li>
							) : null,
						)}
						{notes.map((note) =>
							note.kind === "note" ? (
								<li key={note.id}>
									<span className="tl-subrow">
										<Icon name="notebook" size="sm" />
										<span className="tl-sub-t is-wrap">
											<span className="tl-k">Your note</span>{" "}
											{visible(note.text)}
										</span>
									</span>
								</li>
							) : null,
						)}
					</ul>
				) : null}
			</div>
		</section>
	);
}
