import { MemoryFactKind } from "@neo/shared";
import { Fragment, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useAppHost } from "@/features/native/app-host";
import { errorText } from "@/lib/errors";
import { formatDate } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { BannerLink, DrawNote } from "./draw-state";
import { AddFactDialog } from "./FactDialogs";
import { useFactChange } from "./fact-actions";
import { FactLink } from "./fact-parts";
import type { FactFilter, FactRow, HowSure } from "./facts-api";
import {
	BACKGROUND_LINE,
	doubtOf,
	doubtText,
	factCount,
	howSure,
	KINDS,
	LEVELS,
	toldAtStart,
} from "./facts-model";
import {
	type FactsView,
	NO_FACT_FILTERS,
	setFactsView,
	useFactsView,
	visitFacts,
} from "./facts-store";
import { FilterChip } from "./filter-chip";
import { MemoryFrame } from "./MemoryFrame";
import { useDrawStatus, useFacts, useProjects } from "./queries";
import { visible } from "./safe-text";
import { SortOffer } from "./TopicsPage";

const HOW: [string, string][] = [
	["", "How sure: all"],
	...(["said", "seen", "guess"] as const).map((how): [string, string] => [
		how,
		LEVELS[how].label,
	]),
];
const STATES: [string, string][] = [
	["current", "Current"],
	["replaced", "Replaced"],
	["wrong", "Marked wrong"],
	["faded", "Faded"],
	["", "Every state"],
];

/** What neod is asked for; `since` only with "new since your last look". */
function filterOf(view: FactsView, since: number): FactFilter {
	return {
		...(view.project
			? { project: view.project === "none" ? null : view.project }
			: {}),
		...(view.kind ? { kind: view.kind } : {}),
		...(view.how ? { how: view.how } : {}),
		...(view.state === "faded"
			? { state: "current" as const, faded: true }
			: view.state
				? { state: view.state }
				: {}),
		...(view.fresh ? { since } : {}),
	};
}

const filtered = (view: FactsView) =>
	view.project !== "" ||
	view.kind !== "" ||
	view.how !== "" ||
	view.fresh ||
	view.state !== "current";

/** Facts that speak against what the owner wrote, or ask for a permission: answered here or on their own page. */
function ToLookAt({
	facts,
	projectName,
}: {
	facts: FactRow[];
	projectName: (id: string | null) => string;
}) {
	const { busy, run } = useFactChange();
	if (facts.length === 0) return null;
	return (
		<section className="card mf-look" aria-label="For you to look at">
			<div className="card-h">
				<h2 className="card-title">
					For you to look at <span className="dim">{facts.length}</span>
				</h2>
			</div>
			<div className="list">
				{facts.map((fact) => (
					<div className="mf-ask" key={fact.id}>
						<p className="mf-ask-t" dir="auto">
							“{visible(fact.text)}”
						</p>
						<p className="mm-p">{doubtText(fact)}</p>
						<p className="t12 dim">
							{visible(projectName(fact.project))} ·{" "}
							{formatDate(fact.happenedAt)} · {LEVELS[howSure(fact)].label}.{" "}
							{toldAtStart(fact)
								? `${BACKGROUND_LINE}.`
								: "Claude is not told this at the start."}
						</p>
						<div className="row g8 wrap-f mt8">
							<Button
								size="sm"
								variant="primary"
								disabled={busy}
								onClick={() =>
									void run(
										() =>
											trpcClient.memory.facts.wrong.mutate({ ids: [fact.id] }),
										{
											title: "Marked wrong",
											sub: "neod won’t learn it again.",
										},
									)
								}
							>
								It is wrong
							</Button>
							{fact.said ? (
								// said in other words too: the fact's page shows every wording first
								<a className="btn btn-sm" href={`/memory/facts/${fact.id}`}>
									Read all {fact.said}
								</a>
							) : (
								<Button
									size="sm"
									disabled={busy}
									onClick={() =>
										void run(
											() =>
												trpcClient.memory.facts.confirm.mutate({ id: fact.id }),
											{
												title: "Saved as yours",
												sub: "It counts as “You said”.",
											},
										)
									}
								>
									It is true
								</Button>
							)}
							<a
								className="btn btn-sm btn-ghost"
								href={`/memory/facts/${fact.id}`}
							>
								Where it comes from
							</a>
						</div>
					</div>
				))}
			</div>
		</section>
	);
}

/** A faded fact, back where it is told and drawn, for good. */
function BringBack({ fact }: { fact: FactRow }) {
	const { busy, run } = useFactChange();
	return (
		<Button
			size="sm"
			disabled={busy}
			onClick={() =>
				void run(() => trpcClient.memory.facts.keep.mutate({ id: fact.id }), {
					title: "Back",
					sub: "It does not fade again.",
				})
			}
		>
			Bring back
		</Button>
	);
}

