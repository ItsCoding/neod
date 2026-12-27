import {
	type MemoryWeek,
	type MemoryWeekText,
	NEEDS_RETENTION,
} from "@neo/shared";
import { useMutation } from "@tanstack/react-query";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { calendarDay } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { plural } from "./model";
import { openable, visible } from "./safe-text";
import {
	addDays,
	browserZone,
	dayMonth,
	dayStart,
	rangeText,
	SQUASH_NOTE,
	totalLine,
} from "./timeline-model";

// "What did I do last week?". Nothing is asked before the button. The counts are neod's own; the sentences are a model's,
// each with the entries it rests on. Both are words of others: text only, never markup.

const QUESTION = "What did I do last week?";

const WHY: Record<NonNullable<MemoryWeek["why"]>, string> = {
	empty: "Nothing is stored for last week, so there is nothing to tell.",
	off: "The written answer is off (in the settings here, or because “Draw facts” is), so neod lists what happened.",
	"no-key":
		"Without the Assistant’s key neod lists what happened instead of summing it up.",
	limit:
		"This month’s limit for Memory is reached, so neod lists what happened.",
	retention: `${NEEDS_RETENTION} neod lists what happened.`,
	failed: "The model gave no usable answer, so neod lists what happened.",
	withheld:
		"Nothing of last week may go to a model now, so neod lists what happened.",
};

const LEFT_OUT =
	"Some entries, or their words, were left out of what the model may get: a computer no longer says Yes to their project.";

const ICON: Record<MemoryWeek["sources"][number]["kind"], IconName> = {
	session: "message-square",
	commit: "git-commit",
	pr: "git",
	fact: "brain",
	note: "notebook",
};

type Source = MemoryWeek["sources"][number];

/** Where a source can be looked at; nowhere for one neod only holds a line of. */
function hrefOf(source: Source): string | null {
	if (source.session) return `/memory/c/${source.session}`;
	return source.url ? (openable(source.url)?.href ?? null) : null;
}

function Cite({ source, number }: { source: Source; number: number }) {
	const href = hrefOf(source);
	return href ? (
		<a
			className="tl-cite"
			href={href}
			aria-label={`Source ${number}`}
			{...(source.session ? {} : { target: "_blank", rel: "noreferrer" })}
		>
			{number}
		</a>
	) : (
		<span className="tl-cite">{number}</span>
	);
}

function Said({
	of,
	sources,
	project,
}: {
	of: MemoryWeekText;
	sources: Source[];
	project: (id: string) => string;
}) {
	return (
		<p>
			{of.project ? (
				<b>
					<bdi>{project(of.project)}</bdi>.{" "}
				</b>
			) : null}
			<span>{visible(of.text)}</span>
			{of.sources.map((n) => {
				const source = sources[n - 1];
				return source ? <Cite key={n} source={source} number={n} /> : null;
			})}
		</p>
	);
}

const dayOfSource = (at: number) => dayMonth(calendarDay(at));

const summed = (counts: MemoryWeek["counts"]) =>
	counts.reduce(
		(sum, of) => ({
			sessions: sum.sessions + of.sessions,
			commits: sum.commits + of.commits,
			added: sum.added + of.added,
			removed: sum.removed + of.removed,
			prs: sum.prs + of.prs,
			facts: sum.facts + of.facts,
			notes: sum.notes + of.notes,
			tokens: 0,
		}),
		{
			sessions: 0,
			commits: 0,
			added: 0,
			removed: 0,
			prs: 0,
			facts: 0,
			notes: 0,
			tokens: 0,
		},
	);

