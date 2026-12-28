import {
	MEMORY_TOLD_MAX,
	type MemoryProjectDetail,
	NEEDS_RETENTION,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { formatDate, formatTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { BannerLink } from "./draw-state";
import { AddFactDialog } from "./FactDialogs";
import { useFactChange } from "./fact-actions";
import { FactLink } from "./fact-parts";
import type { DrawState, DrawStatus } from "./facts-api";
import { ago, factCount } from "./facts-model";
import { NO_FACT_FILTERS, setFactsView } from "./facts-store";
import { plural, type ShownAnswer } from "./model";
import { memoryKeys, useDrawStatus, useFacts } from "./queries";
import { visible } from "./safe-text";

/** The facts of one project on its page, what a session there is told, and what "Only facts" is doing. */

/** How many of the newest facts stand on the project's page. */
const SHOWN = 5;

const BLOCKED: Record<Exclude<DrawState, "ready" | "retention">, string> = {
	"no-key": "no key",
	limit: "monthly limit reached",
	failing: "Anthropic can’t be reached",
	off: "Draw facts is off",
};

/** The way out when Opus is refused: the model is chosen under Draw facts. */
const ChooseSonnet = () => (
	<a className="btn btn-sm btn-primary" href="/memory/storage">
		Choose Sonnet 5.6
	</a>
);

function OnlyFacts({
	project,
	status,
	onAdd,
}: {
	project: MemoryProjectDetail;
	status: DrawStatus;
	onAdd: () => void;
}) {
	const queryClient = useQueryClient();
	const { busy, run } = useFactChange();
	const state = useQuery({
		queryKey: memoryKeys.projectDraw(project.id),
		queryFn: () =>
			trpcClient.memory.draw.project.query({ project: project.id }),
		refetchInterval: 10_000,
	}).data;
	const of = { project: project.id };
	const change = (
		action: () => Promise<unknown>,
		said?: { title: string; sub?: string },
	) =>
		void run(action, said).then(() =>
			queryClient.invalidateQueries({ queryKey: memoryKeys.draw }),
		);

	// refused for data retention: what waits, and the day it goes, are said all the same
	const retention = status.state === "retention";
	if (status.state !== "ready" && status.state !== "retention")
		return (
			<Banner kind="warn" title="Nothing is taken from this project right now">
				neod can’t draw facts ({BLOCKED[status.state]}). The conversations stay
				on your computer until it can.
				<BannerLink href="/memory/storage">Draw facts</BannerLink>
			</Banner>
		);
	if (!state) return null;
	const { waiting, lost, lastAt } = state;
	if (waiting)
		return (
			<Banner
				kind="warn"
				title={`${plural(waiting.sessions, "session")} ${waiting.sessions === 1 ? "is" : "are"} waiting: ${waiting.sessions === 1 ? "it" : "they"} could not be drawn yet`}
			>
				{retention
					? `${NEEDS_RETENTION} `
					: `Anthropic did not answer.${
							waiting.nextAt === null
								? " "
								: ` neod tries again at ${formatTime(waiting.nextAt)}. `
						}`}
				The text waits on neod, encrypted, and is deleted on{" "}
				{formatDate(waiting.deadline)} at {formatTime(waiting.deadline)} at the
				latest, drawn or not.
				<span className="mm-banner-acts">
					{retention ? <ChooseSonnet /> : null}
					<Button
						size="sm"
						// refused, trying again cannot help: the other button is the way out
						variant={retention ? "secondary" : "primary"}
						disabled={busy}
						onClick={() =>
							change(() => trpcClient.memory.draw.tryNow.mutate(of))
						}
					>
						Try now
					</Button>
					<Button
						size="sm"
						variant="danger"
						disabled={busy}
						onClick={() =>
							change(() => trpcClient.memory.draw.dropText.mutate(of), {
								title: "Text deleted",
								sub: "No facts were taken from it.",
							})
						}
					>
						Delete the text now
					</Button>
				</span>
			</Banner>
		);
	if (lost)
		return (
			<Banner
				kind="warn"
				title={`${plural(lost.sessions, "session")} ${lost.sessions === 1 ? "was" : "were"} deleted without facts`}
			>
				On {formatDate(lost.at)} it waited longer than 24 hours. Its text is
				gone. If something in it matters, add a fact yourself.
				<span className="mm-banner-acts">
					<Button size="sm" onClick={onAdd}>
						Add a fact
					</Button>
					<Button
						size="sm"
						disabled={busy}
						onClick={() =>
							change(() => trpcClient.memory.draw.understood.mutate(of))
						}
					>
						Understood
					</Button>
				</span>
			</Banner>
		);
	if (retention)
		return (
			<Banner kind="warn" title="Nothing is taken from this project right now">
				{NEEDS_RETENTION} The conversations stay on your computer until it can.
				<span className="mm-banner-acts">
					<ChooseSonnet />
					<Button
						size="sm"
						disabled={busy}
						onClick={() =>
							change(() => trpcClient.memory.draw.tryNow.mutate(of), {
								title: "Trying again",
								sub: "The next conversation goes to Anthropic.",
							})
						}
					>
						Try now
					</Button>
				</span>
			</Banner>
		);
	return (
		<Banner title="Only facts">
			neod draws short facts from each session, then deletes the conversation.
			{lastAt === null
				? ""
				: ` Last session drawn: ${ago(lastAt, Date.now())}.`}{" "}
			Nothing is waiting.
		</Banner>
	);
}

// the lines that fence it for the model are not for reading
const readable = (sent: string) =>
	sent.replace(/^<\/?neod-memory\b.*>$\n?/gm, "").trim();

const count = new Intl.NumberFormat("en-US");

/** The text itself, as text, with how much of the room it takes. */
const ToldText = ({ sent }: { sent: string }) => (
	<>
		<pre className="mf-told">{visible(readable(sent))}</pre>
		<p className="t12 dim mt8">
			{count.format(sent.length)} of {count.format(MEMORY_TOLD_MAX)} characters.
			In the terminal you see one line that says what Claude was given; ctrl+o
			shows this text. An older Claude Code or plugin shows nothing at the
			start.
		</p>
	</>
);

function ToldCard({ project, main }: { project: string; main: ShownAnswer }) {
	const asks = main === "yes" || main === "facts";
	const [when, setWhen] = useState("start");
	const told = useQuery({
		queryKey: memoryKeys.told(project),
		queryFn: () => trpcClient.memory.facts.told.query({ project }),
		enabled: asks,
	});
	if (asks && !told.data) return null;
	const sent = told.data?.text ?? "";
	const after = told.data?.after;
	const start = asks && readable(sent) !== "";
	return (
		<section className="card" aria-label="What Claude is told">
			<div className="card-h mm-told-h">
				<h2 className="card-title">What Claude is told</h2>
				{asks ? (
					<Segmented
						label="When"
						value={when}
						onValueChange={setWhen}
						options={[
							{ value: "start", label: "At the start" },
							{ value: "after", label: "After a compaction" },
						]}
					/>
				) : null}
			</div>
			<div className="card-b">
				{!asks ? (
					<p className="mm-p">
						{main === "no"
							? "Nothing. This project is answered No, and Claude can’t search the memory from there either."
							: main === "none"
								? "Nothing. No computer sends to this project."
								: "Nothing until you answer."}
					</p>
				) : when === "start" ? (
					start ? (
						<>
							<p className="mm-p">
								Claude Code gets this once, when a session starts in this
								project. With running notes on, it begins with what you decided
								or wished, in your own words. Then what you confirmed, then
								sentences you said and never confirmed, which it gets as
								background only; guesses never. With running notes on, the last
								session and the newest steps follow. A computer that may not see
								what the others sent gets only its own part.
							</p>
							<ToldText sent={sent} />
						</>
					) : (
						<p className="mm-p">
							Nothing yet: there is no fact you said and no note about this
							project.
						</p>
					)
				) : (
					<>
						<p className="mm-p">
							When Claude Code compacts a long conversation, parts of it are
							lost. neod then gives Claude this again: the facts that computer
							sent and, with running notes written on the computer, your
							decisions, the session’s summary and its newest steps. It works
							also when neod can’t be reached, from what the computer holds.
						</p>
						{after ? (
							<>
								<p className="mm-p">
									As it would be now for the newest noted session, on{" "}
									<bdi>{visible(after.computer)}</bdi>. neod makes it from what
									it holds; the computer makes its own from its copy.
								</p>
								<ToldText sent={after.text} />
							</>
						) : (
							<p className="mm-p">
								No session of this project has notes written on a computer yet.
							</p>
						)}
					</>
				)}
			</div>
		</section>
	);
}

/** The banner of "Only facts". */
export function OnlyFactsBanner({ project }: { project: MemoryProjectDetail }) {
	const status = useDrawStatus().data;
	const [adding, setAdding] = useState(false);
	if (!status) return null;
	return (
		<>
			<OnlyFacts
				project={project}
				status={status}
				onAdd={() => setAdding(true)}
			/>
			{adding ? (
				<AddFactDialog project={project.id} onClose={() => setAdding(false)} />
			) : null}
		</>
	);
}

/** The facts card and what Claude is told. A project that waits for its answer has no facts to show. */
export function ProjectFacts({
	project,
	main,
}: {
	project: MemoryProjectDetail;
	main: ShownAnswer;
}) {
	const go = useGo();
	const [adding, setAdding] = useState(false);
	const shown = main !== "waiting";
	const page = useFacts({ project: project.id, state: "current" }, shown).data
		?.pages[0];
	// every state: the count of the link to the list
	const every = useFacts({ project: project.id }, shown).data?.pages[0];
	const current = page?.facts;
	const count = page?.total ?? current?.length;
	const total = every?.total ?? every?.facts.length ?? 0;
	return (
		<>
			{shown && current ? (
				<section className="card" aria-label="Facts">
					<div className="card-h">
						<h2 className="card-title">
							Facts <span className="dim">{count}</span>
						</h2>
						<Button size="sm" icon="plus" onClick={() => setAdding(true)}>
							Add a fact
						</Button>
					</div>
					<div className="card-b flush">
						{current.length ? (
							<div className="list">
								{current.slice(0, SHOWN).map((fact) => (
									<FactLink key={fact.id} fact={fact} />
								))}
							</div>
						) : (
							<p className="empty-line">
								<Icon name="diamond" size="sm" />
								No facts about this project.
							</p>
						)}
					</div>
					{total ? (
						<div className="card-f">
							<button
								type="button"
								className="btn btn-link"
								onClick={() => {
									setFactsView({
										...NO_FACT_FILTERS,
										project: project.id,
										state: "",
									});
									go("/memory/facts");
								}}
							>
								{total === 1 ? "1 fact" : `All ${factCount(total)}`} of this
								project, with history
							</button>
						</div>
					) : null}
				</section>
			) : null}
			<ToldCard project={project.id} main={main} />
			{adding ? (
				<AddFactDialog project={project.id} onClose={() => setAdding(false)} />
			) : null}
		</>
	);
}
