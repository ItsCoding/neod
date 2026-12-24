import { type GoState, useGo } from "@/components/shell/nav";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { AssistantPage } from "./AssistantPage";
import type { PaneName } from "./ChatRail";
import { chatHref, consoleHref, paneHref } from "./hrefs";
import { LiveAssistant } from "./LiveAssistant";
import { AssistantPanes } from "./panes/AssistantPanes";

/**
 * The page-table entry of the Assistant (`/assistant`, `/assistant/<chatId>`, `/assistant/new`, `/assistant/memory|rules|settings`).
 * One component serves an app frame (a Desktop window, the phone's app screen) and the classic page: inside a frame `mode` is
 * "window", in the classic view "page". The address holds the open chat, the open pane and, on a compact frame, the console
 * screen, so a deep link opens that screen and moving to another moves the same window (or the classic page) to its address.
 */
export function AssistantRoute({
	chatId,
	fresh = false,
	pane,
	console: consoleScreen = false,
}: {
	chatId?: string;
	/** `/assistant/new`: a new chat (on a compact frame the plain address is the chat list). */
	fresh?: boolean;
	pane?: PaneName;
	/** `?pane=console`: the console screen of the chat. */
	console?: boolean;
}) {
	const host = useAppHost();
	const wide = useWideLayout();
	const go = useGo();
	const compact = host !== null && !wide;
	// Outside an app frame (the classic layout) the plain address is a new chat, whatever the viewport: there is no chat list screen.
	const plain = wide || host === null;
	return (
		<LiveAssistant>
			<AssistantPage
				mode={host ? "window" : "page"}
				// a pane's address names no chat: the chat that was open stays under it
				chatId={pane ? undefined : (chatId ?? null)}
				onChatChange={(id: string | null, state?: GoState) =>
					state ? go(chatHref(id, plain), state) : go(chatHref(id, plain))
				}
				pane={pane ?? null}
				onPaneChange={(name, open) =>
					go(name ? paneHref(name) : chatHref(open, plain))
				}
				list={compact && !chatId && !fresh && !pane}
				consoleOpen={compact ? consoleScreen : undefined}
				onConsoleChange={(open, id) =>
					go(open ? consoleHref(id) : chatHref(id, plain))
				}
				renderPane={(ctx) => <AssistantPanes ctx={ctx} />}
			/>
		</LiveAssistant>
	);
}
