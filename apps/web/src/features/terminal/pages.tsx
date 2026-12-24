import { lazyRouteComponent } from "@tanstack/react-router";
import { type AnyPageDef, definePage } from "@/page-def";
import { instanceOf, terminalHref } from "./href";
import { SessionsPage } from "./SessionsPage";
import { ServersPage } from "./servers/ServersPage";

/** xterm.js is big: the terminal loads only when opened, so it stays out of the main chunk. */
const TerminalPage = lazyRouteComponent(
	() => import("./TerminalPage"),
	"TerminalPage",
);

/** `?instance=` tells the Terminal windows of the desktop apart (`href.ts`); every Terminal page has it. */
const validateInstance = (search: Record<string, unknown>) => ({
	instance: instanceOf(search.instance),
});

/** `?mode=mirror` attaches read-only; `?takeover=true` takes the session at once; `?history=true` is read by the history viewer; `?view=chat` opens the chat view of a session that runs Claude Code. */
const validateTerminalSession = (search: Record<string, unknown>) => ({
	...validateInstance(search),
	mode: search.mode === "mirror" ? ("mirror" as const) : undefined,
	takeover: search.takeover === true ? (true as const) : undefined,
	history: search.history === true ? (true as const) : undefined,
	view: search.view === "chat" ? ("chat" as const) : undefined,
});

/** `?target=<name>` preselects a target; `cwd` and `command` are the start directory and command of "Open in Terminal" (Docker). */
const validateTerminalNew = (search: Record<string, unknown>) => ({
	...validateInstance(search),
	// a machine named like a number (`?target=2026`) arrives as one
	target:
		typeof search.target === "string" || typeof search.target === "number"
			? String(search.target)
			: undefined,
	cwd: typeof search.cwd === "string" ? search.cwd : undefined,
	command: typeof search.command === "string" ? search.command : undefined,
});

/** `?server=<id>` shows that saved server's details; `?add=true` opens Add a server. */
const validateServers = (search: Record<string, unknown>) => ({
	...validateInstance(search),
	server: typeof search.server === "string" ? search.server : undefined,
	add: search.add === true ? (true as const) : undefined,
});

/** One key per Terminal window, whatever it shows: the main window's address has no instance. */
const windowKey = (_params: unknown, search: { instance?: string }) =>
	search.instance ? `terminal:${search.instance}` : "terminal";

/** Up from a session or the new-session dialog: the sessions of the same window. */
const toSessions = (_params: unknown, search: { instance?: string }) =>
	terminalHref("/terminal/sessions", { instance: search.instance });

export const terminalPages: AnyPageDef[] = [
	definePage({
		path: "/terminal",
		app: "terminal",
		validateSearch: validateInstance,
		windowKey,
		title: () => "Terminal",
		render: () => <TerminalPage />,
	}),
	definePage({
		path: "/terminal/$id",
		app: "terminal",
		validateSearch: validateTerminalSession,
		windowKey,
		title: () => "Terminal",
		parent: toSessions,
		render: ({ params, search }) => (
			<TerminalPage
				sessionId={params.id}
				mode={search.mode}
				takeover={search.takeover}
				history={search.history}
				view={search.view}
			/>
		),
	}),
	/** The sessions manager; `/terminal/new` is the same page with the new-session dialog open. */
	definePage({
		path: "/terminal/sessions",
		app: "terminal",
		validateSearch: validateInstance,
		windowKey,
		title: () => "Terminal",
		render: () => <SessionsPage />,
	}),
	definePage({
		path: "/terminal/servers",
		app: "terminal",
		validateSearch: validateServers,
		windowKey,
		title: () => "Terminal",
		parent: toSessions,
		render: ({ search }) => (
			<ServersPage selected={search.server} add={search.add} />
		),
	}),
	definePage({
		path: "/terminal/new",
		app: "terminal",
		validateSearch: validateTerminalNew,
		windowKey,
		title: () => "Terminal",
		parent: toSessions,
		render: ({ search }) => (
			<SessionsPage
				newSession
				initialTarget={search.target}
				initialCwd={search.cwd}
				initialCommand={search.command}
			/>
		),
	}),
];
