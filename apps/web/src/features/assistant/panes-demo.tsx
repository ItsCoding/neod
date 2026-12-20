import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { installRandomUUID } from "@/lib/uuid-polyfill";
import "@/styles/index.css";
import { AssistantApiContext } from "./api";
import { FakeAssistantServer } from "./fake-api";
import { AssistantPanes } from "./panes/AssistantPanes";

// A layout harness for the three panes against the fake assistant server (the memory and key routers have no server here, so
// their lists answer empty). Open `/assistant-panes-demo.html?pane=memory|rules|settings&theme=light` from
// `pnpm --filter @neo/web dev`. Not part of the app build.

installRandomUUID();
const query = new URLSearchParams(location.search);
document.documentElement.dataset.theme =
	query.get("theme") === "light" ? "light" : "dark";

const name =
	query.get("pane") === "rules" || query.get("pane") === "settings"
		? query.get("pane")
		: "memory";
const server = new FakeAssistantServer({ beat: 0 });
const client = new QueryClient();

createRoot(document.getElementById("root") as HTMLElement).render(
	<QueryClientProvider client={client}>
		<ConfirmProvider>
			<AssistantApiContext.Provider value={server}>
				<div style={{ height: "100vh", width: "100%", position: "relative" }}>
					<AssistantPanes
						ctx={{
							name: name as "memory" | "rules" | "settings",
							close: () => undefined,
							openChat: () => undefined,
							newChat: () => undefined,
						}}
					/>
				</div>
			</AssistantApiContext.Provider>
		</ConfirmProvider>
	</QueryClientProvider>,
);
