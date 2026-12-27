import type { TopicMapData } from "../topics-api";

// Where the points of the map of projects and topics go. No physics and no stored places: the same memory gives the same
// picture. A small memory is drawn whole; a large one as projects on two sides with the shared topics between them; one
// project alone with its topics round it.

export interface Dot {
	id: string;
	kind: "project" | "shared" | "own" | "fact";
	x: number;
	y: number;
	r: number;
	label?: string;
	/** A line under the label. */
	sub?: string;
	/** Which side of a two-sided map a project's name is on. */
	side?: "left" | "right";
}

export interface Layout {
	width: number;
	height: number;
	dots: Dot[];
	lines: [from: string, to: string][];
}

const WIDTH = 900;

const around = (
	at: { x: number; y: number },
	radius: number,
	i: number,
	of: number,
	start = -Math.PI / 2,
) => ({
	x: at.x + radius * Math.cos(start + (2 * Math.PI * i) / Math.max(1, of)),
	y: at.y + radius * Math.sin(start + (2 * Math.PI * i) / Math.max(1, of)),
});

const facts = (n: number) => `${n} ${n === 1 ? "fact" : "facts"}`;

const factDots = (
	map: TopicMapData,
	topic: string,
	at: { x: number; y: number },
): { dots: Dot[]; lines: Layout["lines"] } => {
	const own = map.facts.filter((f) => f.topic === topic);
	const dots = own.map(
		(fact, i): Dot => ({
			id: `${topic} ${fact.id}`,
			kind: "fact",
			...around(at, 30, i, own.length, -Math.PI / 3),
			r: 4,
			label: undefined,
		}),
	);
	return { dots, lines: dots.map((dot) => [topic, dot.id]) };
};

/** One project in the middle, its topics round it, the newest facts round each. */
function one(map: TopicMapData, project: string): Layout {
	const height = 500;
	const middle = { x: WIDTH / 2, y: height / 2 };
	const name = map.projects.find((p) => p.id === project)?.name ?? "";
	const dots: Dot[] = [
		{ id: project, kind: "project", ...middle, r: 13, label: name },
	];
	const lines: Layout["lines"] = [];
	map.topics.forEach((topic, i) => {
		const spread = around(middle, 1, i, map.topics.length);
		const at = {
			x: middle.x + (spread.x - middle.x) * 280,
			y: middle.y + (spread.y - middle.y) * 170,
		};
		const here = topic.projects.find((p) => p.project === project)?.facts ?? 0;
		const more = topic.projects.length - 1;
		dots.push({
			id: topic.id,
			kind: more > 0 ? "shared" : "own",
			...at,
			r: 9,
			label: topic.name,
			sub:
				more > 0
					? `${facts(here)} · ${more} more ${more === 1 ? "project" : "projects"}`
					: facts(here),
		});
		lines.push([project, topic.id]);
		const found = factDots(map, topic.id, at);
		dots.push(...found.dots);
		lines.push(...found.lines);
	});
	return { width: WIDTH, height, dots, lines };
}

