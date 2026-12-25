import type {
	ClaudeProbe,
	Color,
	DeviceInfo,
	TerminalSession,
} from "@neo/shared";
import { type TouchEvent, useEffect, useRef, useState } from "react";
import { ColourDot } from "@/components/ColourDot";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Menu, type MenuItem } from "@/components/ui/menu";
import {
	ClaudeStateChip,
	claudeStateWords,
} from "@/features/claude-view/ClaudeStateChip";
import { ViewToggle } from "@/features/claude-view/ViewToggle";
import type { ViewChoice } from "@/features/claude-view/view-choice";
import { onResume } from "@/features/native/resume";
import { useMediaQuery } from "@/lib/hooks";
import { SessionAnswerTag } from "./AnswerTag";
import { SessionSwitcher } from "./SessionSwitcher";
import { connection, tagTakesPlace } from "./StatusBar";
import { SessionDot, StateDot } from "./TabStrip";
import type { TerminalSocket } from "./useTerminalSocket";
import { useVsCodeMenu } from "./VsCodeMenu";
import { FONT_MAX, FONT_MIN } from "./xterm";

/** A downward swipe this long, mostly vertical, is "scroll back": it opens the history. */
const SWIPE_PX = 60;
/** A socket that was away this long is assumed dead after waking, and is reconnected even if it still says live. */
const STALE_AFTER_MS = 10_000;

/** A phone this narrow has no room for Detach beside a name of 14 letters. */
const NARROW_QUERY = "(max-width: 359.98px)";

/**
 * Phone header: back, the session switcher, detach (or leave, for a mirror) and "More". Replaces the desktop tab strip and
 * toolbar below 720 px. The name is where the open sessions are tapped and swiped, so it gets the room: the rarer actions
 * are in "More", and so is Detach beside the Chat and Terminal switch or on a narrow phone.
 */
