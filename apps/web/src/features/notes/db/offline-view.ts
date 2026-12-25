// Another view, filter, order or search while neod cannot be reached: answered from what was read before. Either that very
// question was answered already, or all entries are here and the answer is worked out, by the server's own functions.
import {
	type DbEntry,
	type DbFilter,
	type DbSchema,
	type DbSort,
	type NotesDbPage,
	queryEntries,
} from "@neo/shared";

export type DbQuestion = {
	viewId: string | null;
	filter?: DbFilter;
	sorts?: DbSort[];
	search: string;
	extra?: DbFilter;
	/** The days of a calendar: another month is another question. */
	when?: string;
};

export type DbAnswer = {
	list: DbEntry[];
	page: Omit<NotesDbPage, "entries" | "rev">;
	/** What the sums of the page were worked out as. */
	sumsFor: Record<string, string>;
	/** The list is every entry of the database, each once. Said with the answer: its length does not tell. */
	all?: boolean;
};

export const questionKey = (q: DbQuestion): string =>
	JSON.stringify([
		q.viewId,
		q.filter,
		q.sorts,
		q.search.trim(),
		q.extra,
		q.when,
	]);

/** Every letter of a search is a question of its own: only the last answers are kept. */
const ANSWERS = 20;

export class ReadAnswers {
	private answers = new Map<string, DbAnswer>();
	private whole: DbEntry[] | null = null;
	/** All of it is of this revision of the database. */
	private rev = -1;

	/** Takes an answer of neod. */
	remember(question: DbQuestion, rev: number, answer: DbAnswer) {
		if (rev !== this.rev) {
			this.answers.clear();
			this.whole = null;
			this.rev = rev;
		}
		const key = questionKey(question);
		this.answers.delete(key);
		this.answers.set(key, answer);
		for (const old of this.answers.keys()) {
			if (this.answers.size <= ANSWERS) break;
			this.answers.delete(old);
		}
		if (answer.all) this.whole = answer.list;
	}

	/** The answer to another question, or null when it cannot be given without neod. */
	answer(
		question: DbQuestion,
		rev: number,
		schema: DbSchema,
		options: { timeZone: string; now: number },
	): DbAnswer | null {
		if (rev !== this.rev) return null;
		const read = this.answers.get(questionKey(question));
		if (read) return read;
		if (!this.whole) return null;
		const view = schema.views.find((v) => v.id === question.viewId);
		const sorts = question.sorts ?? view?.sorts;
		const search = question.search.trim();
		// Only neod has the titles of referenced pages, and the order within groups.
		const titles = schema.columns.filter((c) => c.type === "page");
		if (
			view?.groupBy ||
			(search && titles.length) ||
			sorts?.some((s) => titles.some((c) => c.id === s.column))
		)
			return null;
		const list = queryEntries(
			schema,
			this.whole,
			{
				filter: question.filter ?? view?.filter,
				sorts,
				extra: question.extra,
				search: search || undefined,
			},
			options,
		);
		return {
			list,
			page: { total: list.length, next: null, sums: {} },
			sumsFor: {},
		};
	}
}
