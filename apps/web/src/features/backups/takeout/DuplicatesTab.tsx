import type {
	Stack,
	TakeoutDuplicateScope,
	TakeoutDuplicates,
	TakeoutStackRun,
	TakeoutView,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyLine, Skeleton } from "@/components/ui/empty";
import { Kv } from "@/components/ui/kv";
import { stacksKey } from "@/features/docker/queries";
import { openUrlOf } from "@/features/docker/StackMenu";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { formatDateTime, useZone } from "../shell/format";
import {
	useTakeoutCall,
	useTakeoutDuplicateGroups,
	useTakeoutDuplicates,
} from "./queries";
import { TakeoutRunPanel } from "./RunPanel";

const count = (n: number) => n.toLocaleString("en-US");

const DUPLICATE_KINDS = ["duplicates"] as const;

interface ScopeText {
	scope: TakeoutDuplicateScope;
	title: string;
	desc: string;
}

/** The three lists (spec 10), in the order the owner meets them. */
const SCOPES: ScopeText[] = [
	{
		scope: "takeout",
		title: "Copies inside the Takeout",
		desc: "The same file under more than one name or folder, mostly the same photo in an album and in its year.",
	},
	{
		scope: "icloud",
		title: "Copies inside iCloud",
		desc: "Photos that iCloud holds twice with the same content. Immich can show these together as a stack.",
	},
	{
		scope: "across",
		title: "In both Takeout and iCloud",
		desc: "A Google file that is also an iCloud original. Listed for your information.",
	},
];

/** The CSV of one list (or all of them). */
export function duplicatesCsvHref(scope: TakeoutDuplicateScope | "all") {
	return `/api/backups/takeout/report.csv?${new URLSearchParams({ category: "duplicates", scope }).toString()}`;
}

/**
 * Immich's own page of similar pictures, at the address the Stacks list opens Immich at (its first public name, else its internal
 * address). Null when Immich is not a stack neo knows: the page then says where to look instead of guessing a port.
 */
export function immichDuplicatesHref(
	stacks: Stack[] | undefined,
	project: string | null,
): string | null {
	const stack = project ? stacks?.find((s) => s.name === project) : undefined;
	const base = stack ? openUrlOf(stack) : null;
	return base ? `${base.replace(/\/+$/, "")}/utilities/duplicates` : null;
}

const RUN_STATE: Record<
	TakeoutStackRun["state"],
	{ label: string; kind: BadgeKind }
> = {
	running: { label: "Not finished", kind: "warn" },
	done: { label: "Done", kind: "success" },
	failed: { label: "Stopped by an error", kind: "error" },
	stopped: { label: "Stopped", kind: "warn" },
	undone: { label: "Taken apart", kind: "outline" },
	damaged: { label: "Damaged record", kind: "error" },
};

function GroupList({
	scope,
	stamp,
}: {
	scope: TakeoutDuplicateScope;
	stamp: number | null;
}) {
	const groups = useTakeoutDuplicateGroups(scope, true, stamp);
	if (groups.isError)
		return (
			<Banner kind="error" title="Could not read this list">
				{errorText(groups.error)}
			</Banner>
		);
	if (groups.isPending) return <Skeleton lines={4} />;
	const all = groups.data.pages.flatMap((p) => p.groups);
	if (all.length === 0) return <EmptyLine>Nothing in this list.</EmptyLine>;
	return (
		<div className="stack-12">
			<ul className="stack-8" aria-label="Groups of the same file">
				{all.map((g) => (
					<li key={g.id} className="stack-8">
						<span className="bk-help">
							{`${count(g.members)} files`}
							{g.size === null ? "" : `, ${count(g.size)} bytes each`}
						</span>
						<ul>
							{g.items.map((item, i) => (
								// names are the owner's own text: React writes them as text, whatever is in them
								// biome-ignore lint/suspicious/noArrayIndexKey: a group lists the same file twice by name only
								<li key={i} className="mono">
									{item.folder ? `${item.folder} / ${item.name}` : item.name}
									<span className="bk-help">
										{item.side === "icloud" ? " (iCloud)" : " (Google)"}
									</span>
								</li>
							))}
							{g.members > g.items.length ? (
								<li className="bk-help">
									{`and ${count(g.members - g.items.length)} more (all are in the CSV)`}
								</li>
							) : null}
						</ul>
					</li>
				))}
			</ul>
			{groups.hasNextPage ? (
				<Button
					loading={groups.isFetchingNextPage}
					onClick={() => groups.fetchNextPage()}
				>
					Show the next 50
				</Button>
			) : null}
		</div>
	);
}

