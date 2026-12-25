import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";

export type CloseChoice = "kill" | "leave" | "cancel" | "force";

/**
 * Asked when a terminal window or tab is closed: end the tmux session with it, or leave it running in the background
 * (it stays in Sessions and can be opened again). The answer is never remembered; every close asks.
 *
 * `busy`: the kill is running. Cancel and "Leave running" still work, so a computer that does not answer never holds the
 * page. `error`: why it failed; the dialog stays so the owner can retry, leave it running or cancel. `silent`: the
 * computer does not answer (known, or the kill did not reach it), so "Close anyway" is offered. `controlledBy`: another
 * device controls the session, so this device cannot kill it from here (Sessions can).
 */
export function CloseTerminalDialog({
	name,
	busy = false,
	error,
	controlledBy,
	kept = false,
	unsent = false,
	silent = false,
	onChoice,
}: {
	name: string;
	/** neod keeps the shell itself: there is no tmux session to speak of. */
	kept?: boolean | undefined;
	busy?: boolean;
	error?: string;
	silent?: boolean;
	controlledBy?: string;
	/** A message to Claude is typed or attached and not sent: it goes with a killed session. */
	unsent?: boolean;
	onChoice: (choice: CloseChoice) => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onChoice("cancel");
			}}
			title="Close terminal"
			subtitle={`“${name}”`}
			icon="terminal"
			size="md"
			footer={
				<>
					<Button variant="ghost" onClick={() => onChoice("cancel")}>
						Cancel
					</Button>
					<Button data-autofocus onClick={() => onChoice("leave")}>
						Leave running in the background
					</Button>
					{silent && controlledBy === undefined ? (
						<Button variant="danger" onClick={() => onChoice("force")}>
							Close anyway
						</Button>
					) : null}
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
					Killing ends the {kept ? "shell neod keeps" : "tmux session"} and
					everything running in it; it cannot be undone.
					{unsent
						? " What you typed or attached for Claude and did not send is lost if you kill it."
						: null}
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
			{silent && controlledBy === undefined ? (
				<p className="trm-close-more">
					“Close anyway” takes it off neod's list without waiting for the
					computer; it may still run there.
				</p>
			) : null}
			{error ? (
				<p className="bad-t trm-close-more" role="alert">
					{error}
				</p>
			) : null}
		</Dialog>
	);
}

/** A running session of the window that is to be closed. */
export type WindowSession = {
	id: string;
	name: string;
	/** Another device controls it: it is not killed from here. */
	controlledBy?: string;
	/** neod keeps its shell itself. */
	kept?: boolean | undefined;
	/** Its computer does not answer, or the kill did not reach it. */
	silent?: boolean;
};

export type WindowCloseChoice =
	| "cancel"
	| "close"
	/** "Kill all…": on to the second question, which names them. */
	| "ask-kill"
	| "back"
	| "kill"
	/** "Close anyway": those that do not answer are taken off neod's list. */
	| "force";

/**
 * Asked when a window with several running sessions is closed (spec 14, 3.4): one question for the window. Closing it
 * leaves them all running (the default); killing them takes a second confirmation that names them.
 */
export function CloseWindowDialog({
	sessions,
	step,
	busy = false,
	error,
	onChoice,
}: {
	sessions: readonly WindowSession[];
	step: "close" | "kill";
	busy?: boolean;
	error?: string;
	onChoice: (choice: WindowCloseChoice) => void;
}) {
	const killable = sessions.filter((s) => s.controlledBy === undefined);
	const count = (n: number) => `${n} session${n === 1 ? "" : "s"}`;
	const asking = step === "close";
	const silent = !asking && killable.some((s) => s.silent);
	return (
		<Dialog
			// The second question is a dialog of its own, so it starts with the focus on its safe button.
			key={step}
			open
			onOpenChange={(open) => {
				if (!open) onChoice("cancel");
			}}
			title={asking ? "Close this window?" : `Kill ${count(killable.length)}?`}
			subtitle={
				asking
					? `${count(sessions.length)} keep${sessions.length === 1 ? "s" : ""} running.`
					: undefined
			}
			icon="terminal"
			size="md"
			footer={
				asking ? (
					<>
						<Button variant="ghost" onClick={() => onChoice("cancel")}>
							Cancel
						</Button>
						{killable.length > 0 ? (
							<Button variant="danger" onClick={() => onChoice("ask-kill")}>
								Kill all…
							</Button>
						) : null}
						<Button
							data-autofocus
							variant="primary"
							onClick={() => onChoice("close")}
						>
							Close window
						</Button>
					</>
				) : (
					<>
						<Button
							variant="ghost"
							disabled={busy}
							onClick={() => onChoice("back")}
						>
							Back
						</Button>
						<Button variant="ghost" onClick={() => onChoice("cancel")}>
							Cancel
						</Button>
						{busy ? (
							<Button onClick={() => onChoice("close")}>
								Leave running in the background
							</Button>
						) : null}
						{silent ? (
							<Button variant="danger" onClick={() => onChoice("force")}>
								Close anyway
							</Button>
						) : null}
						<Button
							variant="danger"
							solid
							loading={busy}
							disabled={busy}
							onClick={() => onChoice("kill")}
						>
							{busy ? "Killing…" : "Kill all and close"}
						</Button>
					</>
				)
			}
		>
			{asking ? null : (
				<p>
					This ends these sessions and everything running in them; it cannot be
					undone.
				</p>
			)}
			<ul className="trm-close-list">
				{(asking ? sessions : killable).map((s) => (
					<li key={s.id}>
						{s.name}
						{asking && s.controlledBy !== undefined ? (
							<small> Controlled by {s.controlledBy}</small>
						) : null}
					</li>
				))}
			</ul>
			{asking
				? null
				: sessions
						.filter((s) => s.controlledBy !== undefined)
						.map((s) => (
							<p key={s.id} className="muted trm-close-more">
								“{s.name}” keeps running: {s.controlledBy} controls it.
							</p>
						))}
			{silent ? (
				<p className="trm-close-more">
					“Close anyway” takes those that do not answer off neod's list without
					waiting; they may still run there.
				</p>
			) : null}
			{error ? (
				<p className="bad-t trm-close-more" role="alert">
					{error}
				</p>
			) : null}
		</Dialog>
	);
}
