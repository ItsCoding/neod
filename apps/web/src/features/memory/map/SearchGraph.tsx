import {
	type MouseEvent,
	type ReactNode,
	useEffect,
	useMemo,
	useRef,
} from "react";
import { isPlainClick } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { Segmented } from "@/components/ui/segmented";
import { errorText } from "@/lib/errors";
import { usePageList } from "../pages/queries";
import { useSearch } from "../search-store";
import { useSearchResults } from "../use-search";
import type { EngineScene } from "./engine";
import { GroupNote } from "./GroupNote";
import { MapGraph } from "./MapGraph";
import { MapCard } from "./MapItem";
import { type Found, foundIn, openFor } from "./model";
import type { UseMemoryMap } from "./source";
import { setGraphHidden, setMapView, useMapView } from "./store";
import { useMapActions, useMapIndex, usePhone } from "./use-map";
import "./map.css";

// The graph beside a search: the results are bright in it. A press on a result moves the graph to it, the next one opens
// it; where no graph is to be seen (hidden, or a phone's list of results) the first press opens.

/** What the search found that has a dot; null while nothing is typed. Assistant chats have none. */
function useFound(): Found[] | null {
	const typed = useSearch().q.trim() !== "";
	const { conversations, facts, pages, isPending } = useSearchResults();
	// a hit of a page says neither its project nor its date: the list of pages does
	const list = usePageList((pages?.length ?? 0) > 0).data;
	const key = JSON.stringify([
		conversations.map((c) => [c.session, c.project, c.at]),
		(facts ?? []).map((f) => [f.id, f.project, f.happenedAt]),
		(pages ?? []).map(({ page }) => {
			const of = list?.find((p) => p.id === page);
			return [page, of?.project ?? null, of?.changedAt ?? 0];
		}),
	]);
	const found = useMemo(
		() =>
			(JSON.parse(key) as [string, string | null, number][][])
				.flat()
				.map(([id, project, date]) => ({ id, project, date })),
		[key],
	);
	return typed && !isPending ? found : null;
}

const resultOf = (box: HTMLElement | null, id: string) =>
	[...(box?.querySelectorAll<HTMLElement>("[data-map-id]") ?? [])].find(
		(el) => el.dataset.mapId === id,
	);

function SearchMap({
	useMap,
	found,
	phone,
}: {
	useMap: UseMemoryMap;
	found: Found[] | null;
	phone: boolean;
}) {
	const view = useMapView();
	// the whole memory: the search's own filters narrow the results, not the map
	const { index, error } = useMapIndex(useMap, {
		...view,
		kinds: { page: true, fact: true, conversation: true },
		project: "",
		days: "",
		old: true,
	});
	const actions = useMapActions(index, view);
	const selected =
		view.selected && index?.byId.has(view.selected) ? view.selected : null;
	const where = useMemo(
		() => (index && found ? foundIn(index, found) : null),
		[index, found],
	);

	// a chosen result that stands in a bubble: the bubble opens
	useEffect(() => {
		if (!index || !view.selected) return;
		const item = found?.find((f) => f.id === view.selected);
		if (!item) return;
		for (const bubble of openFor(index, item)) actions.openBubble(bubble);
	});

	const scene = useMemo<EngineScene | null>(
		() =>
			index
				? {
						index,
						selected,
						results: where?.ids ?? null,
						inside: where?.inside ?? new Map(),
						open: view.open,
						frameKey: "search",
					}
				: null,
		[index, selected, where, view.open],
	);

	if (!scene || !index)
		return error ? (
			<Banner kind="error" title="The map cannot be read">
				{errorText(error)}
			</Banner>
		) : (
			<Skeleton kind="rows" />
		);
	const chosen = selected ? index.byId.get(selected) : undefined;
	const hit = !!found?.some((f) => f.id === selected);
	return (
		<MapGraph
			scene={scene}
			sheet={phone}
			legendOpen={false}
			tools={
				phone ? null : (
					<Button size="sm" icon="eye-off" onClick={() => setGraphHidden(true)}>
						Hide graph
					</Button>
				)
			}
			card={
				chosen && view.card ? (
					<MapCard
						index={index}
						node={chosen}
						missed={!!found && chosen.kind !== "project" && !hit}
						onClose={() => setMapView({ card: false })}
						extra={
							phone && hit ? (
								<Button
									size="sm"
									onClick={() => setMapView({ tab: "results", card: false })}
								>
									Show in results
								</Button>
							) : null
						}
					/>
				) : null
			}
			status={
				found?.length === 0 ? (
					<span>Nothing to highlight</span>
				) : index.map.grouped ? (
					<GroupNote
						index={index}
						open={view.open}
						onClose={actions.closeGroups}
					/>
				) : null
			}
			onPick={actions.select}
			onOpen={actions.openId}
			onOpenBubble={actions.openBubble}
			onCloseGroups={actions.closeGroups}
		/>
	);
}

