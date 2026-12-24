import type { CommandView, LiveStatus } from "@neo/server";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import TextareaAutosize from "react-textarea-autosize";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { deviceId } from "@/features/terminal/device";
import { dragHasFiles, filesOf } from "@/features/terminal/paste-files";
import { usePhoneDevice } from "@/lib/hooks";
import { useKeepMounted } from "@/lib/window";
import { CommandSheet } from "./CommandSheet";
import { ComposerAttach, useAttach } from "./ComposerAttach";
import { parseComposerInput } from "./composer-input";
import type { useClaudeSend } from "./useClaudeSend";

/**
 * The chips that are always there. `/usage` and `/model` open a panel in the terminal and `/context` shows nothing on the phone
 * (Claude Code 2.1.353), so only `/compact` is left of the safe commands.
 */
const QUICK = ["compact"] as const;
const SAFE = new Set(["usage", "cost", "context", "model", "compact", "clear"]);
const MAX_OWNER_CHIPS = 6;

/** The owner's own commands the mod reports and neo allows, as chips after the safe ones. */
function ownerChips(commands: readonly CommandView[]): string[] {
	return commands
		.filter((c) => c.allowed && !SAFE.has(c.name))
		.map((c) => c.name)
		.slice(0, MAX_OWNER_CHIPS);
}

/**
 * The chat view's message box: a prompt, or `/name args` for a command, with chips for the common ones and a Stop while Claude
 * works. Disabled, with the reason as its placeholder, whenever sending is off (`blocked`).
 */
