import type { ReactNode } from "react";
import { LiveAssistant } from "./LiveAssistant";
import { useAssistantNeeds } from "./queries";

/**
 * Feeds the Dock's badge of the Assistant: the number of chats that need the owner. The count is read (one shared watch) only
 * while the Assistant app is in this desktop, that is while its feature is on; otherwise the badge is 0 and nothing subscribes.
 */
export function AssistantNeeds({
	enabled,
	children,
}: {
	enabled: boolean;
	children: (needs: number) => ReactNode;
}) {
	if (!enabled) return <>{children(0)}</>;
	return (
		<LiveAssistant>
			<NeedsCount>{children}</NeedsCount>
		</LiveAssistant>
	);
}

function NeedsCount({ children }: { children: (needs: number) => ReactNode }) {
	return <>{children(useAssistantNeeds())}</>;
}