function Answer({
	week,
	project,
}: {
	week: MemoryWeek;
	project: (id: string) => string;
}) {
	const { written, sources, counts, why, leftOut } = week;
	const left = leftOut ? <p className="t12 dim">{LEFT_OUT}</p> : null;
	if (why === "empty" && counts.length === 0) return <p>{WHY.empty}</p>;
	if (!written)
		return (
			<>
				<ul className="tl-plain">
					{counts.map((of) => (
						<li key={of.project ?? ""}>
							<b>
								<bdi>{of.project ? project(of.project) : "No project"}</bdi>
							</b>
							: {plural(of.sessions, "session")}, {plural(of.commits, "commit")}
							.{" "}
							{sources
								.filter((s) => s.project === of.project)
								.map((s, i) => {
									const href = hrefOf(s);
									return (
										<span key={`${s.at}-${s.title}`}>
											{i ? " · " : ""}
											{href ? (
												<a href={href}>{visible(s.title)}</a>
											) : (
												<span>{visible(s.title)}</span>
											)}
										</span>
									);
								})}
						</li>
					))}
				</ul>
				{why ? <p className="t12 dim">{WHY[why]}</p> : null}
				{left}
			</>
		);
	return (
		<>
			{written.parts.map((of) => (
				<Said key={of.text} of={of} sources={sources} project={project} />
			))}
			{written.open.length > 0 ? (
				<>
					<h4 className="tl-srch">Still open</h4>
					{written.open.map((of) => (
						<Said key={of.text} of={of} sources={sources} project={project} />
					))}
				</>
			) : null}
			<h4 className="tl-srch">Sources</h4>
			<ol className="tl-sources">
				{sources.map((source, i) => {
					const href = hrefOf(source);
					const body = (
						<>
							<span className="tl-num">{i + 1}</span>
							<Icon name={ICON[source.kind]} size="sm" />
							<span className="name-2">
								<b>{visible(source.title)}</b>
								<span>
									{source.project ? `${project(source.project)} · ` : ""}
									{source.since === undefined
										? ""
										: `${dayOfSource(source.since)} to `}
									{dayOfSource(source.at)}
								</span>
							</span>
						</>
					);
					return (
						<li key={`${source.at}-${source.title}`}>
							{href ? <a href={href}>{body}</a> : <span>{body}</span>}
						</li>
					);
				})}
			</ol>
			<p className="t12 dim">
				The counts are counted. The sentences are written by a model from your
				timeline; they can be wrong, so check the sources.
			</p>
			{left}
		</>
	);
}

export function LastWeek({
	thisWeek,
	dayEnds,
	writes,
	project,
}: {
	/** The first day of the current week. */
	thisWeek: string;
	dayEnds: number;
	/** Whether the settings let a model write. */
	writes: boolean;
	project: (id: string) => string;
}) {
	const toast = useToast();
	const assistant = useFeatures()?.includes("assistant") ?? false;
	const from = addDays(thisWeek, -7);
	const ask = useMutation({
		mutationFn: () =>
			trpcClient.memory.timeline.answer.mutate({
				from: dayStart(from, dayEnds),
				to: dayStart(thisWeek, dayEnds),
				zone: browserZone(),
			}),
		onError: (cause) => toast(errorText(cause), { kind: "error" }),
	});
	const week = ask.data;
	const sub = rangeText(from, addDays(thisWeek, -1));
	return (
		<div className="tl-askbox">
			<div className="tl-asks">
				<Button
					icon="sparkles"
					loading={ask.isPending}
					onClick={() => ask.mutate()}
				>
					{QUESTION}
				</Button>
				<span className="t12 dim">
					{writes
						? "Sends last week’s session titles, commit subjects, pull request titles, facts and notes to Anthropic with the Assistant’s key, while “Draw facts” is on."
						: "Lists what happened last week."}
				</span>
			</div>
			{week ? (
				<section className="card card-b tl-ans" aria-label={QUESTION}>
					<div className="tl-ans-h">
						<div className="min0">
							<h3>{QUESTION}</h3>
							<p>
								{sub}
								{week.counts.length > 0
									? ` · ${totalLine(summed(week.counts))}`
									: ""}
							</p>
						</div>
						<button
							type="button"
							className="icon-btn"
							aria-label="Close the answer"
							onClick={() => ask.reset()}
						>
							<Icon name="x" />
						</button>
					</div>
					<Answer week={week} project={project} />
					{week.counts.some((of) => of.commits > 0) ? (
						<p className="t12 dim">{SQUASH_NOTE}</p>
					) : null}
					{assistant ? (
						<p className="mt8">
							<a className="btn btn-link" href="/assistant/new">
								Ask the Assistant something else
							</a>
						</p>
					) : null}
				</section>
			) : null}
		</div>
	);
}