export function FactsPage() {
	const view = useFactsView();
	const phone = useAppHost()?.kind === "phone";
	const [since] = useState(() => visitFacts(Date.now()));
	const [adding, setAdding] = useState(false);
	const projects = useProjects().data ?? [];
	const status = useDrawStatus().data;
	const query = useFacts(filterOf(view, since));
	const look = useFacts({ state: "current", doubt: true }, !filtered(view));
	const fresh = useFacts({ since, state: "current" }).data?.pages[0];

	const list = query.data?.pages.flatMap((page) => page.facts);
	const total = query.data?.pages[0]?.total;
	const projectName = (id: string | null) =>
		id === null
			? "No project"
			: (projects.find((p) => p.id === id)?.name ?? "A project");
	const doubted = (look.data?.pages[0]?.facts ?? list ?? []).filter(
		(fact) => doubtOf(fact) !== null,
	);
	const newCount = fresh?.total ?? fresh?.facts.length ?? 0;
	const add = (
		<Button variant="primary" icon="plus" onClick={() => setAdding(true)}>
			Add a fact
		</Button>
	);

	let body: React.ReactNode;
	if (list === undefined)
		body = query.error ? (
			<Banner kind="error" title="The facts cannot be read">
				{errorText(query.error)}
			</Banner>
		) : (
			<Skeleton kind="rows" />
		);
	else if (list.length === 0)
		body = filtered(view) ? (
			<Empty
				icon="search-x"
				title="No fact matches"
				text="Nothing with these filters."
				actions={
					<Button onClick={() => setFactsView(NO_FACT_FILTERS)}>
						Clear filters
					</Button>
				}
			/>
		) : (
			<Empty
				icon="diamond"
				title="No facts yet"
				text="Write one yourself, say “remember this” to Claude, or switch on Draw facts."
				actions={add}
			/>
		);
	else
		body = (
			<>
				<p className="mm-count">
					{total !== undefined
						? factCount(total)
						: query.hasNextPage
							? `${factCount(list.length)} and more`
							: factCount(list.length)}
				</p>
				<div className="card mf-list">
					<div className="list">
						{list.map((fact) => (
							<Fragment key={fact.id}>
								{view.state === "faded" ? (
									<div className="mf-faded">
										<FactLink
											fact={fact}
											project={projectName(fact.project)}
											isNew={false}
										/>
										<BringBack fact={fact} />
									</div>
								) : (
									<FactLink
										fact={fact}
										project={projectName(fact.project)}
										isNew={fact.state === "current" && fact.createdAt > since}
									/>
								)}
							</Fragment>
						))}
					</div>
				</div>
				{query.hasNextPage ? (
					<div className="mm-next">
						<Button
							loading={query.isFetchingNextPage}
							onClick={() => void query.fetchNextPage()}
						>
							Show more facts
						</Button>
					</div>
				) : null}
			</>
		);

	return (
		<MemoryFrame
			section="facts"
			title="Facts"
			subtitle="Short things neod remembers: decisions, preferences, lessons, open ends."
			primary={add}
		>
			{phone ? (
				<div className="mm-gap">
					<Button icon="plus" onClick={() => setAdding(true)}>
						Add a fact
					</Button>
				</div>
			) : null}
			<DrawNote status={status} />
			{filtered(view) ? null : <SortOffer />}
			{view.state === "faded" ? (
				<div className="mm-gap">
					<Banner title="Faded facts">
						They were only true for a while, and faded after 14 days. Search
						still finds them. Decisions, preferences, pinned facts and your own
						words never fade.
					</Banner>
				</div>
			) : null}
			{view.project === "none" ? (
				<div className="mm-gap">
					<Banner title="The Assistant’s notes are now facts">
						Its memory shows them as before. Facts without a project are not
						told to Claude Code.
						<BannerLink href="/assistant/memory">
							Open the Assistant’s memory
						</BannerLink>
					</Banner>
				</div>
			) : null}
			{filtered(view) ? null : (
				<ToLookAt facts={doubted} projectName={projectName} />
			)}
			<div className="mm-filters">
				<FilterChip
					value={view.project}
					options={[
						["", "All projects"],
						...projects.map((p): [string, string] => [p.id, p.name]),
						["none", "No project"],
					]}
					onPick={(project) => setFactsView({ project })}
				/>
				<FilterChip
					value={view.kind}
					options={[["", "All kinds"], ...Object.entries(KINDS)]}
					onPick={(kind) =>
						setFactsView({ kind: kind ? MemoryFactKind.parse(kind) : "" })
					}
				/>
				<FilterChip
					value={view.how}
					options={HOW}
					onPick={(how) => setFactsView({ how: how as HowSure | "" })}
				/>
				<FilterChip
					value={view.state}
					unset="current"
					options={STATES}
					onPick={(state) =>
						setFactsView({ state: state as FactsView["state"] })
					}
				/>
				{newCount > 0 ? (
					<button
						type="button"
						className={view.fresh ? "chip is-active" : "chip"}
						aria-pressed={view.fresh}
						onClick={() => setFactsView({ fresh: !view.fresh })}
					>
						New since your last look <em>{newCount}</em>
					</button>
				) : null}
				{filtered(view) ? (
					<button
						type="button"
						className="btn btn-link mm-clear"
						onClick={() => setFactsView(NO_FACT_FILTERS)}
					>
						Clear filters
					</button>
				) : null}
			</div>
			<div aria-live="polite">{body}</div>
			{adding ? <AddFactDialog onClose={() => setAdding(false)} /> : null}
		</MemoryFrame>
	);
}
