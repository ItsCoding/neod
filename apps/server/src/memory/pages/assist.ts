import { createHash, randomBytes } from "node:crypto";
import {
	fencedMemory,
	MEMORY_PAGE_TITLE_MAX,
	MEMORY_PARAGRAPH_ELEMENT,
	MEMORY_PARAGRAPH_MAX,
	MEMORY_PARAGRAPHS_PER_ANSWER,
	MEMORY_RULES_TITLE,
	MEMORY_UNTITLED_TOPIC,
	type MemoryFact,
	memoryTextHash,
	NeoError,
	paragraphLevel,
	shownChange,
} from "@neo/shared";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryProject } from "../../db/schema.js";
import type { NotesService } from "../../notes/events.js";
import { heldBack } from "../facts/permission.js";
import { type Facts, factDevice } from "../facts/store.js";
import { acceptWrite, type WriteSent } from "./accept.js";
import { readBlocks } from "./notes-doc.js";
import { outgoing } from "./prompt.js";
import type { Section } from "./section.js";
import type { PageChange, PageRow, Pages } from "./store.js";
import { ownerTook } from "./sync.js";

// What the owner's Assistant may do with Memory's pages, after the owner saw it on a card: write a new page, change neod's
// paragraphs, take a page away. The owner's own paragraphs and "Rules for writing" cannot be changed here. What is written
// goes through the same checks as the night's answer. What the card showed is what is done: it is worked out again at the
// click, and anything that moved in between is a refusal.

export interface PageWrite {
	/** An existing page; else `title` for a new topic page, or `project` for that project's own page. */
	page?: string;
	title?: string;
	project?: string;
	/** New paragraphs, and new wordings of neod's (`replaces`). Each rests on facts of one project. */
	paragraphs: {
		text: string;
		facts: string[];
		replaces?: string;
		/** Other Memory pages. */
		links?: string[];
	}[];
	/** neod's paragraphs to take off. */
	remove?: string[];
}

/** What the card shows. `base`: of what it was worked out from. */
export interface PagePlan {
	title: string;
	heading: string;
	lines: { label: string; text: string }[];
	change: string[];
	base: string;
}

export interface PageAssist {
	list(): string;
	read(page: string): string;
	planWrite(input: PageWrite): PagePlan;
	/** Refused unless it is still what `shown` showed. */
	write(
		input: PageWrite,
		shown: PagePlan,
	): {
		page: string;
		text: string;
		/** The page as the card compared it, for the view of the change. */
		compared: {
			title: string;
			before: string;
			after: string;
			facts: string[];
			projects: string[];
		};
	};
	planDelete(page: string): PagePlan;
	delete(page: string, shown: PagePlan): void;
}

export interface PageAssistDeps {
	db: Db;
	pages: Pages;
	section: Pick<Section, "apply" | "note" | "ids" | "match" | "told" | "shown">;
	facts: Pick<Facts, "get">;
	notes: Pick<NotesService, "store" | "events">;
	sync(page: string): void;
	/** `mayWrite`, and no deletion of the project noted. */
	allowed(project: string): boolean;
	/** `mayWriteFrom`. */
	allowedFrom(project: string, device: string): boolean;
}

const OWN_MARK = "   (your paragraph)";
const CHANGED =
	"The page changed since the card was shown. Nothing was done: call the tool again for a new card.";

const refuse = (message: string): never => {
	throw new NeoError("INVALID", message);
};
const noPage = () =>
	new NeoError("NOT_FOUND", "There is no Memory page with that id");
const same = (text: string) => memoryTextHash(text.toLowerCase());
const hashOf = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The words of one of the owner's blocks, a line for each block inside it (a list, a table). */
function linesOf(block: unknown): string[] {
	if (!isNode(block)) return [];
	const children = Array.isArray(block.children) ? block.children : [];
	const nested = children.some(
		(child) => isNode(child) && Array.isArray(child.children) && !child.url,
	);
	if (nested) return children.flatMap(linesOf);
	const text = children
		.map((child) =>
			isNode(child)
				? typeof child.text === "string"
					? child.text
					: linesOf(child).join("")
				: "",
		)
		.join("");
	const heading = /^h([1-6])$/.exec(String(block.type));
	if (text.trim() === "") return [];
	return [heading ? `${"#".repeat(Number(heading[1]))} ${text}` : text];
}

