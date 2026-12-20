import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { isTransportRefused } from "@/lib/errors";
import { formatTime } from "@/lib/format";
import { useTheme } from "@/lib/theme";
import { trpcClient } from "@/lib/trpc";
import { useTerminalSettings } from "./queries";
import { readRenderer } from "./renderer";
import { createXterm, resolveScheme, type XtermHandle } from "./xterm";

/** Lines asked for when the session's own setting is not known, and the most the host returns (`HistoryInput`). */
const DEFAULT_LINES = 5000;
const MAX_LINES = 50_000;

/** Why the history is not there: a cancelled sign-in, a refused connection, or anything else. */
function failureText(error: unknown) {
	if (error instanceof ConfirmCancelledError) {
		return "Sign in again to read the history.";
	}
	if (isTransportRefused(error)) {
		return "The history needs HTTPS, Tailscale or a local connection.";
	}
	return "The history could not be loaded.";
}

/** `42s`, `3m 12s`, `2h 5m`. */
export function durationText(ms: number) {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * The captured pane as terminal text (CRLF line ends, ANSI kept). After a reattach (`gapMs` set) the marker goes above
 * the last `rows` lines: those are the screen tmux redrew, the replay of what happened while the device was away.
 */
export function historyText(text: string, gapMs: number | null, rows: number) {
	const lines = text.split("\n");
	if (gapMs !== null) {
		const marker = `\x1b[2m── detached for ${durationText(gapMs)}: output replayed ──\x1b[0m`;
		lines.splice(Math.max(0, lines.length - rows), 0, marker);
	}
	return lines.join("\r\n");
}

/** Read-only scrollback of a session, shown over the terminal. Opened by `?history=true`. */
export function HistoryViewer({
	sessionId,
	gapMs,
	rows,
	lines = DEFAULT_LINES,
	onClose,
}: {
	sessionId: string;
	/** How many of the newest lines to ask for: the session's `scrollbackLines`. */
	lines?: number;
	/** From the last `hello`: how long this device was away, if it was. */
	gapMs: number | null;
	rows: number;
	onClose: () => void;
}) {
	const { theme } = useTheme();
	const { settings } = useTerminalSettings();
	const retryAfterConfirm = useRetryAfterConfirm();
	const asked = Math.min(Math.max(1, Math.floor(lines)), MAX_LINES);
	const history = useQuery({
		queryKey: ["terminal", "history", sessionId, asked],
		// An old login opens the confirm dialog once; retrying on top of that would reopen it.
		retry: false,
		queryFn: () =>
			retryAfterConfirm(() =>
				trpcClient.terminal.history.query({ id: sessionId, lines: asked }),
			),
	});

	const hostRef = useRef<HTMLDivElement>(null);
	const [term, setTerm] = useState<XtermHandle | null>(null);
	// The terminal is made once; the scheme and size are read from the first render.
	const first = useRef({ settings, theme });
	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const { settings: start, theme: startTheme } = first.current;
		const handle = createXterm(host, {
			fontSize: start.fontSize,
			scrollback: start.scrollbackLines,
			scheme: resolveScheme(start.scheme, startTheme),
			renderer: readRenderer(),
			onInput: () => {},
			onResize: () => {},
		});
		handle.setReadOnly(true);
		setTerm(handle);
		return () => {
			handle.dispose();
			setTerm(null);
		};
	}, []);

	useEffect(() => {
		if (!term || !history.data) return;
		term.reset();
		term.write(
			new TextEncoder().encode(historyText(history.data.text, gapMs, rows)),
		);
	}, [term, history.data, gapMs, rows]);

	return (
		<section className="trm-hist" aria-label="History">
			<div className="trm-hist-h">
				<Icon name="file-text" size="sm" />
				<b>History</b>
				{history.data ? (
					<span className="trm-hist-m">
						read-only · as of{" "}
						{formatTime(history.data.capturedAt, undefined, true)}
					</span>
				) : null}
				<span className="grow" />
				<Button
					variant="ghost"
					size="sm"
					iconOnly
					aria-label="Close history"
					onClick={onClose}
				>
					<Icon name="x" size="sm" />
				</Button>
			</div>
			{history.isPending ? (
				<p className="trm-hist-s" role="status">
					Loading history…
				</p>
			) : null}
			{history.isError ? (
				<p className="trm-hist-s" role="alert">
					{failureText(history.error)}
				</p>
			) : null}
			{history.data?.truncated ? (
				<p className="trm-hist-s">Only the newest lines are shown.</p>
			) : null}
			<div className="trm-hist-x" ref={hostRef} />
		</section>
	);
}
