import type { AssistantChat, ChatState } from "@neo/shared";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { webGrantNote } from "./autonomy";
import type { ControlMode } from "./console-control";
import { Glyph } from "./icons";
import { formatMicros, formatUsd } from "./money";
import { stateWord } from "./rail";
import { chatOverWarning } from "./warnings";

/**
 * The header: title, state, cost, the machine chips of "Allow for this chat", Take over or Hand back, Stop, the console
 * toggle. One status source: the state word is the run's state, whichever tab started the run.
 */
export function ChatHeader({
	title,
	chat,
	state,
	costMicros,
	live,
	warnChatUsd,
	machine,
	mode,
	canConsole,
	conOpen,
	hideRail = false,
	onBack,
	onRail,
	onTakeOver,
	onHandBack,
	onStop,
	onConsole,
	onRevoke,
	onRevokeWeb,
}: {
	title: string;
	chat: AssistantChat | null;
	state: ChatState;
	costMicros: number;
	live: boolean;
	warnChatUsd: number;
	machine: string | null;
	mode: ControlMode;
	canConsole: boolean;
	conOpen: boolean;
	/** In a native app the rail is the window's sidebar (its own toggle) or a screen (the navigation bar's Back): no Chats button. */
	hideRail?: boolean;
	/** A narrow desktop window has no navigation bar: the header carries the way up to the chat list. */
	onBack?: () => void;
	onRail(): void;
	onTakeOver(): void;
	onHandBack(): void;
	onStop(): void;
	onConsole(): void;
	onRevoke(machine: string): void;
	/** Takes back "Allow for this conversation" for web access. */
	onRevokeWeb(): void;
}) {
	const word = stateWord(state);
	const active =
		state === "running" || state === "waiting" || state === "paused";
	const subtitle = [word, active ? machine : null].filter(Boolean).join(" · ");
	const warn = chatOverWarning(costMicros, warnChatUsd);
	return (
		<header className="asst-hd">
			<div className="asst-hd-l">
				{onBack ? (
					<button
						type="button"
						className="asst-ib"
						aria-label="Back to the list"
						title="Back to the list"
						onClick={onBack}
					>
						<Icon name="arrow-left" />
					</button>
				) : null}
				{hideRail ? null : (
					<button
						type="button"
						className="asst-ib"
						aria-label="Chats"
						title="Chats"
						onClick={onRail}
					>
						<Glyph name="panel-left" />
					</button>
				)}
				<div className="asst-ttl">
					<b>{title}</b>
					<span>{subtitle || "Nothing run yet"}</span>
				</div>
			</div>
			<div className="asst-hd-c">
				<Tip
					text={`Cost of this chat so far. No hard cap; a banner shows at ${formatUsd(warnChatUsd)}.`}
				>
					<span
						className={`asst-cost mono${warn ? " is-warn" : ""}${live ? " is-live" : ""}`}
					>
						{formatMicros(costMicros)}
					</span>
				</Tip>
				{chat?.webGranted ? (
					<Tip text={webGrantNote(chat.level).tip}>
						<button
							type="button"
							className={`asst-chip is-web${webGrantNote(chat.level).inactive ? " is-off" : ""}`}
							aria-label={`${webGrantNote(chat.level).label}. Revoke`}
							onClick={onRevokeWeb}
						>
							<Icon name="globe" />
							{webGrantNote(chat.level).label}
							<Icon name="x" size="xs" />
						</button>
					</Tip>
				) : null}
				{chat?.grantedMachines.map((name) => (
					<Tip
						key={name}
						text={`All control on ${name} is allowed for this chat. Click to take it back.`}
					>
						<button
							type="button"
							className="asst-chip is-grant"
							aria-label={`Allowed for this chat: ${name}. Revoke`}
							onClick={() => onRevoke(name)}
						>
							<Icon name="unlock" />
							{name}
							<Icon name="x" size="xs" />
						</button>
					</Tip>
				))}
			</div>
			<div className="asst-hd-a">
				{active ? (
					<>
						{state === "paused" ? (
							<Button
								variant="primary"
								size="sm"
								disabled={mode === "handing-back"}
								onClick={onHandBack}
								title="Give control back to the Assistant"
							>
								<Glyph name="hand" />
								Hand back
							</Button>
						) : mode !== "driving" && mode !== "pausing" ? null : (
							<Button
								size="sm"
								icon="pause"
								disabled={mode === "pausing"}
								onClick={onTakeOver}
								title={
									mode === "pausing"
										? "The run pauses at its next step"
										: "Pause the Assistant at its next step and control the machine yourself"
								}
							>
								{mode === "pausing" ? "Pausing…" : "Take over"}
							</Button>
						)}
						<Button
							size="sm"
							icon="stop"
							className="asst-stop"
							onClick={onStop}
							title="Stop the run"
						>
							Stop
						</Button>
					</>
				) : null}
				{canConsole ? (
					<button
						type="button"
						className="asst-ib"
						aria-pressed={conOpen}
						aria-label="Console"
						title="Console (Ctrl+.)"
						onClick={onConsole}
					>
						<Glyph name="panel-right" />
					</button>
				) : null}
			</div>
		</header>
	);
}