/** A line of a page as it reads now: neod's paragraph with what it links and rests on, or words of the owner's. */
interface Line {
	paragraph?: string;
	project?: string;
	text: string;
	/** Page ids and fact ids. */
	links?: string[];
	facts?: string[];
}

/** Of a fact, how much stands on a card. */
const CARD_FACT = 80;

export function createPageAssist(deps: PageAssistDeps): PageAssist {
	const { db, pages, section, facts, notes } = deps;
	const { store } = notes;

	const nameOf = (project: string) =>
		db
			.select({ name: memoryProject.name })
			.from(memoryProject)
			.where(eq(memoryProject.id, project))
			.get()?.name ?? "";

	/** A page that is there to be read and written: not in the trash, not gone. */
	function live(id: string): { row: PageRow; title: string } {
		const row = pages.page(id);
		const note = row && row.goneAt === null ? section.note(row.noteId) : null;
		if (!row || !note) throw noPage();
		return { row, title: note.title };
	}

	/** neod's paragraphs of a page that are still neod's: not taken over and not taken out. */
	function neods(page: string) {
		const took = new Set(ownerTook({ pages, store }, [page]));
		return pages.paragraphs({ page }).filter((p) => !took.has(p.id));
	}

	/** What the page reads, in the order of its note; paragraphs not placed yet at the end. */
	function reading(row: PageRow): Line[] {
		const mine = new Map(
			neods(row.id).map((p) => [
				p.id,
				{
					paragraph: p.id,
					project: p.project,
					text: p.text,
					links: p.links,
					facts: p.facts,
				},
			]),
		);
		const lines: Line[] = [];
		for (const block of readBlocks(store, row.noteId)) {
			if (isNode(block) && block.type === MEMORY_PARAGRAPH_ELEMENT) {
				const id = String(block.paragraph);
				const line = mine.get(id);
				if (line) {
					lines.push(line);
					mine.delete(id);
				}
			} else for (const text of linesOf(block)) lines.push({ text });
		}
		lines.push(...mine.values());
		return lines;
	}

	const titleOf = (page: string) => {
		const row = pages.page(page);
		return (row && section.note(row.noteId)?.title) ?? "a page that is gone";
	};
	const factText = (id: string) => {
		const text = outgoing(facts.get(id)?.fact.text ?? "");
		return [...text].length > CARD_FACT
			? `${[...text].slice(0, CARD_FACT).join("")}…`
			: text;
	};

	/** The lines a card compares: under each of neod's paragraphs what it links and what it rests on. */
	const shownLines = (lines: Line[]) =>
		lines
			.flatMap((line) => {
				if (line.paragraph === undefined) return [`${line.text}${OWN_MARK}`];
				return [
					line.text,
					...(line.links?.length
						? [`↳ links to: ${line.links.map(titleOf).join(", ")}`]
						: []),
					`↳ rests on: ${(line.facts ?? []).map(factText).join(" · ")}`,
				];
			})
			.join("\n");

	const baseOf = (row: PageRow, title: string) =>
		hashOf([row.id, row.version, title, readBlocks(store, row.noteId)]);

	/** Where the write goes; `row` null: a page still to be made. */
	function target(input: PageWrite): {
		row: PageRow | null;
		title: string;
		project: string | null;
		/** The title that was asked for, where the page it means has another one now. */
		asked?: string;
	} {
		if (input.page !== undefined) {
			const { row, title } = live(input.page);
			return { row, title, project: row.project };
		}
		if (input.title !== undefined) {
			const title = [...outgoing(input.title)]
				.slice(0, MEMORY_PAGE_TITLE_MAX)
				.join("")
				.trim();
			if (
				!title ||
				[MEMORY_RULES_TITLE, MEMORY_UNTITLED_TOPIC].some(
					(reserved) => same(reserved) === same(title),
				)
			)
				refuse("A page cannot be called that");
			const taken = pages.rows().find((row) => {
				const note = section.note(row.noteId);
				return note && same(note.title) === same(title);
			});
			if (taken)
				refuse(`A page with that name is there: pass its id (${taken?.id})`);
			// the same matching the write uses: a page the owner renamed is still the one meant
			const renamed = section.match(title);
			return renamed
				? {
						row: renamed.row,
						title: renamed.title,
						project: null,
						asked: title,
					}
				: { row: null, title, project: null };
		}
		if (input.project !== undefined) {
			const own = pages.own(input.project);
			if (own) {
				const { row, title } = live(own.id);
				return { row, title, project: input.project };
			}
			const name = nameOf(input.project);
			if (!name) refuse("There is no such project");
			return { row: null, title: name, project: input.project };
		}
		return refuse("Name the page, a title for a new one, or a project");
	}

	/** A fact a paragraph may rest on, as the night's run would be given it. */
	function cited(id: string): MemoryFact & { project: string } {
		const fact = facts.get(id)?.fact ?? refuse(`There is no such fact: ${id}`);
		if (fact.state !== "current") refuse(`This fact is not current: ${id}`);
		if (heldBack(fact)) refuse(`This fact cannot be cited: ${id}`);
		const project =
			fact.project ??
			refuse(`A page is a project's: this fact is of no project: ${id}`);
		const device = factDevice(fact);
		if (
			!deps.allowed(project) ||
			(device !== undefined && !deps.allowedFrom(project, device))
		)
			refuse("Memory's pages are not written for that project now");
		return { ...fact, project };
	}

	function compose(input: PageWrite) {
		const to = target(input);
		const remove = input.remove ?? [];
		if (input.paragraphs.length === 0 && remove.length === 0)
			refuse("Nothing to change");
		if (input.paragraphs.length > MEMORY_PARAGRAPHS_PER_ANSWER)
			refuse(`At most ${MEMORY_PARAGRAPHS_PER_ANSWER} paragraphs at once`);
		const written = to.row ? neods(to.row.id) : [];
		const byId = new Map(written.map((p) => [p.id, p]));
		const touched = [
			...input.paragraphs.flatMap((p) => p.replaces ?? []),
			...remove,
		];
		if (
			new Set(touched).size !== touched.length ||
			touched.some((id) => !byId.has(id))
		)
			refuse(
				"That is not a paragraph neod wrote on this page, or it is named twice. The owner's own paragraphs are not changed.",
			);
		// what the owner took out or made theirs is not written again
		const taken = to.row
			? pages
					.takenOff({ page: to.row.id })
					.map((paragraph) => outgoing(paragraph.text))
			: [];

		const paragraphs = input.paragraphs.map((p) => {
			const text = outgoing(p.text).trim();
			if (!text) refuse("A paragraph has no text");
			if ([...text].length > MEMORY_PARAGRAPH_MAX)
				refuse(
					`A paragraph is too long: ${MEMORY_PARAGRAPH_MAX} characters at most`,
				);
			if (taken.some((t) => same(t) === same(text)))
				refuse("The owner took that sentence off this page");
			if (p.facts.length === 0) refuse("Every paragraph needs a fact");
			const sources = [...new Set(p.facts)].map(cited);
			const project = sources[0]?.project as string;
			if (sources.some((f) => f.project !== project))
				refuse("A paragraph rests on facts of one project");
			const old = p.replaces ? byId.get(p.replaces) : undefined;
			const page = to.row?.id;
			if (
				page &&
				sources.some(
					(f) => !old?.facts.includes(f.id) && pages.blocked(page, f.id),
				)
			)
				refuse(
					"The owner took that off this page: it is not written there again while the fact says the same",
				);
			if (old && old.project !== project)
				refuse("A paragraph rests on facts of one project: its own");
			if (to.project !== null && to.project !== project)
				refuse("This page is another project's: its facts go on it");
			const links = (p.links ?? []).map((id) => {
				const { row, title } = live(id);
				return { id: row.id, title };
			});
			return { text, sources, project, replaces: p.replaces, links };
		});

		const changes: PageChange[] = [];
		const projects = [
			...new Set([
				...paragraphs.map((p) => p.project),
				...remove.map((id) => byId.get(id)?.project as string),
			]),
		];
		for (const project of projects) {
			const its = paragraphs.filter((p) => p.project === project);
			const sources = [
				...new Map(
					its.flatMap((p) => p.sources.map((f) => [f.id, f])),
				).values(),
			];
			const factAt = new Map(sources.map((f, i) => [f.id, i + 1]));
			const own = pages.own(project);
			// 0 is the project's own page, 1 the one written on, then those linked to
			const listed: WriteSent["pages"] = [
				{ n: 0, id: own?.id ?? null, title: null, renamable: false },
				...(to.row
					? [{ n: 1, id: to.row.id, title: to.title, renamable: false }]
					: []),
				...[
					...new Map(
						its.flatMap((p) => p.links.map((l) => [l.id, l])),
					).values(),
				].map((link, i) => ({
					n: i + 2,
					id: link.id,
					title: link.title,
					renamable: false,
				})),
			];
			const numbered = written
				.filter((p) => p.project === project)
				.map((p, i) => ({ n: i + 1, id: p.id, page: 1, version: p.version }));
			const at = (id: string) => numbered.find((p) => p.id === id)?.n;
			const newTopic = !to.row && to.project === null;
			const accepted = acceptWrite(
				{
					facts: sources.map((f, i) => ({
						n: i + 1,
						id: f.id,
						// "You said" only for what the owner confirmed (the store reads it so too)
						level: paragraphLevel(f.level),
						state: f.state,
					})),
					paragraphs: numbered,
					removed: [],
					pages: listed,
					forget: [],
					again: [],
				},
				{
					paragraphs: its.map((p) => ({
						page: to.row ? 1 : newTopic ? null : 0,
						newPage: newTopic ? to.title : null,
						replaces: p.replaces ? at(p.replaces) : null,
						text: p.text,
						sources: p.sources.map((f) => factAt.get(f.id)),
						links: p.links.map(
							(link) => listed.find((page) => page.id === link.id)?.n,
						),
					})),
					drop: remove.flatMap((id) => at(id) ?? []),
					titles: [],
				},
				project,
			);
			if (
				accepted.length !==
				its.length + remove.filter((id) => at(id) !== undefined).length
			)
				refuse("These paragraphs cannot be written as given");
			changes.push(...accepted);
		}

		const before = to.row ? reading(to.row) : [];
		const after: Line[] = before.flatMap((line) => {
			if (line.paragraph === undefined) return [line];
			const change = changes.find(
				(c) =>
					(c.type === "rewrite" || c.type === "drop") &&
					c.paragraph === line.paragraph,
			);
			if (change?.type === "drop") return [];
			if (change?.type !== "rewrite") return [line];
			const { text, links, facts } = change;
			return [{ ...line, text, links, facts }];
		});
		// where the note will have it: after the last paragraph of its project, else at the end
		for (const change of changes) {
			if (change.type !== "add") continue;
			const { project, text, links, facts } = change;
			const last = after.findLastIndex(
				(line) => line.paragraph !== undefined && line.project === project,
			);
			after.splice(last < 0 ? after.length : last + 1, 0, {
				paragraph: "new",
				project,
				text,
				links,
				facts,
			});
		}
		const diff = shownChange(shownLines(before), shownLines(after));
		if (diff.added + diff.removed === 0 && to.row) refuse("Nothing to change");

		const levels = changes.flatMap((c) =>
			c.type === "add" || c.type === "rewrite" ? [c.level] : [],
		);
		const how = (
			[
				["You said", ["owner"]],
				["Seen in a conversation", ["seen", "said"]],
				["Guess", ["guess"]],
			] as const
		).flatMap(([label, of]) => {
			const n = levels.filter((level) =>
				(of as readonly string[]).includes(level),
			).length;
			return n > 0 ? [`${n} ${label}`] : [];
		});
		const names = db
			.select({ name: memoryProject.name })
			.from(memoryProject)
			.where(inArray(memoryProject.id, projects))
			.all()
			.map((p) => p.name);
		const plan: PagePlan = {
			title: to.row ? "Change a page in Memory" : "New page in Memory",
			heading: to.row ? "The change" : "The new page",
			lines: [
				{
					label: "Page",
					text:
						to.asked !== undefined && to.asked !== to.title
							? `on your page “${to.title}”`
							: to.title,
				},
				{ label: "Project", text: names.join(", ") },
				{
					label: "Lines",
					text: `${diff.added} added, ${diff.removed} removed`,
				},
				...(how.length > 0
					? [{ label: "Shown as", text: how.join(", ") }]
					: []),
			],
			change: diff.lines,
			base: to.row ? baseOf(to.row, to.title) : hashOf([to.project, to.title]),
		};
		const both = [...before, ...after];
		const compared = {
			title: to.title,
			before: shownLines(before),
			after: shownLines(after),
			// whose facts and projects these texts are: what a chat keeps of them goes with a deletion of either
			facts: [...new Set(both.flatMap((line) => line.facts ?? []))],
			projects: [...new Set(both.flatMap((line) => line.project ?? []))],
		};
		return { plan, changes, to, compared };
	}

	const unchanged = (now: PagePlan, shown: PagePlan) =>
		now.base === shown.base &&
		JSON.stringify([now.lines, now.change]) ===
			JSON.stringify([shown.lines, shown.change]);

	function deletion(id: string): { row: PageRow; plan: PagePlan } {
		// a page holds no other notes, so nothing of the owner's goes beside what is on it
		const { row, title } = live(id);
		const linked = [
			...new Set(
				section
					.shown()
					.filter((p) => p.page !== id && p.links.includes(id))
					.map((p) => p.page),
			),
		].flatMap((from) => {
			const other = pages.page(from);
			const note = other && section.note(other.noteId);
			return note ? [note.title] : [];
		});
		const diff = shownChange(shownLines(reading(row)), "");
		return {
			row,
			plan: {
				title: "Delete a page in Memory",
				heading: "What goes",
				lines: [
					{ label: "Page", text: title },
					{ label: "Linked from", text: linked.join(", ") || "no page" },
					{ label: "Lines", text: `${diff.removed} removed` },
					{
						label: "After this",
						text: "The page is in the trash of Notes, and neod does not write on it.",
					},
				],
				change: diff.lines,
				base: baseOf(row, title),
			},
		};
	}

	return {
		list() {
			const lines = pages.rows().flatMap((row) => {
				const note = section.note(row.noteId);
				return note
					? [
							`- "${note.title}" (page ${row.id}), ${row.kind}, ${pages.paragraphs({ page: row.id }).length} paragraphs of neod's`,
						]
					: [];
			});
			const projects = [...new Set(pages.paragraphs({}).map((p) => p.project))];
			return fencedMemory(randomBytes(6).toString("hex"), projects, [
				"Memory pages:",
				...(lines.length > 0 ? lines : ["none yet"]),
			]);
		},

		read(id) {
			const { row, title } = live(id);
			const paragraphs = new Map(neods(row.id).map((p) => [p.id, p]));
			const lines = reading(row).map((line) => {
				const paragraph = line.paragraph && paragraphs.get(line.paragraph);
				return paragraph
					? `[neod's paragraph ${paragraph.id}, facts ${paragraph.facts.join(" ")}] ${paragraph.text}`
					: `[the owner's] ${outgoing(line.text)}`;
			});
			const projects = [
				...new Set([
					...(row.project ? [row.project] : []),
					...[...paragraphs.values()].map((p) => p.project),
				]),
			];
			return fencedMemory(randomBytes(6).toString("hex"), projects, [
				`Page "${title}" (page ${id}):`,
				...lines,
			]);
		},

		planWrite: (input) => compose(input).plan,

		write(input, shown) {
			const { plan, changes, to, compared } = compose(input);
			if (!unchanged(plan, shown)) throw new NeoError("CONFLICT", CHANGED);
			const touched = db.transaction(() =>
				section.apply(changes, "assistant", "assistant"),
			);
			section.told();
			const page = to.row?.id ?? touched[0];
			if (touched.length === 0 || !page)
				throw new NeoError("CONFLICT", CHANGED);
			for (const changed of touched) deps.sync(changed);
			// what the page rests on now; the projects of what was taken off are in `compared`
			const projects = [
				...new Set(pages.paragraphs({ page }).map((p) => p.project)),
			];
			return {
				page,
				compared,
				text: fencedMemory(randomBytes(6).toString("hex"), projects, [
					`Written on page ${page}.`,
				]),
			};
		},

		planDelete: (page) => deletion(page).plan,

		delete(page, shown) {
			const { row, plan } = deletion(page);
			if (!unchanged(plan, shown)) throw new NeoError("CONFLICT", CHANGED);
			const ids = store.trash(row.noteId);
			notes.events.emit({ kind: "trashed", ids });
		},
	};
}
