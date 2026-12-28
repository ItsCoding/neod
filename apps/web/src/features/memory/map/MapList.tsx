import type { MapNode } from "@neo/shared";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { plural } from "../model";
import { Glyph } from "./glyph";
import { MapRow, projectOf } from "./MapItem";
import {
	linkedOf,
	type MapIndex,
	nameOf,
	type Section,
	sectionKey,
	sectionsOf,
} from "./model";
import { type MapViewState, setMapView } from "./store";

// The map as a list: the same items under the same filters, grouped by project, each with its links and what can be done
// with it. It is what a phone starts with and what is read aloud best.

/** How many rows a group starts with, and how many more each further press adds. */
const FIRST = 4;
const STEP = 100;

export interface ListActions {
	select(id: string): void;
	open(node: MapNode): void;
	openBubble(id: string): void;
	closeBubble(id: string): void;
}

export function MapList({
	index,
	view,
	actions,
	rowExtra,
}: {
	index: MapIndex;
	view: MapViewState;
	actions: ListActions;
	/** More actions of a chosen row. */
	rowExtra?: (node: MapNode) => ReactNode;
}) {
	const sections = sectionsOf(index);
	const box = useRef<HTMLDivElement>(null);
	const [allLinks, setAllLinks] = useState<string | null>(null);
	/** A row a link led to: the keyboard goes there once it is on the screen. */
	const [goTo, setGoTo] = useState<string | null>(null);

	useEffect(() => {
		if (!goTo) return;
		// ids are letters, digits, `_` and `-`
		const row = box.current?.querySelector<HTMLElement>(
			`[data-row="${goTo}"] > .mm-item`,
		);
		if (!row) return;
		row.focus({ preventScroll: true });
		row.scrollIntoView?.({ block: "nearest" });
		setGoTo(null);
	});

	const follow = (node: MapNode) => {
		if (node.kind === "group") return actions.openBubble(node.id);
		const key = sectionKey(node);
		setMapView({ shut: { ...view.shut, [key]: false } });
		actions.select(node.id);
		setGoTo(node.id);
	};

	const row = (node: MapNode) => (
		<MapRow
			key={node.id}
			node={node}
			project={projectOf(index, node)}
			on={view.selected === node.id}
			links={view.selected === node.id ? linkedOf(index, node.id) : []}
			allLinks={allLinks === node.id}
			onPick={() =>
				view.selected === node.id ? actions.open(node) : actions.select(node.id)
			}
			onLink={follow}
			onAllLinks={() => setAllLinks(node.id)}
			extra={rowExtra?.(node)}
		/>
	);

	const selected = view.selected ? index.byId.get(view.selected) : undefined;
	const holds = (s: Section) =>
		selected !== undefined && sectionKey(selected) === s.key;

	const body = (s: Section) => (
		<>
			{s.projectNode ? (
				<div className="mm-rows card">{row(s.projectNode)}</div>
			) : null}
			{s.kinds.map(({ kind, title, items }) => {
				const key = `${s.key}:${kind}`;
				const room = view.more[key] ?? FIRST;
				const shown = items.slice(0, room);
				const chosen = items.find((n) => n.id === view.selected);
				if (chosen && !shown.includes(chosen)) shown.unshift(chosen);
				const next = room === FIRST ? STEP : room + STEP;
				return (
					<div key={kind}>
						<h3 className="mm-h3">
							{title} <em>{items.length.toLocaleString("en-GB")}</em>
						</h3>
						<div className="mm-rows card">{shown.map(row)}</div>
						{items.length > room ? (
							<p className="mm-rows-more">
								<Button
									size="sm"
									onClick={() =>
										setMapView({ more: { ...view.more, [key]: next } })
									}
								>
									{next >= items.length
										? `Show all ${items.length.toLocaleString("en-GB")}`
										: `Show ${next - room} more`}
								</Button>
							</p>
						) : null}
					</div>
				);
			})}
			{s.months.length > 0 ? (
				<div>
					<h3 className="mm-h3">By month</h3>
					<ul className="mm-months">
						{s.months.map((month) => (
							<li key={month.id}>
								<button
									type="button"
									className="chip"
									onClick={() => actions.openBubble(month.id)}
								>
									<Glyph kind="group" />
									{nameOf(month)}
									<em>{plural(month.count ?? 0, "item")}</em>
								</button>
							</li>
						))}
					</ul>
				</div>
			) : null}
			<div className="mm-months">
				{view.open
					.filter((id) => id.startsWith(`m_${s.key}_`))
					.map((id) => (
						<button
							type="button"
							className="chip"
							key={id}
							onClick={() => actions.closeBubble(id)}
						>
							Close{" "}
							{nameOf({
								id,
								kind: "group",
								label: `${id.slice(-6, -2)}-${id.slice(-2)}`,
								project: null,
								x: 0,
								y: 0,
							})}
						</button>
					))}
			</div>
			{s.kinds.length === 0 && s.months.length === 0 ? (
				<p className="muted t12">Nothing else with these filters.</p>
			) : null}
		</>
	);

	return (
		<div className="mm-list" ref={box}>
			{sections.map((s) => {
				const bubble = `g_${s.key}`;
				const opened = view.open.includes(bubble);
				const shut = s.group
					? true
					: (view.shut[s.key] ??
						(!opened &&
							s.key !== "shared" &&
							sections.length > 2 &&
							!holds(s)));
				const toggle = () => {
					if (s.group) {
						setMapView({ shut: { ...view.shut, [s.key]: false } });
						actions.openBubble(s.group.id);
					} else if (opened) actions.closeBubble(bubble);
					else setMapView({ shut: { ...view.shut, [s.key]: !shut } });
				};
				return (
					<section className="mm-proj" key={s.key}>
						<h2>
							<button
								type="button"
								aria-expanded={!shut}
								aria-label={`${s.name}, ${plural(s.total, "item")}`}
								onClick={toggle}
							>
								<Icon name="chevron-right" size="sm" />
								<Glyph kind={s.key === "shared" ? "topic" : "project"} />
								<span dir="auto">{s.name}</span>
								<em>{plural(s.total, "item")}</em>
							</button>
						</h2>
						{shut ? null : body(s)}
					</section>
				);
			})}
		</div>
	);
}
