import { lazyRouteComponent } from "@tanstack/react-router";
import { type AnyPageDef, definePage } from "@/page-def";
import { SessionsPage } from "./SessionsPage";

/** xterm.js is big: the terminal loads only when opened, so it stays out of the main chunk. */
const TerminalPage = lazyRouteComponent(
	() => import("./TerminalPage"),
	"TerminalPage",
);

/** `?mode=mirror` attaches read-only; `?takeover=true` takes the session at once; `?history=true` is read by the history viewer; `?view=chat` opens the chat view of a session that runs Claude Code. */
const validateTerminalSession = (search: Record<string, unknown>) => ({
	mode: search.mode === "mirror" ? ("mirror" as const) : undefined,
	takeover: search.takeover === true ? (true as const) : undefined,
	history: search.history === true ? (true as const) : undefined,
	view: search.view === "chat" ? ("chat" as const) : undefined,
});

/** `?target=<name>` preselects a target; `cwd` and `command` are the start directory and command of "Open in Terminal" (Docker). */
const validateTerminalNew = (search: Record<string, unknown>) => ({
	target: typeof search.target === "string" ? search.target : undefined,
	cwd: typeof search.cwd === "string" ? search.cwd : undefined,
	command: typeof search.command === "string" ? search.command : undefined,
});

export const terminalPages: AnyPageDef[] = [
	definePage({
		path: "/terminal",
		app: "terminal",
		windowKey: () => "terminal",
		title: () => "Terminal",
		render: () => <TerminalPage />,
	}),
	definePage({
		path: "/terminal/$id",
		app: "terminal",
		validateSearch: validateTerminalSession,
		windowKey: ({ id }) => `terminal:${id}`,
		title: () => "Terminal",
		parent: () => "/terminal/sessions",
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
		windowKey: () => "terminal",
		title: () => "Terminal",
		render: () => <SessionsPage />,
	}),
	definePage({
		path: "/terminal/new",
		app: "terminal",
		validateSearch: validateTerminalNew,
		windowKey: () => "terminal",
		title: () => "Terminal",
		parent: () => "/terminal/sessions",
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