export function PhoneHeader({
	socket,
	name,
	sessionId,
	sessions,
	device,
	onOpen,
	onBack,
	onDetach,
	onHistory,
	filesAvailable = true,
	filesTip,
	onOpenFiles,
	onClipboard,
	onAttach,
	view,
	onView,
	unlisted,
	session,
	colour,
	tabs,
	onClose,
	onReorder,
}: {
	/** The open sessions, in their order: the sheet lists them, and a swipe across the header goes through them. */
	tabs: readonly string[];
	onClose: (id: string) => void;
	onReorder: (id: string, beforeId: string | null) => void;
	/** The colour of the session's target: a border round its name, as round its tab. */
	colour?: Color | undefined;
	/** The session on screen as its tag is to be read, as for `PhoneStatus`. */
	session?: TerminalSession | null | undefined;
	socket: TerminalSocket;
	name: string;
	sessionId: string;
	sessions: readonly TerminalSession[] | undefined;
	device: DeviceInfo;
	onOpen: (id: string) => void;
	/** The session is a screen of the phone app: the way up to the sessions (the dock and navigation bar come back). */
	onBack?: () => void;
	onDetach: () => void;
	onHistory: () => void;
	/** False for a session whose files cannot be reached from here (a machine that is stopped or has no terminal access). */
	filesAvailable?: boolean;
	/** Where the files are, or why they cannot be reached. */
	filesTip?: string;
	/** Opens the Files app at the session's folder (the remote view for a session on a machine). */
	onOpenFiles?: () => void;
	onClipboard: () => void;
	/** Files chosen with the Attach button: uploaded to the session's machine and their paths typed into the session. */
	onAttach?: (files: File[]) => void;
	/** Chat or Terminal, for a session that runs Claude Code: the toggle shows only when both are given. */
	view?: ViewChoice;
	onView?: (view: ViewChoice) => void;
	/** A tmux session neod stopped listing (`connection`). */
	unlisted?: boolean;
}) {
	const [switching, setSwitching] = useState(false);
	const current = sessions?.find((s) => s.id === sessionId);
	const { tone, text } = connection(socket, unlisted);
	const swipe = useSwipeBetween(
		tabs.filter((id) => sessions?.some((s) => s.id === id)),
		sessionId,
		onOpen,
	);
	const narrow = useMediaQuery(NARROW_QUERY, false);
	const picker = useRef<HTMLInputElement>(null);
	const vscode = useVsCodeMenu(sessionId, socket.role, socket.state === "live");
	const viewToggle = view && onView ? { view, onView } : undefined;
	const detach =
		socket.state === "live"
			? {
					label: socket.role === "mirror" ? "Leave" : "Detach",
					outside: !viewToggle && !narrow,
				}
			: undefined;
	const more: MenuItem[] = [];
	if (onOpenFiles) {
		more.push({
			label: "Files",
			icon: "folder",
			disabled: !filesAvailable,
			onSelect: onOpenFiles,
		});
		// a disabled entry still says why
		if (!filesAvailable && filesTip) more.push({ heading: filesTip });
	}
	if (onAttach)
		more.push({
			label: "Attach file",
			icon: "upload",
			// within the tap, or a phone does not open its picker
			onSelect: () => picker.current?.click(),
		});
	more.push({
		label: "Clipboard history",
		icon: "clipboard",
		onSelect: onClipboard,
	});
	more.push({ label: "History", icon: "file-text", onSelect: onHistory });
	if (vscode.featureOn) {
		more.push({ divider: true });
		if (vscode.off === undefined) more.push(...vscode.items);
		else
			more.push(
				{ label: "Open in VS Code", icon: "code", disabled: true },
				{ heading: vscode.off },
			);
	}
	if (detach && !detach.outside)
		more.push(
			{ divider: true },
			{ label: detach.label, icon: "log-out", onSelect: onDetach },
		);
	return (
		<div className="trm-ph" {...swipe}>
			{onBack ? (
				<Button
					variant="ghost"
					iconOnly
					icon="chevron-left"
					aria-label="Back to Sessions"
					className="trm-ph-k"
					onClick={onBack}
				/>
			) : null}
			<button
				type="button"
				className="trm-ph-sw"
				// the whole name, which the eye may see cut at its end
				aria-label={`Switch session: ${name}`}
				aria-haspopup="dialog"
				onClick={() => setSwitching(true)}
				{...colourMark(colour)}
			>
				{current ? (
					<SessionDot session={current} device={device} />
				) : (
					<StateDot kind="det" />
				)}
				<span className="trm-ph-n">
					<b>{name}</b>
					{tagTakesPlace(tone, session) ? null : <small>{text}</small>}
				</span>
				<Icon name="chevrons-up-down" size="sm" />
			</button>
			{viewToggle ? (
				<ViewToggle
					value={viewToggle.view}
					onChange={viewToggle.onView}
					iconOnly
				/>
			) : null}
			{detach?.outside ? (
				<Button size="sm" icon="log-out" onClick={onDetach}>
					{detach.label}
				</Button>
			) : null}
			<Menu
				align="end"
				label="More"
				items={more}
				trigger={
					<Button
						variant="ghost"
						iconOnly
						icon="more-vertical"
						aria-label="More"
						className="trm-ph-k"
					/>
				}
			/>
			{onAttach ? (
				<input
					ref={picker}
					type="file"
					multiple
					hidden
					aria-label="Choose files to attach"
					data-testid="attach-input"
					onChange={(event) => {
						const files = Array.from(event.currentTarget.files ?? []);
						// so that the same file can be chosen twice
						event.currentTarget.value = "";
						if (files.length > 0) onAttach(files);
					}}
				/>
			) : null}
			{vscode.dialog}
			<SessionSwitcher
				open={switching}
				onOpenChange={setSwitching}
				currentId={sessionId}
				sessions={sessions}
				tabs={tabs}
				device={device}
				onOpen={onOpen}
				onClose={onClose}
				onReorder={onReorder}
			/>
		</div>
	);
}

/** Connection, terminal size and text size, under the terminal on the phone. */
export function PhoneStatus({
	session,
	socket,
	size,
	fontSize,
	onFontSize,
	unlisted,
	colour,
	target,
	claudeState,
}: {
	/** The colour and the name of the session's target; nothing is shown without a colour. */
	colour?: Color | undefined;
	target?: string | undefined;
	unlisted?: boolean;
	/** For the tag of a target that is slow or does not answer. */
	session?: TerminalSession | null | undefined;
	socket: TerminalSocket;
	size: { cols: number; rows: number };
	fontSize: number;
	onFontSize: (px: number) => void;
	/** What Claude does in a session on a saved server; said in place of the size while the terminal is live. */
	claudeState?: ClaudeProbe["state"];
}) {
	const { tone, text } = connection(socket, unlisted);
	return (
		<div className="trm-pstat">
			{colour && target ? (
				<span className="trm-st-i trm-pstat-t">
					<ColourDot color={colour} />
					<span className="truncate">{target}</span>
				</span>
			) : null}
			{tagTakesPlace(tone, session) ? null : (
				<span className={`trm-conn is-${tone}`}>{text}</span>
			)}
			<SessionAnswerTag session={session} />
			{socket.state === "live" && claudeStateWords(claudeState) ? (
				<ClaudeStateChip state={claudeState} />
			) : (
				<span className="trm-st-i mono">
					{size.cols}×{size.rows}
				</span>
			)}
			<span className="grow" />
			<fieldset className="trm-fs" aria-label="Text size">
				<button
					type="button"
					aria-label="Smaller text"
					disabled={fontSize <= FONT_MIN}
					onClick={() => onFontSize(fontSize - 1)}
				>
					A<small>−</small>
				</button>
				<span className="mono">{fontSize}</span>
				<button
					type="button"
					aria-label="Larger text"
					disabled={fontSize >= FONT_MAX}
					onClick={() => onFontSize(fontSize + 1)}
				>
					A<small>+</small>
				</button>
			</fieldset>
		</div>
	);
}

