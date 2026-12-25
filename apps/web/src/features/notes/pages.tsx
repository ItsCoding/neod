import { lazyRouteComponent } from "@tanstack/react-router";
import { type AnyPageDef, definePage } from "@/page-def";

/** The Notes app (with Plate and Yjs behind it) loads only when a Notes window opens. */
const NotesPage = lazyRouteComponent(() => import("./NotesPage"), "NotesPage");

/** `/notes/<id>` opens that page; anything that is not a note id is the plain `/notes`. */
const noteIdOf = (id: string | undefined) =>
	id !== undefined && /^[a-z0-9]{12}$/.test(id) ? id : undefined;

/** `?entry=<id>` on a database's address: that entry opens in the panel (a reminder's message, the Today tile). */
const entryOf = (search: Record<string, unknown>) => ({
	entry: typeof search.entry === "string" ? noteIdOf(search.entry) : undefined,
});

// Notes: one window; a page inside it is `/notes/<id>` (a deep link opens it, opening another page moves the same window).
export const notesPages: AnyPageDef[] = [
	definePage({
		path: "/notes",
		app: "notes",
		windowKey: () => "notes",
		title: () => "Notes",
		render: () => <NotesPage />,
	}),
	definePage({
		path: "/notes/$id",
		app: "notes",
		windowKey: () => "notes",
		title: () => "Notes",
		parent: () => "/notes",
		validateSearch: entryOf,
		render: ({ params, search }) => (
			<NotesPage entry={search.entry} id={noteIdOf(params.id)} />
		),
	}),
];
