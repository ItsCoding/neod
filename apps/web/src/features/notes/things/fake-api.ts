// An in-memory stand-in for `notes.things.*`, for tests.
import type {
	NotesThing,
	NotesThingRef,
	NotesThingsSearchInput,
	ThingKind,
} from "@neo/shared";
import type { NotesThingsApi } from "./api";

export class FakeThingsApi implements NotesThingsApi {
	things: NotesThing[] = [];
	hidden: ThingKind[] = [];
	calls: { name: "search" | "status"; input: unknown }[] = [];

	/** A thing that is there, running unless said otherwise. */
	add(kind: ThingKind, id: string, more: Partial<NotesThing> = {}): NotesThing {
		const thing: NotesThing = {
			kind,
			id,
			name: id,
			state: "running",
			word: "Running",
			href: `/${kind}/${id}`,
			...more,
		};
		this.things.push(thing);
		return thing;
	}

	async search(input: NotesThingsSearchInput) {
		this.calls.push({ name: "search", input });
		const needle = input.query.trim().toLowerCase();
		return {
			things: this.things.filter(
				(t) =>
					(!input.kinds?.length || input.kinds.includes(t.kind)) &&
					!this.hidden.includes(t.kind) &&
					(t.name ?? "").toLowerCase().includes(needle),
			),
			hidden: this.hidden,
			unavailable: [],
		};
	}

	async status(input: { refs: NotesThingRef[] }) {
		this.calls.push({ name: "status", input });
		return {
			things: input.refs.map(
				(ref): NotesThing =>
					this.things.find((t) => t.kind === ref.kind && t.id === ref.id) ?? {
						...ref,
						name: null,
						state: this.hidden.includes(ref.kind) ? "hidden" : "gone",
						word: this.hidden.includes(ref.kind)
							? "Not visible from here"
							: "No longer there",
						href: null,
					},
			),
		};
	}
}
