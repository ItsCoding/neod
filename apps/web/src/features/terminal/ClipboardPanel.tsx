import { CLIPBOARD_MAX_ENTRY_BYTES, type ClipboardEntry } from "@neo/shared";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatBytes, formatTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import {
	clipboardStore,
	copyText,
	useClipboardHistory,
	visibleText,
} from "./clipboard";
import "./clipboard.css";

/** An entry longer than this (characters) or with more lines shows collapsed, with "Show more". */
const PREVIEW_CHARS = 280;
const PREVIEW_LINES = 4;
/** How long "Copied" stays on the button. */
const COPIED_MS = 1800;

const timeText = (at: number) => formatTime(at, undefined, true);

const isLong = (text: string) =>
	text.length > PREVIEW_CHARS || text.split("\n").length > PREVIEW_LINES;

function Entry({
	entry,
	onCopy,
	copied,
}: {
	entry: ClipboardEntry;
	onCopy: (entry: ClipboardEntry) => void;
	copied: boolean;
}) {
	const [expanded, setExpanded] = useState(false);
	// Control and invisible characters are shown as symbols; Copy still copies the original text.
	const shown = useMemo(() => visibleText(entry.text), [entry.text]);
	const long = useMemo(() => isLong(shown.text), [shown.text]);
	const time = timeText(entry.at);
	return (
		<li className="clip-item">
			<div className="clip-meta">
				<time dateTime={new Date(entry.at).toISOString()}>{time}</time>
				<span className="mono">{formatBytes(entry.bytes)}</span>
				<span className="grow" />
				<Button
					size="sm"
					icon={copied ? "check" : "copy"}
					aria-label={`Copy the entry from ${time}`}
					onClick={() => onCopy(entry)}
				>
					{copied ? "Copied" : "Copy"}
				</Button>
			</div>
			{/* The text is whatever a program copied: shown as plain text, never as markup. */}
			<pre
				className={`clip-text mono${long && !expanded ? " is-collapsed" : ""}`}
				// An expanded long entry may scroll: the keyboard must reach it.
				{...(long && expanded
					? {
							tabIndex: 0,
							role: "region",
							"aria-label": `Copied text from ${time}`,
						}
					: {})}
			>
				{shown.text}
			</pre>
			{shown.hidden > 0 ? (
				<p className="clip-note clip-hidden">
					{shown.hidden} control or invisible{" "}
					{shown.hidden === 1 ? "character is" : "characters are"} shown as
					symbols (␛ is Escape, ‹U+202E› a hidden character). Copy pastes the
					original.
				</p>
			) : null}
			{long ? (
				<button
					type="button"
					className="clip-more"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{expanded ? "Show less" : "Show more"}
				</button>
			) : null}
		</li>
	);
}

/**
 * The clipboard history of a session: what programs in it copied (OSC 52), newest first, with click-to-copy per entry.
 * A side panel on a wide screen, a full-screen sheet on the phone. The server keeps the list in memory only; this is its
 * view of it, shared by every device attached.
 */
export function ClipboardPanel({
	sessionId,
	open,
	onOpenChange,
	autoCopies,
}: {
	sessionId: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** This device puts new copies on its clipboard by itself (it controls the session). */
	autoCopies: boolean;
}) {
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const { entries, dropped } = useClipboardHistory(sessionId);
	const [copiedId, setCopiedId] = useState<number | null>(null);
	const [busy, setBusy] = useState(false);

	// What the server has now, in case a frame was missed.
	useEffect(() => {
		if (!open) return;
		let current = true;
		const asked = clipboardStore(sessionId).epoch;
		retryAfterConfirm(() =>
			trpcClient.terminal.clipboard.list.query({ id: sessionId }),
		).then(
			(history) => {
				// Merged, not replaced: a copy pushed while the answer was on its way must not vanish; skipped when a clear
				// or a repeated copy came in meanwhile.
				if (current) clipboardStore(sessionId).merge(history, asked);
			},
			() => {},
		);
		return () => {
			current = false;
		};
	}, [open, sessionId, retryAfterConfirm]);

	useEffect(() => {
		if (copiedId === null) return;
		const timer = setTimeout(() => setCopiedId(null), COPIED_MS);
		return () => clearTimeout(timer);
	}, [copiedId]);

	const copy = (entry: ClipboardEntry) => {
		copyText(entry.text).then(
			() => setCopiedId(entry.id),
			() =>
				toast("The browser did not allow copying", {
					kind: "error",
					sub: "Select the text and copy it by hand.",
				}),
		);
	};

	const clear = () => {
		setBusy(true);
		retryAfterConfirm(() =>
			trpcClient.terminal.clipboard.clear.mutate({ id: sessionId }),
		)
			.then(() => clipboardStore(sessionId).clear())
			.catch(() => toast("Could not clear the history", { kind: "error" }))
			.finally(() => setBusy(false));
	};

	const newestFirst = useMemo(() => [...entries].reverse(), [entries]);

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			drawer
			phone="full"
			icon="clipboard"
			title="Clipboard history"
			subtitle={
				autoCopies
					? "What programs in this session copied. New copies also go to this device's clipboard."
					: "What programs in this session copied. This device only watches, so nothing is copied to its clipboard by itself."
			}
			footer={
				<>
					<span className="clip-note">
						Kept in the server's memory only, for as long as the session runs.
					</span>
					<Button
						variant="danger"
						icon="trash"
						disabled={entries.length === 0 && dropped === 0}
						loading={busy}
						onClick={clear}
					>
						Clear history
					</Button>
				</>
			}
		>
			{newestFirst.length === 0 ? (
				<p className="clip-empty">
					Nothing copied yet. Text that programs in this session copy (Claude
					Code, a tmux selection) shows up here.
				</p>
			) : (
				<ul className="clip-list" aria-label="Copied text, newest first">
					{newestFirst.map((entry) => (
						<Entry
							key={entry.id}
							entry={entry}
							onCopy={copy}
							copied={copiedId === entry.id}
						/>
					))}
				</ul>
			)}
			{dropped > 0 ? (
				<p className="clip-note" role="status">
					{dropped} {dropped === 1 ? "copy was" : "copies were"} skipped (larger
					than {formatBytes(CLIPBOARD_MAX_ENTRY_BYTES)}, or more than 20 in 10
					seconds).
				</p>
			) : null}
		</Dialog>
	);
}
