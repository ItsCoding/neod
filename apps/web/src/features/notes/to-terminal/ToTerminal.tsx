// "To terminal" on a code block: which line, which terminal. The line is put at the prompt there (features/terminal/
// from-note); neod never presses Enter. A block that could run by itself is refused (`terminalLines`).
import { type TerminalSession, terminalLines } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/features/notes/editor/ui/popover";
import {
	dropUnclaimed,
	putForTerminal,
	SHELLS,
} from "../../terminal/from-note";
import { useNotesApi } from "../queries";
import "./to-terminal.css";

/** A terminal of this window asks for its line far sooner than this; one in another window never does. */
const UNCLAIMED_MS = 8_000;
const UNSEEN = "neod cannot see what runs there";

const busyWith = (session: TerminalSession) =>
	session.paneCommand && !SHELLS.test(session.paneCommand)
		? session.paneCommand
		: null;

/** A shell in a container has no tmux, and a saved server may have none either. */
const unseeable = (kind: string) => kind === "container" || kind === "server";

function Choice({
	code,
	page,
	noteId,
	close,
}: {
	code: string;
	page: string;
	noteId: string | null;
	close: () => void;
}) {
	const api = useNotesApi().terminal;
	const go = useGo();
	const toast = useToast();
	const read = terminalLines(code);
	const lines = "lines" in read ? read.lines : [];
	const [at, setAt] = useState(0);
	const [starting, setStarting] = useState(false);
	const [failed, setFailed] = useState<string | null>(null);
	const ask = lines.length > 0;
	const once = { enabled: ask, gcTime: 0, retry: false } as const;
	const sessions = useQuery({
		queryKey: ["notes", "to-terminal", "sessions"],
		queryFn: () => api.sessions(),
		...once,
	});
	const targets = useQuery({
		queryKey: ["notes", "to-terminal", "targets"],
		queryFn: () => api.targets(),
		...once,
	});
	if ("refused" in read)
		return (
			<p className="nt-tt-note" role="alert">
				This is not put into a terminal. {read.refused}
			</p>
		);
	const line = lines[Math.min(at, lines.length - 1)] as string;

	const put = (sessionId: string, unseen: boolean) => {
		putForTerminal(sessionId, { line, page, noteId, unseen });
		setTimeout(() => {
			if (dropUnclaimed(sessionId))
				toast("Nothing was put into the terminal", {
					kind: "warn",
					sub: line,
					duration: 15_000,
				});
		}, UNCLAIMED_MS);
		close();
		go(`/terminal/${sessionId}`);
	};
	const start = async (target: string, unseen: boolean) => {
		setStarting(true);
		setFailed(null);
		try {
			put((await api.create(target)).id, unseen);
		} catch {
			setFailed("The terminal could not be opened.");
			setStarting(false);
		}
	};
	const running = (sessions.data ?? []).filter((s) => s.state === "running");
	const open = (targets.data ?? []).filter(
		(t) => !t.state || t.state === "available",
	);

	return (
		<>
			{lines.length > 1 ? (
				<fieldset className="nt-tt-lines">
					<legend className="menu-h">Which line?</legend>
					{lines.map((each, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: the lines of one block, as it was opened
						<label key={index}>
							<input
								checked={index === at}
								name="nt-tt-line"
								onChange={() => setAt(index)}
								type="radio"
							/>
							<code>{each}</code>
						</label>
					))}
				</fieldset>
			) : (
				<code className="nt-tt-one">{line}</code>
			)}
			<div className="menu-h">Put it into which terminal?</div>
			{running.length ? <div className="menu-h">Open terminals</div> : null}
			{running.map((session) => {
				const busy = busyWith(session);
				return (
					<button
						className="menu-item"
						disabled={busy !== null || starting}
						key={session.id}
						onClick={() => put(session.id, session.paneCommand === null)}
						type="button"
					>
						<Icon name="terminal" />
						<span className="truncate">{session.name}</span>
						{busy ? <span className="menu-r">runs {busy}</span> : null}
						{session.paneCommand === null ? (
							<span className="menu-r">{UNSEEN}</span>
						) : null}
					</button>
				);
			})}
			{open.length ? <div className="menu-h">New terminal on</div> : null}
			{open.map((target) => (
				<button
					className="menu-item"
					disabled={starting}
					key={target.id}
					onClick={() => void start(target.id, unseeable(target.kind))}
					type="button"
				>
					<Icon name="plus" />
					<span className="truncate">{target.label}</span>
					{unseeable(target.kind) ? (
						<span className="menu-r">{UNSEEN}</span>
					) : null}
				</button>
			))}
			{failed || (sessions.isError && targets.isError) ? (
				<p className="err nt-tt-note" role="alert">
					{failed ?? "The terminals could not be listed."}
				</p>
			) : null}
			<p className="nt-tt-note dim">
				The command waits there. You press Enter.
			</p>
		</>
	);
}

export function ToTerminal({
	code,
	page,
	noteId,
}: {
	code: () => string;
	page: string;
	noteId: string | null;
}) {
	const api = useNotesApi().terminal;
	const [open, setOpen] = useState(false);
	const there = useQuery({
		queryKey: ["notes", "to-terminal", "available"],
		queryFn: () => api.available(),
		staleTime: 300_000,
		retry: false,
	}).data;
	if (!there) return null;
	return (
		<Popover onOpenChange={setOpen} open={open}>
			<PopoverTrigger asChild>
				<Button
					data-to-terminal
					icon="terminal"
					size="sm"
					title="To terminal (Alt+Enter in the block)"
					variant="ghost"
				>
					To terminal
				</Button>
			</PopoverTrigger>
			<PopoverContent align="end" className="nt-tt scroll-thin">
				<Choice
					close={() => setOpen(false)}
					code={code()}
					noteId={noteId}
					page={page}
				/>
			</PopoverContent>
		</Popover>
	);
}
