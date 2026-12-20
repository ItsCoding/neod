import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";

export type CloseChoice = "kill" | "leave" | "cancel";

/**
 * Asked when a terminal window or tab is closed: end the tmux session with it, or leave it running in the background
 * (it stays in Sessions and can be opened again). The answer is never remembered; every close asks.
 *
 * `busy`: the kill is running (the dialog stays, nothing can be chosen). `error`: why it failed; the dialog stays so the
 * owner can retry, leave it running or cancel. `controlledBy`: another device controls the session, so this device
 * cannot kill it from here (Sessions can).
 */
export function CloseTerminalDialog({
	name,
	busy = false,
	error,
	controlledBy,
	onChoice,
}: {
	name: string;
	busy?: boolean;
	error?: string;
	controlledBy?: string;
	onChoice: (choice: CloseChoice) => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onChoice("cancel");
			}}
			title="Close terminal"
			subtitle={`“${name}”`}
			icon="terminal"
			size="md"
			footer={
				<>
					<Button
						variant="ghost"
						disabled={busy}
						onClick={() => onChoice("cancel")}
					>
						Cancel
					</Button>
					<Button disabled={busy} onClick={() => onChoice("leave")}>
						Leave running in the background
					</Button>
					{controlledBy === undefined ? (
						<Button
							variant="danger"
							solid
							loading={busy}
							disabled={busy}
							onClick={() => onChoice("kill")}
						>
							{busy ? "Killing…" : "Kill session and close"}
						</Button>
					) : null}
				</>
			}
		>
			{controlledBy === undefined ? (
				<p>
					Killing ends the tmux session and everything running in it; it cannot
					be undone.
				</p>
			) : (
				<p>
					{controlledBy} controls this session, so it cannot be killed from
					here. Kill it from Sessions after taking it over, or leave it running.
				</p>
			)}
			<p className="muted trm-close-more">
				Leaving it running keeps it in Sessions, where you can open it again.
			</p>
			{error ? (
				<p className="bad-t trm-close-more" role="alert">
					{error}
				</p>
			) : null}
		</Dialog>
	);
}