export function SearchGraph({
	useMap,
	children,
}: {
	useMap: UseMemoryMap;
	/** The results, as the search shows them; a row with `data-map-id` has a dot. */
	children: ReactNode;
}) {
	const view = useMapView();
	const phone = usePhone();
	const found = useFound();
	const box = useRef<HTMLDivElement>(null);
	const beside = !phone && !view.graphHidden;

	// another search lets go of the chosen result, so that the new ones are bright
	const { q, filters } = useSearch();
	const asked = JSON.stringify([q, filters]);
	const before = useRef(asked);
	useEffect(() => {
		if (before.current === asked) return;
		before.current = asked;
		setMapView({ selected: null, card: false });
	}, [asked]);

	// the chosen result is marked; one chosen on the graph is brought into view
	const shown = useRef<string | null>(null);
	useEffect(() => {
		for (const el of box.current?.querySelectorAll<HTMLElement>(
			"[data-map-selected]",
		) ?? []) {
			el.removeAttribute("data-map-selected");
			el.removeAttribute("aria-current");
		}
		if (!view.selected) {
			shown.current = null;
			return;
		}
		const row = resultOf(box.current, view.selected);
		if (!row) {
			shown.current = null;
			return;
		}
		if (beside || phone) {
			row.setAttribute("data-map-selected", "");
			row.setAttribute("aria-current", "true");
		}
		if (shown.current !== view.selected) {
			shown.current = view.selected;
			row.scrollIntoView?.({ block: "nearest" });
		}
	});

	const pick = (event: MouseEvent) => {
		if (!isPlainClick(event)) return;
		const row = (event.target as Element).closest<HTMLElement>("[data-map-id]");
		const id = row?.dataset.mapId;
		if (!id || id === view.selected) return;
		event.preventDefault();
		setMapView({ selected: id, card: false });
	};

	if (phone)
		return (
			<>
				<div className="mm-graphtabs">
					<Segmented
						block
						size="md"
						label="Show as"
						value={view.tab}
						onValueChange={(tab) => {
							shown.current = null;
							setMapView({
								tab: tab === "graph" ? "graph" : "results",
								card: tab === "graph" && view.selected !== null,
							});
						}}
						options={[
							{
								value: "results",
								label: "Results",
								...(found ? { count: found.length } : {}),
							},
							{ value: "graph", label: "Graph" },
						]}
					/>
				</div>
				{view.tab === "graph" ? (
					<div className="mm-phonegraph">
						<SearchMap useMap={useMap} found={found} phone />
					</div>
				) : (
					<div ref={box}>{children}</div>
				)}
			</>
		);

	if (view.graphHidden)
		return (
			<>
				<div className="mm-showgraph">
					<Button
						size="sm"
						icon="network"
						onClick={() => setGraphHidden(false)}
					>
						Show graph
					</Button>
				</div>
				<div ref={box}>{children}</div>
			</>
		);

	return (
		<div className="mm-split">
			<div className="mm-results" ref={box} onClickCapture={pick}>
				{children}
			</div>
			<SearchMap useMap={useMap} found={found} phone={false} />
		</div>
	);
}