export function Composer({
	sessionId,
	send,
	status,
	value,
	onChange,
	onUploading,
}: {
	/** The terminal session: attached files are stored on its machine. */
	sessionId: string;
	send: ReturnType<typeof useClaudeSend>;
	status: LiveStatus | null;
	value: string;
	onChange(value: string): void;
	/** A file is on its way, or no longer. */
	onUploading?(uploading: boolean): void;
}) {
	const phone = usePhoneDevice();
	const [sending, setSending] = useState(false);
	// the text that asked for `/clear`, kept while the dialog is open: the box may change behind it
	const [clearAsk, setClearAsk] = useState<string | null>(null);
	const off = send.blocked !== null;
	// attached files: their paths go into the text at the cursor
	const box = useRef<HTMLTextAreaElement>(null);
	const latest = useRef(value);
	latest.current = value;
	const cursor = useRef<number | null>(null);
	const caret = useRef<{ start: number; end: number } | null>(null);
	const [dropping, setDropping] = useState(false);
	const attach = useAttach({
		sessionId,
		device: deviceId(),
		onPath: (word) => {
			const text = latest.current;
			// where the owner last had the cursor (it stays when the button takes the focus); never touched: the end
			const known = caret.current;
			const from = Math.min(known?.start ?? text.length, text.length);
			const to = Math.min(known?.end ?? from, text.length);
			// a word does not stick to the one before it
			let lead = from > 0 && !/\s/.test(text[from - 1] ?? "") ? " " : "";
			// a message that starts with a slash is a command, never a prompt: a path first in an empty box gets a word before it
			if (text.slice(0, from).trim() === "" && word.startsWith("/"))
				lead = "Attached: ";
			cursor.current = from + lead.length + word.length;
			caret.current = { start: cursor.current, end: cursor.current };
			latest.current = text.slice(0, from) + lead + word + text.slice(to);
			onChange(latest.current);
		},
	});
	useKeepMounted(attach.busy);
	useEffect(() => {
		onUploading?.(attach.busy);
		return () => onUploading?.(false);
	}, [attach.busy, onUploading]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the new text is the trigger; the cursor is read from the ref
	useLayoutEffect(() => {
		if (cursor.current === null) return;
		box.current?.setSelectionRange(cursor.current, cursor.current);
		cursor.current = null;
	}, [value]);
	const busy = status?.state === "busy";
	const typed = value.trim();
	const ready = !off && !sending && typed !== "";
	// `/` at the start with no space yet: the command sheet
	const slash = /^\/(\S*)$/.exec(value);

	const submit = async (raw: string) => {
		if (sending) return;
		setSending(true);
		try {
			if (await send.send(raw)) onChange("");
		} finally {
			setSending(false);
		}
	};

	/** Everything that sends goes through here: `/clear` asks first. */
	const go = (raw: string) => {
		const parsed = parseComposerInput(raw);
		if (parsed.kind === "command" && parsed.command === "clear") {
			setClearAsk(raw);
			return;
		}
		void submit(raw);
	};

	const chips = [...QUICK, ...ownerChips(send.commands)];

	return (
		<footer className="cv-comp">
			{busy && !off ? (
				<div className="cv-comp-hint" role="status">
					Claude is working: this will wait until it is free
				</div>
			) : null}
			{status &&
			status.state !== "none" &&
			status.state !== "unreachable" &&
			status.sender.kind === "none" ? (
				<div className="cv-comp-hint">
					Load it with "Load into running sessions" in Settings, or type
					/reload-plugins in the terminal.{" "}
					<a
						href="/settings/terminal"
						target="_blank"
						rel="noopener noreferrer"
					>
						Open Settings &gt; Terminal &amp; Claude Code
					</a>
				</div>
			) : null}
			{status?.sender.outdated ? (
				<div className="cv-comp-hint">
					The neod mod in this session is older than neod: press Update and then
					Load in Settings.{" "}
					<a
						href="/settings/terminal"
						target="_blank"
						rel="noopener noreferrer"
					>
						Open Settings &gt; Terminal &amp; Claude Code
					</a>
				</div>
			) : null}
			{send.error ? (
				<div className="cv-warn" role="alert">
					{send.error}
				</div>
			) : null}
			<div className="cv-chips-row">
				{chips.map((name) => (
					<button
						type="button"
						key={name}
						className="cv-qchip"
						disabled={off || sending}
						onClick={() => go(`/${name}`)}
					>
						/{name}
					</button>
				))}
				{busy ? (
					<Button
						size="sm"
						variant="danger"
						icon="stop"
						disabledReason={send.blocked ?? undefined}
						onClick={() => void send.stop()}
					>
						Stop
					</Button>
				) : null}
			</div>
			{slash && !off ? (
				<CommandSheet
					prefix={slash[1] ?? ""}
					commands={send.commands}
					onPick={(name) => onChange(`/${name} `)}
				/>
			) : null}
			<section
				className={`cv-box${off ? " is-off" : ""}${dropping ? " is-drop" : ""}`}
				aria-label="Message Claude Code"
				onDragOver={(event) => {
					if (off || !dragHasFiles(event.dataTransfer)) return;
					event.preventDefault();
					setDropping(true);
				}}
				onDragLeave={() => setDropping(false)}
				onDrop={(event) => {
					setDropping(false);
					if (off || !dragHasFiles(event.dataTransfer)) return;
					event.preventDefault();
					void attach.attach(filesOf(event.dataTransfer));
				}}
			>
				<TextareaAutosize
					ref={box}
					className="cv-ta"
					minRows={1}
					maxRows={6}
					aria-label="Message Claude Code"
					spellCheck
					value={value}
					disabled={off}
					placeholder={send.blocked ?? "Message Claude Code"}
					onChange={(event) => onChange(event.target.value)}
					onSelect={(event) => {
						const el = event.currentTarget;
						caret.current = { start: el.selectionStart, end: el.selectionEnd };
					}}
					onPaste={(event) => {
						const files = filesOf(event.clipboardData);
						if (files.length === 0) return;
						// a file on the clipboard is a file to attach, never text
						event.preventDefault();
						if (!off) void attach.attach(files);
					}}
					onKeyDown={(event) => {
						// Enter sends on a keyboard, a phone's Enter is a new line; Shift+Enter is one anywhere, and an Enter that
						// confirms an input-method candidate sends nothing.
						if (
							event.key !== "Enter" ||
							event.shiftKey ||
							phone ||
							event.nativeEvent.isComposing
						)
							return;
						event.preventDefault();
						if (ready) go(value);
					}}
				/>
				<div className="cv-box-f">
					<ComposerAttach
						sessionId={sessionId}
						device={deviceId()}
						onPath={() => {}}
						disabled={off}
						handle={attach}
					/>
					<span className="cv-hint">
						{phone ? "Send button sends" : "Enter sends · Shift+Enter new line"}
					</span>
					<Button
						variant="primary"
						size="sm"
						icon="send"
						disabled={!ready}
						disabledReason={off ? (send.blocked ?? undefined) : undefined}
						onClick={() => go(value)}
					>
						Send
					</Button>
				</div>
			</section>
			{status?.sender.kind === "tmux" ? (
				<div className="cv-comp-hint">Typing through the terminal</div>
			) : null}
			<ConfirmDialog
				open={clearAsk !== null}
				onOpenChange={(open) => {
					if (!open) setClearAsk(null);
				}}
				title="Clear the conversation?"
				message="Claude starts a new session. What is in this one stays in the transcript, but Claude no longer remembers it."
				confirmLabel="Clear"
				danger
				onConfirm={() => submit(clearAsk ?? value)}
			/>
		</footer>
	);
}