function ImmichFacts({ found }: { found: TakeoutDuplicates }) {
	const zone = useZone();
	const stacks = useQuery({
		queryKey: stacksKey,
		enabled: found.immichProject !== null,
		queryFn: () => trpcClient.stacks.list.query(),
	});
	const href = immichDuplicatesHref(stacks.data, found.immichProject);
	const seen = found.immich;
	if (!seen)
		return (
			<p className="bk-help">
				neod has not asked Immich yet. Looking only reads: nothing in Immich is
				changed.
			</p>
		);
	return (
		<div className="stack-12">
			<Kv
				items={[
					{ k: "Asked", value: formatDateTime(seen.checkedAt, zone) },
					{ k: "Takeout files asked about", value: count(seen.files) },
					{ k: "Immich has already", value: count(seen.have) },
					{ k: "Of those, from your iCloud copy", value: count(seen.neo) },
					{ k: "Of those, from somewhere else", value: count(seen.other) },
					...(seen.unclassified > 0
						? [
								{
									k: "Could not be told apart",
									value: count(seen.unclassified),
								},
							]
						: []),
				]}
			/>
			{seen.duplicateGroups === null ? (
				<p className="bk-help">This Immich does not list similar pictures.</p>
			) : seen.duplicateGroups === 0 ? (
				<p className="bk-help">Immich found no similar pictures.</p>
			) : (
				<p>
					{`Immich found ${count(seen.duplicateGroups)} groups of similar pictures${seen.duplicateAssets === null ? "" : ` (${count(seen.duplicateAssets)} pictures)`}. `}
					{href ? (
						<a href={href} target="_blank" rel="noreferrer">
							Review similar pictures in Immich
						</a>
					) : (
						"Open Immich and look under Utilities, Duplicates."
					)}
				</p>
			)}
		</div>
	);
}

