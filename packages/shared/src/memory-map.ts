// Memory's map: projects, pages, facts and conversations as dots, and where a new one goes. A dot keeps its place: only new
// ones are placed. Pure; shared by the server and the app.

import { z } from "zod";
import { MemoryId } from "./memory.js";
import { MemoryFactLevel } from "./memory-facts.js";

export const MapKind = z.enum([
	"project",
	"page",
	/** What facts are about, of one project or of several. */
	"topic",
	"fact",
	"conversation",
	/** A bubble that stands for many dots: a project's, or one month's of it. */
	"group",
]);
export type MapKind = z.infer<typeof MapKind>;

export const MapNode = z.strictObject({
	/** The id of the project, page, fact or conversation; of a bubble its own, `g_…` or `m_…`. */
	id: MemoryId,
	kind: MapKind,
	label: z.string(),
	project: MemoryId.nullable(),
	x: z.number(),
	y: z.number(),
	level: MemoryFactLevel.optional(),
	/** A decision or preference nothing has confirmed for a long time. */
	old: z.boolean().optional(),
	/** A fact that no longer holds: replaced, or marked wrong. */
	replaced: z.boolean().optional(),
	/** A fact that speaks against another. */
	doubt: z.boolean().optional(),
	/** How many dots a bubble stands for. */
	count: z.number().int().nonnegative().optional(),
	/** When it last happened or changed: what the list shows and sorts by. */
	date: z.number().int().nonnegative().optional(),
	/** Of a page: the note that holds it, which is what "open" goes to. */
	note: MemoryId.optional(),
	/** Of a fact that no longer holds: it was marked wrong, not replaced. */
	wrong: z.boolean().optional(),
});
export type MapNode = z.infer<typeof MapNode>;

export const MemoryMap = z.strictObject({
	nodes: z.array(MapNode),
	/** From, to, and how many lines it stands for. */
	lines: z.array(z.tuple([MemoryId, MemoryId, z.number().int().positive()])),
	grouped: z.boolean(),
	/** Every dot there is, whatever the filter shows. */
	total: z.number().int().nonnegative(),
});
export type MemoryMap = z.infer<typeof MemoryMap>;

export const MemoryMapFilter = z.strictObject({
	/** Projects are always shown. */
	kinds: z.array(MapKind),
	/** Projects and their topics alone, whatever the kinds; with `project` also the facts on its topics. */
	topics: z.boolean().optional(),
	project: MemoryId.optional(),
	since: z.number().int().nonnegative().optional(),
	/** Also facts that no longer hold. */
	old: z.boolean(),
	/** Bubbles that are open. */
	open: z.array(MemoryId).max(50).optional(),
});
export type MemoryMapFilter = z.infer<typeof MemoryMapFilter>;

export interface Point {
	x: number;
	y: number;
}
export type PlacedDot = Point & { project: string | null };
export interface NewDot {
	id: string;
	kind: MapKind;
	project: string | null;
	/** The dots it is linked to. */
	near: string[];
	/** For a project: how many dots it holds, where they are not all placed with it. */
	size?: number;
}

/** No two dots are closer. */
export const MAP_GAP = 24;
const STEP = 18;
const GOLDEN = 2.399963229728653;
/** The room a project of so many dots takes around its own. */
const room = (size: number) => 60 + STEP * Math.sqrt(size);

/** The places of the added dots; those placed before stay where they are. */
export function placeNew(
	placed: ReadonlyMap<string, PlacedDot>,
	added: readonly NewDot[],
): Map<string, Point> {
	const cells = new Map<string, Point[]>();
	const cell = (x: number, y: number) => `${x},${y}`;
	const take = (at: Point) => {
		const key = cell(Math.floor(at.x / MAP_GAP), Math.floor(at.y / MAP_GAP));
		const have = cells.get(key);
		if (have) have.push(at);
		else cells.set(key, [at]);
	};
	const free = (at: Point) => {
		const [cx, cy] = [Math.floor(at.x / MAP_GAP), Math.floor(at.y / MAP_GAP)];
		for (let x = cx - 1; x <= cx + 1; x++)
			for (let y = cy - 1; y <= cy + 1; y++)
				for (const other of cells.get(cell(x, y)) ?? [])
					if (Math.hypot(other.x - at.x, other.y - at.y) < MAP_GAP)
						return false;
		return true;
	};
	for (const place of placed.values()) take(place);

	const sizes = new Map<string, number>();
	for (const { project } of [...placed.values(), ...added])
		if (project) sizes.set(project, (sizes.get(project) ?? 0) + 1);
	const sizeOf = (project: string, given?: number) =>
		Math.max(given ?? 0, sizes.get(project) ?? 0);
	for (const dot of added)
		if (dot.kind === "project" && dot.size !== undefined)
			sizes.set(dot.id, sizeOf(dot.id, dot.size));

	const places = new Map<string, Point>();
	const at = (id: string) => places.get(id) ?? placed.get(id);
	/** The dots that are projects, with the room each takes. */
	const projects: { at: Point; room: number }[] = [];
	for (const [id, size] of sizes) {
		const have = placed.get(id);
		if (have) projects.push({ at: have, room: room(size) });
	}
	const set = (id: string, point: Point) => {
		places.set(id, point);
		take(point);
	};

	for (const dot of added) {
		if (dot.kind !== "project") continue;
		const own = room(sizeOf(dot.id));
		for (let i = 0; ; i++) {
			const far = Math.sqrt(i) * 60;
			const point = {
				x: Math.cos(i * GOLDEN) * far,
				y: Math.sin(i * GOLDEN) * far,
			};
			if (
				!free(point) ||
				projects.some(
					(other) =>
						Math.hypot(other.at.x - point.x, other.at.y - point.y) <
						other.room + own,
				)
			)
				continue;
			set(dot.id, point);
			projects.push({ at: point, room: own });
			break;
		}
	}

	/** Where the search around a spot got to: what was passed is taken. */
	const passed = new Map<string, number>();
	for (const dot of added) {
		if (dot.kind === "project") continue;
		const near = dot.near.flatMap((id) => at(id) ?? []);
		const home = near.length
			? {
					x: near.reduce((sum, p) => sum + p.x, 0) / near.length,
					y: near.reduce((sum, p) => sum + p.y, 0) / near.length,
				}
			: ((dot.project ? at(dot.project) : undefined) ?? { x: 0, y: 0 });
		// a month's bubble stands around the dots of its project, not among them: there its name can be read
		const inner =
			dot.kind === "group" && dot.project && !near.length
				? 40 + STEP * Math.sqrt(sizeOf(dot.project))
				: near.length
					? MAP_GAP
					: 40;
		const spot = `${Math.round(home.x)},${Math.round(home.y)},${inner}`;
		for (let i = passed.get(spot) ?? 0; ; i++) {
			const far = Math.sqrt(i + (inner / STEP) ** 2) * STEP;
			const point = {
				x: home.x + Math.cos(i * GOLDEN) * far,
				y: home.y + Math.sin(i * GOLDEN) * far,
			};
			if (!free(point)) continue;
			set(dot.id, point);
			passed.set(spot, i + 1);
			break;
		}
	}
	return places;
}
