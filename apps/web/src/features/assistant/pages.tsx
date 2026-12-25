import { type AnyPageDef, definePage } from "@/page-def";
import { AssistantRoute } from "./AssistantRoute";
import { validateChatSearch } from "./hrefs";

// Assistant: one window; a chat is the address (`/assistant/<chatId>`, a deep link opens it). On a wide frame the plain `/assistant`
// is a new chat; on a compact one (the phone) it is the chat list, `/assistant/new` is a new chat, and the console is the chat's
// second screen (`?pane=console`). Memory, House rules and Settings are screens of their own (`/assistant/memory|rules|settings`).
// The classic view is the same page (`mode: "page"`, decided by `AssistantRoute` from whether an app frame is around it).
// Every row shares one `mountKey`: moving between them (the first send of a new chat moves to its address) keeps the page, so the
// answer keeps streaming and the typed text and files stay.
const row = {
	app: "assistant",
	windowKey: () => "assistant",
	mountKey: "assistant",
	title: () => "Assistant",
} as const;

export const assistantPages: AnyPageDef[] = [
	definePage({
		...row,
		path: "/assistant",
		render: () => <AssistantRoute />,
	}),
	definePage({
		...row,
		path: "/assistant/new",
		parent: () => "/assistant",
		render: () => <AssistantRoute fresh />,
	}),
	definePage({
		...row,
		path: "/assistant/memory",
		parent: () => "/assistant",
		render: () => <AssistantRoute pane="memory" />,
	}),
	definePage({
		...row,
		path: "/assistant/rules",
		parent: () => "/assistant",
		render: () => <AssistantRoute pane="rules" />,
	}),
	definePage({
		...row,
		path: "/assistant/settings",
		parent: () => "/assistant",
		render: () => <AssistantRoute pane="settings" />,
	}),
	definePage({
		...row,
		path: "/assistant/apps",
		parent: () => "/assistant/settings",
		render: () => <AssistantRoute pane="apps" />,
	}),
	definePage({
		...row,
		path: "/assistant/$chatId",
		validateSearch: validateChatSearch,
		// the console screen goes up to its chat, a chat to the list
		parent: (params, search) =>
			search.pane === "console" ? `/assistant/${params.chatId}` : "/assistant",
		render: ({ params, search }) => (
			<AssistantRoute
				chatId={params.chatId}
				console={search.pane === "console"}
			/>
		),
	}),
];