/** The Duplicates tab (spec 10 and 11.2): exact duplicates, listed and exported; stacked in Immich on request, never deleted. */
export function DuplicatesTab({ view }: { view: TakeoutView }) {
	const stamp = `${view.active?.kind ?? "idle"}-${view.audit?.at ?? 0}`;
	const counts = useTakeoutDuplicates(true, stamp);
	const zone = useZone();
	const [shown, setShown] = useState<TakeoutDuplicateScope | null>(null);
	const check = useTakeoutCall(() =>
		trpcClient.backups.takeout.duplicates.check.mutate(),
	);
	const stack = useTakeoutCall(
		(builtAt: number) =>
			trpcClient.backups.takeout.duplicates.stack.mutate({ builtAt }),
		"Stack your iCloud photos that are exact copies of each other in Immich. Nothing is deleted, and the stacks can be taken apart again",
	);
	const unstack = useTakeoutCall(
		(runId: string) =>
			trpcClient.backups.takeout.duplicates.unstack.mutate({ runId }),
		"Take these stacks apart in Immich. Only stacks that neod made and that are still as neod made them",
	);
	const running = view.active !== null;
	const mine =
		view.active !== null &&
		(DUPLICATE_KINDS as readonly string[]).includes(view.active.kind);
	const busy = running ? "Wait until the running job has ended." : null;
	const found = counts.data;
	if (counts.isError)
		return (
			<Banner kind="error" title="Could not read the duplicates">
				{errorText(counts.error)}
			</Banner>
		);
	if (!found) return <Skeleton lines={5} />;
	const problem = check.problem ?? stack.problem ?? unstack.problem;
	const noImmich = found.connected
		? null
		: "Immich is not connected. Connect it on the Repair tab.";
	const askWhy = busy ?? noImmich;
	const stackWhy =
		askWhy ??
		(found.scopes.icloud.groups === 0
			? "The iCloud archive has no exact duplicates to stack."
			: null);
	return (
		<div className="stack-16">
			{mine ? (
				<Card title="Working">
					<TakeoutRunPanel />
				</Card>
			) : null}
			{problem ? (
				<Banner kind="error" title="It did not start">
					{problem}
				</Banner>
			) : null}
			{found.builtAt === null ? (
				<Empty
					icon="copy"
					title="No duplicates yet"
					text="They are found when the report is built. Build the report on the Report tab."
				/>
			) : (
				<Card
					title="Exact duplicates"
					subtitle={`Files with exactly the same content, found when the report was built (${formatDateTime(found.builtAt, zone)}). neod lists them and never deletes a photo or a file.`}
					actions={
						<Button asChild size="sm" icon="download">
							<a href={duplicatesCsvHref("all")} download>
								Download CSV of all
							</a>
						</Button>
					}
				>
					<ul className="stack-16" aria-label="Lists of duplicates">
						{SCOPES.map((s) => {
							const c = found.scopes[s.scope];
							return (
								<li key={s.scope} className="stack-8">
									<div className="row between wrap-f g8">
										<strong>{s.title}</strong>
										<span className="row g8">
											<Button
												size="sm"
												disabled={c.groups === 0}
												onClick={() =>
													setShown(shown === s.scope ? null : s.scope)
												}
											>
												{shown === s.scope
													? `Hide ${s.title.toLowerCase()}`
													: `Show ${s.title.toLowerCase()}`}
											</Button>
											<Button asChild size="sm" icon="download">
												<a href={duplicatesCsvHref(s.scope)} download>
													CSV
												</a>
											</Button>
										</span>
									</div>
									<p className="bk-help">
										{c.groups === 0
											? "None found."
											: `${count(c.groups)} ${c.groups === 1 ? "group" : "groups"}, ${count(c.extra)} extra ${c.extra === 1 ? "file" : "files"}. ${s.desc}`}
									</p>
									{shown === s.scope ? (
										<GroupList scope={s.scope} stamp={found.builtAt} />
									) : null}
								</li>
							);
						})}
					</ul>
				</Card>
			)}
			<Card
				title="Immich"
				subtitle="Ask Immich what it holds already, and let it show your iCloud copies together. Nothing is deleted."
				actions={
					<>
						<Button
							icon="search"
							loading={check.isPending}
							{...(askWhy ? { disabledReason: askWhy } : {})}
							onClick={() => check.mutate(undefined)}
						>
							Look in Immich
						</Button>
						<Button
							variant="primary"
							icon="layers"
							loading={stack.isPending}
							{...(stackWhy ? { disabledReason: stackWhy } : {})}
							onClick={() => {
								if (found.builtAt !== null) stack.mutate(found.builtAt);
							}}
						>
							Stack exact duplicates in Immich…
						</Button>
					</>
				}
			>
				{noImmich ? (
					<Banner kind="info" title="Immich is not connected">
						{noImmich}
					</Banner>
				) : null}
				<ImmichFacts found={found} />
				<p className="bk-help">
					Stacking puts copies of one iCloud photo together in Immich under one
					picture. The files stay where they are and can be taken apart again.
					Photos that are not in Immich yet are left out.
				</p>
			</Card>
			{found.runs.length > 0 ? (
				<Card
					title="What was stacked"
					subtitle="Taking a run apart removes only the stacks neod made, and only while they are as neod made them."
				>
					<ul className="stack-12" aria-label="Stacking runs">
						{found.runs.map((r) => {
							const state = r.undone ? RUN_STATE.undone : RUN_STATE[r.state];
							const stacked = r.counts.stacked ?? 0;
							return (
								<li key={r.id} className="stack-8">
									<div className="row between wrap-f g8">
										<span>
											{formatDateTime(r.at, zone)}{" "}
											<Badge kind={state.kind}>{state.label}</Badge>
										</span>
										{r.undone || r.state === "damaged" ? null : (
											<Button
												size="sm"
												icon="undo"
												loading={unstack.isPending}
												{...(askWhy ? { disabledReason: askWhy } : {})}
												onClick={() => unstack.mutate(r.id)}
											>
												Take them apart
											</Button>
										)}
									</div>
									<p className="bk-help">
										{[
											`${count(stacked)} ${stacked === 1 ? "stack" : "stacks"} made`,
											...(r.counts.alreadyStacked
												? [`${count(r.counts.alreadyStacked)} already stacked`]
												: []),
											...(r.counts.notInImmich
												? [`${count(r.counts.notInImmich)} not in Immich`]
												: []),
											...(r.counts.tooMany
												? [`${count(r.counts.tooMany)} with too many photos`]
												: []),
											...(r.counts.refused
												? [`${count(r.counts.refused)} refused by Immich`]
												: []),
											...(r.counts.undecided
												? [
														`${count(r.counts.undecided)} left alone because Immich did not say whether they are stacked already`,
													]
												: []),
										].join(", ")}
										.
									</p>
									{r.state === "damaged" ? (
										<p className="bk-help">
											The record of this run is damaged. The stacks neod could
											find were taken apart; neod does not guess at the others.
											They stay in Immich, where they can be taken apart by
											hand.
										</p>
									) : null}
								</li>
							);
						})}
					</ul>
				</Card>
			) : null}
		</div>
	);
}