/** Touch handlers for the terminal: a downward swipe (scrolling back) calls `onHistory` once per gesture. */
export function useSwipeToHistory(onHistory: (() => void) | undefined) {
	const start = useRef<{ x: number; y: number } | null>(null);
	return {
		onTouchStart(event: TouchEvent<HTMLElement>) {
			const touch = event.touches[0];
			start.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
		},
		onTouchMove(event: TouchEvent<HTMLElement>) {
			const from = start.current;
			const touch = event.touches[0];
			if (!from || !touch || !onHistory) return;
			const dx = touch.clientX - from.x;
			const dy = touch.clientY - from.y;
			if (dy > SWIPE_PX && dy > Math.abs(dx) * 2) {
				start.current = null;
				onHistory();
			}
		},
	};
}

/**
 * A swipe across the header goes to the neighbouring open session: to the left the next one, to the right the one before
 * (card 14, 3.9). The canvas below keeps its own swipe to the history, so the two do not meet.
 */
export function useSwipeBetween(
	ids: readonly string[],
	currentId: string,
	onOpen: (id: string) => void,
) {
	const start = useRef<{ x: number; y: number } | null>(null);
	return {
		onTouchStart(event: TouchEvent<HTMLElement>) {
			// the sheet is drawn outside the header, but its touches reach these handlers through React
			const inside = event.currentTarget.contains(event.target as Node);
			const touch = event.touches.length === 1 ? event.touches[0] : undefined;
			start.current =
				inside && touch ? { x: touch.clientX, y: touch.clientY } : null;
		},
		onTouchEnd(event: TouchEvent<HTMLElement>) {
			const from = start.current;
			const touch = event.changedTouches[0];
			start.current = null;
			if (!from || !touch) return;
			const dx = touch.clientX - from.x;
			const dy = touch.clientY - from.y;
			if (Math.abs(dx) <= SWIPE_PX || Math.abs(dx) < Math.abs(dy) * 2) return;
			const at = ids.indexOf(currentId);
			const next = at < 0 ? undefined : ids[at + (dx < 0 ? 1 : -1)];
			if (next) onOpen(next);
		},
	};
}

/**
 * After the phone sleeps the socket may be gone without a close event. On waking (visible again, `pageshow`, `online`)
 * a reconnecting socket is retried at once and a live one that was away for a while is replaced. The new `hello` resets
 * the terminal, and the server's redraw is what is shown, so nothing is replayed twice.
 */
export function useReconnectOnWake(
	socket: Pick<TerminalSocket, "state" | "retry">,
	enabled: boolean,
) {
	const latest = useRef(socket);
	latest.current = socket;
	useEffect(() => {
		if (!enabled) return;
		let hiddenAt: number | null = null;
		const noteHidden = () => {
			if (document.visibilityState === "hidden") hiddenAt ??= Date.now();
		};
		const reconnect = () => {
			const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
			hiddenAt = null;
			const { state, retry } = latest.current;
			if (
				state === "reconnecting" ||
				(state === "live" && away >= STALE_AFTER_MS)
			) {
				retry();
			}
		};
		document.addEventListener("visibilitychange", noteHidden);
		window.addEventListener("online", reconnect);
		// The app is back in front (visible again, or restored from the back/forward cache): the shell's own resume event.
		const stopResume = onResume(reconnect);
		return () => {
			document.removeEventListener("visibilitychange", noteHidden);
			window.removeEventListener("online", reconnect);
			stopResume();
		};
	}, [enabled]);
}
