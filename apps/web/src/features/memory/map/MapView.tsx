import clsx from "clsx";
import { type ReactNode, useMemo } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Segmented } from "@/components/ui/segmented";
import { errorText } from "@/lib/errors";
import { FilterChip } from "../filter-chip";
import { plural, TIME_OPTIONS, type TimeFilter } from "../model";
import { useProjects } from "../queries";
import type { EngineScene } from "./engine";
import { Glyph } from "./glyph";
import { MapGraph } from "./MapGraph";
import { MapCard } from "./MapItem";
import { MapList } from "./MapList";
import { counts, FILTERED, type MapIndex, nameOf } from "./model";
import type { UseMemoryMap } from "./source";
import { setMapView, useMapView } from "./store";
import { useMapActions, useMapIndex, usePhone } from "./use-map";
import "./map.css";

const NONE: ReadonlyMap<string, number> = new Map();

/** What a grouped map says about itself, with the way out of an open group. */
export function GroupNote({
	index,
	open,
	onClose,
}: {
	index: MapIndex;
	open: readonly string[];
	onClose: () => void;
}): ReactNode {
	if (!index.map.grouped) return null;
	const projects = open.filter((id) => id.startsWith("g_"));
	const last = projects.at(-1)?.slice(2);
	if (!last)
		return (
			<span>
				{plural(counts(index.map).items, "item")}, so they are grouped by
				project. Open a group to see inside.
			</span>
		);
	const project = index.byId.get(last) ?? index.byId.get(`g_${last}`);
	return (
		<>
			<span>
				{projects.length > 1 ? (
					`${projects.length} groups are open`
				) : (
					<>
						<bdi>{project ? nameOf(project) : "No project"}</bdi> is open
					</>
				)}
			</span>
			<Button size="sm" onClick={onClose}>
				{projects.length > 1 ? "Close groups" : "Close group"}
			</Button>
		</>
	);
}

function Filters() {
	const view = useMapView();
	const projects = useProjects().data ?? [];
	return (
		<div className="mm-filters">
			{FILTERED.map(({ kind, title }) => (
				<button
					type="button"
					key={kind}
					className={clsx("chip", view.kinds[kind] && "is-active")}
					aria-pressed={view.kinds[kind]}
					onClick={() =>
						setMapView({
							kinds: { ...view.kinds, [kind]: !view.kinds[kind] },
						})
					}
				>
					<Glyph kind={kind} />
					{title}
				</button>
			))}
			<span className="mm-sep" aria-hidden="true" />
			<FilterChip
				value={view.project}
				options={[
					["", "All projects"],
					...projects.map((p): [string, string] => [p.id, p.name]),
				]}
				onPick={(project) => setMapView({ project })}
			/>
			<FilterChip
				value={view.days}
				options={TIME_OPTIONS}
				onPick={(days) =>
					setMapView({ days: days as TimeFilter, now: Date.now() })
				}
			/>
			<button
				type="button"
				className={clsx("chip", view.old && "is-active")}
				aria-pressed={view.old}
				onClick={() => setMapView({ old: !view.old })}
			>
				Old and replaced
			</button>
		</div>
	);
}

export function MapView({ useMap }: { useMap: UseMemoryMap }) {
	const view = useMapView();
	const { index, error } = useMapIndex(useMap, view);
	const phone = usePhone();
	const actions = useMapActions(index, view);
	const show = view.view ?? (phone ? "list" : "graph");
	const selected =
		view.selected && index?.byId.has(view.selected) ? view.selected : null;
	const { kinds, project, days, old, open } = view;
	const frameKey = JSON.stringify([kinds, project, days, old]);
	const scene = useMemo<EngineScene | null>(
		() =>
			index
				? {
						index,
						selected,
						results: null,
						inside: NONE,
						open,
						frameKey,
					}
				: null,
		[index, selected, open, frameKey],
	);

	if (!index || !scene)
		return error ? (
			<Banner kind="error" title="The map cannot be read">
				{errorText(error)}
			</Banner>
		) : (
			<Skeleton kind="rows" />
		);
	if (index.map.total === 0)
		return (
			<Empty
				icon="brain"
				title="Nothing on the map yet"
				text="It fills as neod remembers conversations and facts."
			/>
		);

	const { items, projects } = counts(index.map);
	const chosen = selected ? index.byId.get(selected) : undefined;
	const note = index.map.grouped ? (
		<GroupNote index={index} open={open} onClose={actions.closeGroups} />
	) : items === 0 ? (
		<span>Nothing with these filters.</span>
	) : null;

	return (
		<div className={clsx("mm-map", phone && "is-phone")}>
			<div className="mm-maphead">
				<span className="dim t12" aria-live="polite">
					{plural(items, "item")} in {plural(projects, "project")}
				</span>
				<Segmented
					size="md"
					label="Show as"
					value={show}
					onValueChange={(value) =>
						setMapView({ view: value === "list" ? "list" : "graph" })
					}
					options={[
						{ value: "graph", label: "Graph", icon: "network" },
						{ value: "list", label: "List", icon: "list" },
					]}
				/>
			</div>
			<Filters />
			{show === "list" ? (
				<>
					{note ? <div className="mm-note">{note}</div> : null}
					<MapList
						index={index}
						view={view}
						actions={{
							select: actions.select,
							open: actions.open,
							openBubble: actions.openBubble,
							closeBubble: actions.closeBubble,
						}}
						rowExtra={
							phone
								? () => (
										<Button
											size="sm"
											icon="network"
											onClick={() => setMapView({ view: "graph", card: true })}
										>
											Show in graph
										</Button>
									)
								: undefined
						}
					/>
				</>
			) : (
				<MapGraph
					scene={scene}
					sheet={phone}
					legendOpen={!phone}
					card={
						chosen && view.card ? (
							<MapCard
								index={index}
								node={chosen}
								missed={false}
								onClose={() => setMapView({ card: false })}
							/>
						) : null
					}
					status={note}
					onPick={actions.select}
					onOpen={actions.openId}
					onOpenBubble={actions.openBubble}
					onCloseGroups={actions.closeGroups}
				/>
			)}
		</div>
	);
}
