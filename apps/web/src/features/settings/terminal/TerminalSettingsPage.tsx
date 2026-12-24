import { ClaudePluginCard } from "../ClaudePluginCard";
import { SettingsHead } from "../SettingsHead";
import { VsCodeCard } from "../VsCodeCard";
import "../settings.css";
// The plugin card's list of commands takes its divider and chips from the chat view's sheet, loaded otherwise only with a chat.
import "@/features/claude-view/claude-view.css";

/** Settings > Terminal & Claude Code: neod's plugin for Claude Code, and the VS Code idle time. */
export function TerminalSettingsPage() {
	return (
		<div className="set">
			<SettingsHead current="terminal" />
			<div className="set-sections">
				<ClaudePluginCard />
				<VsCodeCard />
			</div>
		</div>
	);
}
