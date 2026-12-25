import { AppAccessPane } from "../AppAccessPane";
import type { PaneSlotContext } from "../AssistantPage";
import { MemoryPane } from "./MemoryPane";
import { RulesPane } from "./RulesPane";
import { SettingsPane } from "./SettingsPane";
import "./panes.css";

/** The body of the memory, house rules and settings panes, as the page's pane slot draws them (the page draws the header). */
export function AssistantPanes({ ctx }: { ctx: PaneSlotContext }) {
	switch (ctx.name) {
		case "memory":
			return <MemoryPane openChat={ctx.openChat} />;
		case "rules":
			return <RulesPane />;
		case "settings":
			return <SettingsPane onAllChatsDeleted={ctx.newChat} />;
		case "apps":
			return <AppAccessPane />;
	}
}
