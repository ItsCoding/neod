import type { MemoryProjectDetail } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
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

const BLOCKED: Record<Exclude<DrawState, "ready">, string> = {
	"no-key": "no key",
	limit: "monthly limit reached",
	failing: "Anthropic can’t be reached",
	off: "Draw facts is off",
};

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

	if (status.state !== "ready")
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
				Anthropic did not answer.
				{waiting.nextAt === null
					? " "
					: ` neod tries again at ${formatTime(waiting.nextAt)}. `}
				The text waits on neod, encrypted, and is deleted on{" "}
				{formatDate(waiting.deadline)} at {formatTime(waiting.deadline)} at the
				latest, drawn or not.
				<span className="mm-banner-acts">
					<Button
						size="sm"
						variant="primary"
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

function ToldCard({ project, main }: { project: string; main: ShownAnswer }) {
	const asks = main === "yes" || main === "facts";
	const told = useQuery({
		queryKey: memoryKeys.told(project),
		queryFn: () => trpcClient.memory.facts.told.query({ project }),
		enabled: asks,
	});
	const sent = asks ? told.data?.text : "";
	if (sent === undefined) return null;
	// the lines that fence it for the model are not for reading
	const text = sent.replace(/^<\/?neod-memory\b.*>$\n?/gm, "").trim();
	return (
		<section className="card" aria-label="What Claude is told at the start">
			<div className="card-h">
				<h2 className="card-title">What Claude is told at the start</h2>
			</div>
			<div className="card-b">
				{text ? (
					<>
						<p className="mm-p">
							Claude Code gets this text when a session starts in this project.
							First what you confirmed. Then sentences you said in earlier
							conversations and never confirmed, which Claude gets as background
							only; guesses never. A computer that may not see what the others
							sent gets only its own part. At most about one page.
						</p>
						<pre className="mf-told">{visible(text)}</pre>
					</>
				) : (
					<p className="mm-p">
						{main === "no"
							? "Nothing. This project is answered No, and Claude can’t search the memory from there either."
							: main === "waiting"
								? "Nothing until you answer."
								: "Nothing yet: there is no fact you said about this project."}
					</p>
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
