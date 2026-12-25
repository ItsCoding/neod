import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";

export type CloseChoice = "kill" | "leave" | "cancel" | "force";

/**
 * The close question about a computer that does not answer: nothing can be killed there, so the session is closed here,
 * which takes it off neod's list (`force`). `where`: the computers that do not answer.
 */
function SilentCloseDialog({
	title,
	subtitle,
	where,
	count,
	unsent = false,
	error,
	list,
	onCancel,
	onLeave,
	onCloseSessions,
}: {
	title: string;
	subtitle?: string;
	where: readonly string[];
	count: number;
	unsent?: boolean;
	error?: string | undefined;
	list?: React.ReactNode;
	onCancel: () => void;
	onLeave: () => void;
	onCloseSessions: () => void;
}) {
	const one = count === 1;
	return (
		<Dialog
			// a dialog of its own, so it starts with the focus on its safe button
			key="silent"
			open
			onOpenChange={(open) => {
				if (!open) onCancel();
			}}
			title={title}
			subtitle={subtitle}
			icon="terminal"
			size="md"
			footer={
				<>
					<Button variant="ghost" onClick={onCancel}>
						Cancel
					</Button>
					<Button data-autofocus onClick={onLeave}>
						Leave running in the background
					</Button>
					<Button variant="danger" solid onClick={onCloseSessions}>
						{one ? "Close session" : "Close sessions"}
					</Button>
				</>
			}
		>
			{error ? (
				<p className="bad-t" role="alert">
					{error}
				</p>
			) : null}
			<p className={error ? "trm-close-more" : undefined}>
				{new Intl.ListFormat("en").format(where)}{" "}
				{where.length === 1 ? "does" : "do"} not answer. Closing takes the{" "}
				{one ? "session" : "sessions"} off neod's list; {one ? "it" : "they"}{" "}
				may still run there.
				{unsent
					? " What you typed or attached for Claude and did not send is lost."
					: null}
			</p>
			{list}
			<p className="muted trm-close-more">
				{one
					? "Leaving it running keeps it in Sessions, where you can open it again."
					: "Leaving them running keeps them in Sessions, where you can open them again."}
			</p>
		</Dialog>
	);
}

/**
 * Asked when a terminal window or tab is closed: end the tmux session with it, or leave it running in the background
 * (it stays in Sessions and can be opened again). The answer is never remembered; every close asks.
 *
 * `busy`: the kill is running. Cancel and "Leave running" still work, so a computer that does not answer never holds the
 * page. `error`: why it failed; the dialog stays so the owner can retry, leave it running or cancel. `silent`: the
 * computer (`where`) does not answer, as neod knows or as the kill found: "Close session" then stands where the kill
 * stood. `controlledBy`: another device controls the session, so this device cannot kill it from here (Sessions can).
 *
 * `question` makes it the question of "Kill session…" in the sidebar and the sessions list: these words, and no "Leave
 * running" beside Cancel, as nothing is being closed.
 */
export function CloseTerminalDialog({
	name,
	where = "",
	busy = false,
	error,
	controlledBy,
	kept = false,
	unsent = false,
	silent = false,
	question,
	onChoice,
}: {
	name: string;
	where?: string;
	/** neod keeps the shell itself: there is no tmux session to speak of. */
	kept?: boolean | undefined;
	busy?: boolean | undefined;
	error?: string | undefined;
	silent?: boolean | undefined;
	controlledBy?: string;
	/** A message to Claude is typed or attached and not sent: it goes with a killed session. */
	unsent?: boolean;
	question?: string;
	onChoice: (choice: CloseChoice) => void;
}) {
	if (silent && controlledBy === undefined)
		return (
			<SilentCloseDialog
				title="Close terminal"
				subtitle={`“${name}”`}
				where={[where]}
				count={1}
				unsent={unsent}
				error={error}
				onCancel={() => onChoice("cancel")}
				onLeave={() => onChoice("leave")}
				onCloseSessions={() => onChoice("force")}
			/>
		);
	const asked = question !== undefined;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onChoice("cancel");
			}}
			title={asked ? `Kill “${name}”?` : "Close terminal"}
			subtitle={asked ? undefined : `“${name}”`}
			icon={asked ? "alert-triangle" : "terminal"}
			tone={asked ? "bad" : undefined}
			size={asked ? "sm" : "md"}
			footer={
				<>
					<Button
						variant="ghost"
						data-autofocus={asked || undefined}
						onClick={() => onChoice("cancel")}
					>
						Cancel
					</Button>
					{asked ? null : (
						<Button data-autofocus onClick={() => onChoice("leave")}>
							Leave running in the background
						</Button>
					)}
					{controlledBy === undefined ? (
						<Button
							variant="danger"
							solid
							loading={busy}
							disabled={busy}
							onClick={() => onChoice("kill")}
						>
							{busy
								? "Killing…"
								: asked
									? "Kill session"
									: "Kill session and close"}
						</Button>
					) : null}
				</>
			}
		>
			{asked ? (
				<p>{question}</p>
			) : (
				<>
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
							here. Kill it from Sessions after taking it over, or leave it
							running.
						</p>
					)}
					<p className="muted trm-close-more">
						Leaving it running keeps it in Sessions, where you can open it
						again.
					</p>
				</>
			)}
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
	/** The computer's name. */
	where?: string;
};

export type WindowCloseChoice =
	| "cancel"
	| "close"
	/** "Kill all…": on to the second question, which names them. */
	| "ask-kill"
	| "back"
	| "kill"
	/** "Close sessions": their computers do not answer, so they are taken off neod's list. */
	| "force";

/**
 * Asked when a window with several running sessions is closed (spec 14, 3.4): one question for the window. Closing it
 * leaves them all running (the default); killing them takes a second confirmation that names them. When none of those
 * that could be killed is on a computer that answers, it offers to close them instead.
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
	const listed = (shown: readonly WindowSession[], who: boolean) => (
		<ul className="trm-close-list">
			{shown.map((s) => (
				<li key={s.id}>
					{s.name}
					{who && s.controlledBy !== undefined ? (
						<small> Controlled by {s.controlledBy}</small>
					) : null}
				</li>
			))}
		</ul>
	);
	if (killable.length > 0 && killable.every((s) => s.silent))
		return (
			<SilentCloseDialog
				title="Close this window?"
				where={[...new Set(killable.map((s) => s.where ?? s.name))]}
				count={killable.length}
				error={error}
				list={listed(sessions, true)}
				onCancel={() => onChoice("cancel")}
				onLeave={() => onChoice("close")}
				onCloseSessions={() => onChoice("force")}
			/>
		);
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
			{listed(asking ? sessions : killable, asking)}
			{asking
				? null
				: sessions
						.filter((s) => s.controlledBy !== undefined)
						.map((s) => (
							<p key={s.id} className="muted trm-close-more">
								“{s.name}” keeps running: {s.controlledBy} controls it.
							</p>
						))}
			{error ? (
				<p className="bad-t trm-close-more" role="alert">
					{error}
				</p>
			) : null}
		</Dialog>
	);
}
