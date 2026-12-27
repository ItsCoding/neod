import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Segmented } from "@/components/ui/segmented";
import { useAppHost } from "@/features/native/app-host";
import { errorText } from "@/lib/errors";
import { factCount } from "../facts-model";
import { plural } from "../model";
import { visible } from "../safe-text";
import { type TopicMapData, useTopicMap } from "../topics-api";
import { type Dot, layoutTopics } from "./topic-layout";
import "./topic-map.css";

// The map of projects and the topics their facts are about. A click on a project shows it alone; a topic opens its page.

function Point({
	dot,
	dim,
	onLight,
	onOpen,
}: {
	dot: Dot;
	dim: boolean;
	onLight: (id: string | null) => void;
	onOpen: () => void;
}) {
	const label = dot.label ? visible(dot.label) : "";
	const anchor =
		dot.side === "left" ? "end" : dot.side === "right" ? "start" : "middle";
	const shape =
		dot.kind === "project" ? (
			<>
				<circle cx={dot.x} cy={dot.y} r={dot.r + 4} className="tm-ring" />
				<circle cx={dot.x} cy={dot.y} r={dot.r} className="tm-project" />
			</>
		) : dot.kind === "fact" ? (
			<path
				d={`M${dot.x} ${dot.y - dot.r}l${dot.r} ${dot.r}l${-dot.r} ${dot.r}l${-dot.r} ${-dot.r}z`}
				className="tm-fact"
			/>
		) : (
			<rect
				x={dot.x - dot.r}
				y={dot.y - dot.r}
				width={dot.r * 2}
				height={dot.r * 2}
				rx={3}
				className={dot.kind === "own" ? "tm-own" : "tm-topic"}
			/>
		);
	if (dot.kind === "fact")
		return <g className={dim ? "is-dim" : ""}>{shape}</g>;
	return (
		// biome-ignore lint/a11y/useSemanticElements: a point of a drawing has no element of its own
		<g
			role="button"
			tabIndex={0}
			aria-label={`${dot.kind === "project" ? "Project" : "Topic"} ${label}`}
			className={dim ? "tm-point is-dim" : "tm-point"}
			onClick={onOpen}
			onKeyDown={(event) => {
				if (event.key !== "Enter" && event.key !== " ") return;
				event.preventDefault();
				onOpen();
			}}
			onPointerEnter={() => onLight(dot.id)}
			onPointerLeave={() => onLight(null)}
			onFocus={() => onLight(dot.id)}
			onBlur={() => onLight(null)}
		>
			{shape}
			<text
				x={
					dot.side === "left"
						? dot.x - dot.r - 8
						: dot.side === "right"
							? dot.x + dot.r + 8
							: dot.x
				}
				y={dot.side ? dot.y + 4 : dot.y + dot.r + 14}
				textAnchor={anchor}
			>
				{label}
			</text>
			{dot.sub ? (
				<text
					x={dot.x}
					y={dot.y + dot.r + 28}
					textAnchor="middle"
					className="tm-sub"
				>
					{dot.sub}
				</text>
			) : null}
		</g>
	);
}

function Graph({
	map,
	project,
	onProject,
}: {
	map: TopicMapData;
	project: string;
	onProject: (id: string) => void;
}) {
	const go = useGo();
	const [lit, setLit] = useState<string | null>(null);
	const layout = layoutTopics(map, project);
	const at = new Map(layout.dots.map((dot) => [dot.id, dot]));
	const near = new Set<string>(lit ? [lit] : []);
	if (lit)
		for (const [from, to] of layout.lines) {
			if (from === lit) near.add(to);
			if (to === lit) near.add(from);
		}
	return (
		<svg
			className="tm-svg"
			viewBox={`0 0 ${layout.width} ${layout.height}`}
			aria-label="Projects and their topics"
		>
			{layout.lines.map(([from, to]) => {
				const [a, b] = [at.get(from), at.get(to)];
				if (!a || !b) return null;
				const on = lit !== null && (from === lit || to === lit);
				return (
					<line
						key={`${from} ${to}`}
						x1={a.x}
						y1={a.y}
						x2={b.x}
						y2={b.y}
						className={on ? "tm-line is-lit" : "tm-line"}
					/>
				);
			})}
			{layout.dots.map((dot) => (
				<Point
					key={dot.id}
					dot={dot}
					dim={lit !== null && !near.has(dot.id)}
					onLight={setLit}
					onOpen={() =>
						dot.kind === "project"
							? onProject(dot.id)
							: go(`/memory/topics/${dot.id}`)
					}
				/>
			))}
		</svg>
	);
}