/** Everything: projects on a ring, a shared topic among its projects, a topic of one project behind it. */
function small(map: TopicMapData): Layout {
	const height = 520;
	const middle = { x: WIDTH / 2, y: height / 2 };
	const places = new Map(
		map.projects.map((project, i) => {
			const spread = around(middle, 1, i, map.projects.length, Math.PI);
			return [
				project.id,
				map.projects.length === 1
					? middle
					: {
							x: middle.x + (spread.x - middle.x) * 260,
							y: middle.y + (spread.y - middle.y) * 165,
						},
			] as const;
		}),
	);
	const dots: Dot[] = map.projects.map((project) => ({
		id: project.id,
		kind: "project",
		...(places.get(project.id) as { x: number; y: number }),
		r: 11,
		label: project.name,
	}));
	const lines: Layout["lines"] = [];
	const shared = map.topics.filter((t) => t.projects.length > 1);
	const own = map.topics.filter((t) => t.projects.length === 1);
	const placed: { x: number; y: number }[] = [];
	const clear = (at: { x: number; y: number }) => {
		const free = { ...at };
		// pushed round in a spiral until it lies on nothing
		for (let step = 1; step < 60; step++) {
			if (
				!placed.some((p) => Math.hypot(p.x - free.x, (p.y - free.y) * 1.6) < 80)
			)
				break;
			free.x = at.x + 14 * step * Math.cos(step * 1.9) * 0.6;
			free.y = at.y + 14 * step * Math.sin(step * 1.9) * 0.4;
		}
		placed.push(free);
		return free;
	};
	const put = (topic: TopicMapData["topics"][number], at: Dot) => {
		dots.push(at);
		for (const p of topic.projects) lines.push([p.project, topic.id]);
		const found = factDots(map, topic.id, at);
		dots.push(...found.dots);
		lines.push(...found.lines);
	};
	for (const topic of shared) {
		const ends = topic.projects.flatMap((p) => places.get(p.project) ?? []);
		const at = clear({
			x: ends.reduce((sum, p) => sum + p.x, 0) / Math.max(1, ends.length),
			y: ends.reduce((sum, p) => sum + p.y, 0) / Math.max(1, ends.length),
		});
		put(topic, {
			id: topic.id,
			kind: "shared",
			...at,
			r: 8,
			label: topic.name,
		});
	}
	const seen = new Map<string, number>();
	for (const topic of own) {
		const project = topic.projects[0]?.project ?? "";
		const from = places.get(project);
		if (!from) continue;
		const i = seen.get(project) ?? 0;
		seen.set(project, i + 1);
		const out = Math.atan2(from.y - middle.y, from.x - middle.x);
		const turn = out + (i % 2 ? -1 : 1) * Math.ceil(i / 2) * 0.55;
		const at = clear({
			x: from.x + 110 * Math.cos(turn),
			y: from.y + 80 * Math.sin(turn),
		});
		put(topic, { id: topic.id, kind: "own", ...at, r: 6, label: topic.name });
	}
	return { width: WIDTH, height, dots, lines };
}

/** Projects on two sides, shared topics between them. Order follows how much is shared. */
function large(map: TopicMapData): Layout {
	const shared = map.topics.filter((t) => t.projects.length > 1);
	const links = new Map<string, number>();
	for (const topic of shared)
		for (const p of topic.projects)
			links.set(p.project, (links.get(p.project) ?? 0) + 1);
	const ordered = [...map.projects].sort(
		(a, b) =>
			(links.get(b.id) ?? 0) - (links.get(a.id) ?? 0) ||
			a.name.localeCompare(b.name),
	);
	const half = Math.ceil(ordered.length / 2);
	const columns = [190, 450, 710].slice(0, shared.length > 2 ? 3 : 1);
	const rows = Math.max(
		half,
		Math.ceil(shared.length / columns.length) * 2,
		10,
	);
	const height = rows * 24 + 30;
	const dots: Dot[] = ordered.map((project, i) => {
		const left = i % 2 === 0;
		const n = Math.floor(i / 2);
		return {
			id: project.id,
			kind: "project",
			x: left ? 150 : WIDTH - 150,
			y: 24 + (n * (height - 40)) / Math.max(1, half - 1 || 1),
			r: Math.min(11, 6 + (links.get(project.id) ?? 0)),
			label: project.name,
			side: left ? "left" : "right",
		};
	});
	const lines: Layout["lines"] = [];
	const perColumn = Math.ceil(shared.length / columns.length);
	shared.forEach((topic, i) => {
		const column = i % columns.length;
		const row = Math.floor(i / columns.length);
		const total = topic.projects.reduce((sum, p) => sum + p.facts, 0);
		dots.push({
			id: topic.id,
			kind: "shared",
			x: columns.length === 1 ? WIDTH / 2 : (columns[column] as number),
			y:
				30 +
				((row + (column === 1 ? 0.5 : 0)) * (height - 70)) /
					Math.max(1, perColumn - 0.5),
			r: Math.min(10, 4 + Math.sqrt(total)),
			label: `${topic.name} ${total}`,
		});
		for (const p of topic.projects) lines.push([p.project, topic.id]);
	});
	return { width: WIDTH, height, dots, lines };
}

export function layoutTopics(map: TopicMapData, project: string): Layout {
	if (project) return one(map, project);
	// the server sends the facts of a small memory only
	return map.facts.length > 0 || map.total === 0 ? small(map) : large(map);
}
