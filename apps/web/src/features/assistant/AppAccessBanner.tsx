import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { formatTime } from "@/lib/format";
import { useEndLeave, useLeaves } from "./app-access";

/** The leave that runs in this chat, with the way to end it. */
export function AppAccessBanner({ chatId }: { chatId: string | null }) {
	const leaves = useLeaves().data;
	const { end, busy, error } = useEndLeave();
	const running = leaves?.filter((l) => l.running && l.chatId === chatId) ?? [];
	return (
		<>
			{running.map((l) => (
				<div key={l.id} className="asst-bn is-warn" role="status">
					<Icon name="shield" />
					<div className="asst-bn-t">
						The Assistant may change things in {l.name} until{" "}
						{formatTime(l.expiresAt)}.
						{error ? <span role="alert"> {error}</span> : null}
					</div>
					<div className="asst-bn-a">
						<Button size="sm" disabled={busy} onClick={() => void end(l.id)}>
							End
						</Button>
					</div>
				</div>
			))}
		</>
	);
}