/** The same as rows: what a phone starts with and what a screen reader reads. */
function List({
	map,
	onProject,
}: {
	map: TopicMapData;
	onProject: (id: string) => void;
}) {
	const [find, setFind] = useState("");
	const wanted = find.trim().toLowerCase();
	const matches = (name: string) => name.toLowerCase().includes(wanted);
	const nameOf = (id: string) =>
		map.projects.find((p) => p.id === id)?.name ?? "A project";
	return (
		<div className="stack-16">
			<input
				className="control"
				type="search"
				aria-label="Find a topic or project"
				placeholder="Find a topic or project"
				value={find}
				onChange={(event) => setFind(event.target.value)}
			/>
			<section className="card" aria-label="Topics">
				<div className="list">
					{map.topics
						.filter((t) => matches(t.name))
						.sort((a, b) => b.projects.length - a.projects.length)
						.map((topic) => (
							<a
								className="lrow is-link"
								key={topic.id}
								href={`/memory/topics/${topic.id}`}
							>
								<div className="name-2">
									<b dir="auto">{visible(topic.name)}</b>
									<span className="mf-meta">
										{topic.projects
											.map((p) => visible(nameOf(p.project)))
											.join(", ")}
									</span>
								</div>
							</a>
						))}
				</div>
			</section>
			<section className="card" aria-label="Projects">
				<div className="list">
					{map.projects
						.filter((p) => matches(p.name))
						.map((p) => (
							<button
								type="button"
								className="lrow is-link"
								key={p.id}
								onClick={() => onProject(p.id)}
							>
								<div className="name-2">
									<b dir="auto">{visible(p.name)}</b>
									<span className="mf-meta">
										{factCount(p.facts)}
										{p.apart ? " · kept to itself" : ""}
									</span>
								</div>
							</button>
						))}
				</div>
			</section>
		</div>
	);
}

export function TopicMap() {
	const [project, setProject] = useState("");
	const phone = useAppHost()?.kind === "phone";
	const [chosen, setChosen] = useState<string>();
	const view = chosen ?? (phone ? "list" : "graph");
	const query = useTopicMap(project);
	const map = query.data;
	if (!map)
		return query.error ? (
			<Banner kind="error" title="The map cannot be read">
				{errorText(query.error)}
			</Banner>
		) : (
			<Skeleton kind="rows" />
		);
	if (map.projects.length === 0)
		return (
			<Empty
				icon="network"
				title="Nothing to draw yet"
				text="Once neod has facts, their projects and topics are drawn here."
			/>
		);
	const opened = map.projects.find((p) => p.id === project);
	const shared = map.topics.filter((t) => t.projects.length > 1).length;
	// opening a project shows it alone, also from the list
	const open = (id: string) => {
		setProject(id);
		setChosen("graph");
	};
	return (
		<div className="tm">
			<div className="row g8 wrap-f tm-head">
				{project ? (
					<>
						<Button size="sm" onClick={() => setProject("")}>
							All projects
						</Button>
						<b>{visible(opened?.name ?? "")}</b>
						<span className="t12 dim">
							{factCount(opened?.facts ?? 0)},{" "}
							{plural(map.topics.length, "topic")}
						</span>
						<a
							className="btn btn-sm btn-ghost"
							href={`/memory/projects/${project}`}
						>
							Open project page
						</a>
					</>
				) : (
					<span className="t12 dim">
						{plural(map.projects.length, "project")}, {factCount(map.total)},{" "}
						{plural(shared, "shared topic")}
					</span>
				)}
				<span className="grow" />
				<Segmented
					label="How the map is shown"
					options={[
						{ value: "graph", label: "Graph" },
						{ value: "list", label: "List" },
					]}
					value={view}
					onValueChange={setChosen}
				/>
			</div>
			{view === "list" ? (
				<List map={map} onProject={open} />
			) : (
				<>
					<div className="card tm-card">
						<Graph map={map} project={project} onProject={open} />
					</div>
					<p className="t12 dim">
						A filled square is a topic of more than one project.
						{map.facts.length === 0 && !project
							? " Facts and topics of one project are folded into their project. Open a project to see them."
							: ""}
					</p>
				</>
			)}
		</div>
	);
}
