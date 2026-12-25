import type { MemoryFact } from "@neo/shared";
import { memoryParagraph, memoryProject } from "../../db/schema.js";
import { createFacts, type FactInput } from "../facts/store.js";
import { createFactKeys, createPageKeys } from "../keys.js";
import { makeStorage } from "../test-support.js";
import { createPages } from "./store.js";

// A database with the facts and the pages on it, for tests. Made-up projects and sentences only.

export async function makePages() {
	const h = await makeStorage();
	const logged: unknown[] = [];
	const facts = createFacts({
		db: h.db,
		keys: createFactKeys(h.secrets),
		clock: h.clock,
	});
	const keys = createPageKeys(h.secrets);
	const pages = createPages({
		db: h.db,
		keys,
		facts,
		clock: h.clock,
		log: (message, detail) => void logged.push({ message, detail }),
	});

	return {
		...h,
		facts,
		pages,
		pageKeys: keys,
		logged,
		project(id: string, name = "garden-planner") {
			h.db.insert(memoryProject).values({ id, name, createdAt: 1 }).run();
			return id;
		},
		/** A fact of `project`, a moment after the one before it. The owner's, unless said otherwise. */
		fact(
			project: string,
			text: string,
			over: Partial<FactInput> = {},
		): MemoryFact {
			h.now.value += 1;
			const { outcome, fact } = facts.add({
				project,
				kind: "decision",
				text,
				level: "owner",
				origin: "app",
				source: { type: "none" },
				happenedAt: h.now.value,
				...over,
			});
			if (!fact) throw new Error(`the fact was not taken: ${outcome}`);
			return fact;
		},
		/** The page of a project, with the note id it would have. */
		own(project: string) {
			return pages.add({
				noteId: `note-${project}`,
				kind: "project",
				project,
				madeBy: null,
			});
		},
		/** A topic page as the run of `project` made it. */
		topic(id: string, title: string, project: string) {
			h.now.value += 1;
			return pages.add({
				noteId: `note-${id}`,
				kind: "topic",
				project: null,
				madeBy: project,
				title,
			});
		},
		/** A paragraph on a page, resting on these facts; returns its id. */
		paragraph(
			page: string,
			project: string,
			text: string,
			cited: MemoryFact[],
			links: string[] = [],
		): string {
			h.now.value += 1;
			const rows = () =>
				h.db
					.select()
					.from(memoryParagraph)
					.all()
					.map((p) => p.id);
			const before = new Set(rows());
			pages.apply(
				[
					{
						type: "add",
						page,
						project,
						text,
						links,
						facts: cited.map((f) => f.id),
						level: "owner",
					},
				],
				"run1",
			);
			const added = rows().find((id) => !before.has(id));
			if (!added) throw new Error("the paragraph was not taken");
			return added;
		},
	};
}
export type PagesHarness = Awaited<ReturnType<typeof makePages>>;
