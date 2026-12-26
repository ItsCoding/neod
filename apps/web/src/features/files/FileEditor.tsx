import { FILES } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import {
	type KeyboardEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { Tip } from "@/components/ui/tooltip";
import { ComposeEditor } from "@/features/docker/stack/ComposeEditor";
import { errorText } from "@/features/settings/format";
import { formatBytes, formatTime } from "@/lib/format";
import { useFilesApi } from "./client";
import { DiscardDialog } from "./dialogs";
import { baseName, eolOf, fromEditorText, toEditorText } from "./paths";
import { useDownload } from "./useDownload";
import "@/features/docker/docker.css";
import "./files.css";

interface Doc {
	/** The text as last loaded or saved, line endings as a textarea has them (LF). */
	base: string;
	text: string;
	token: string;
	eol: "\n" | "\r\n";
	size: number;
}

/**
 * Edits one text file: UTF-8, up to 2 MiB. Saving replaces the file whole, and only if it is still the one that was
 * read (a changed or deleted file is a conflict the person decides: overwrite or reload). Ctrl/Cmd+S saves.
 */
export function FileEditor({
	path,
	readOnly = false,
	note,
	onSaved,
	onClose,
	onDirtyChange,
}: {
	path: string;
	/** Shows the text without a way to change or save it. */
	readOnly?: boolean;
	/** Said above the text of a read-only file (why, and where to edit it). */
	note?: ReactNode;
	/** A save went through. */
	onSaved?: () => void;
	onClose: () => void;
	onDirtyChange?: (dirty: boolean) => void;
}) {
	const api = useFilesApi();
	const toast = useToast();
	const download = useDownload();
	const read = useQuery({
		queryKey: api.key("read", path),
		queryFn: () => api.read(path),
		retry: false,
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 0,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});
	const [doc, setDoc] = useState<Doc | null>(null);
	const [saving, setSaving] = useState(false);
	// When the last save went through; shown next to the name until the text changes again.
	const [savedAt, setSavedAt] = useState<number | null>(null);
	const [conflict, setConflict] = useState<"modified" | "deleted" | null>(null);
	const [problem, setProblem] = useState<string>();
	const [confirmClose, setConfirmClose] = useState(false);

	/** Puts what was read into the editor, in place of what is there. */
	const load = useCallback((data: NonNullable<typeof read.data>) => {
		if (data.kind !== "text") {
			setDoc(null);
			return;
		}
		const text = toEditorText(data.content);
		setDoc({
			base: text,
			text,
			token: data.token,
			eol: eolOf(data.content),
			size: data.size,
		});
		setConflict(null);
		setProblem(undefined);
	}, []);

	// The file was read, or read again for whatever reason: the editor follows it while nothing is typed. Typed text stays,
	// and a file that says something else now is told. Only "Reload" gives the typed text up.
	const held = useRef(doc);
	held.current = doc;
	useEffect(() => {
		const data = read.data;
		if (!data) return;
		const now = held.current;
		if (!now || now.text === now.base) {
			load(data);
			return;
		}
		if (data.kind !== "text") {
			setConflict("modified");
			return;
		}
		const text = toEditorText(data.content);
		if (text === now.text) load(data);
		// other line endings are a change too: a save would write the old ones back (a text of one line has none)
		else if (
			text === now.base &&
			(eolOf(data.content) === now.eol || !data.content.includes("\n"))
		)
			setDoc((typed) => (typed ? { ...typed, token: data.token } : typed));
		else setConflict("modified");
	}, [read.data, load]);

	const reload = async () => {
		const again = await read.refetch();
		if (again.data && !again.isError) load(again.data);
	};

	const dirty = doc !== null && doc.text !== doc.base;
	useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);
	useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

	// Leaving the page with unsaved text asks the browser to confirm.
	useEffect(() => {
		if (!dirty) return;
		const guard = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			event.returnValue = "";
		};
		window.addEventListener("beforeunload", guard);
		return () => window.removeEventListener("beforeunload", guard);
	}, [dirty]);

	const save = useCallback(
		async (force = false) => {
			if (readOnly || !doc || saving || (!dirty && !force)) return;
			const sent = doc;
			setSaving(true);
			setProblem(undefined);
			try {
				const result = await api.save({
					path,
					content: fromEditorText(sent.text, sent.eol),
					token: sent.token,
					force,
				});
				if (result.status === "conflict") {
					setConflict(result.reason);
					return;
				}
				setConflict(null);
				setSavedAt(Date.now());
				onSaved?.();
				// Text typed while the save ran stays unsaved: only what was sent becomes the new base.
				setDoc((now) =>
					now
						? {
								...now,
								base: sent.text,
								token: result.token,
								size: result.size,
							}
						: now,
				);
				if (!result.atomic) {
					toast("Saved in place", {
						kind: "info",
						// a server is written in place for more than one reason
						sub: api.serverName
							? "The file could not be replaced whole, so it was written over."
							: "The folder is not writable, so the file could not be replaced whole.",
					});
				}
			} catch (error) {
				setProblem(errorText(error));
			} finally {
				setSaving(false);
			}
		},
		[api, dirty, doc, onSaved, path, readOnly, saving, toast],
	);

	const onKeyDown = (event: KeyboardEvent) => {
		if (
			(event.ctrlKey || event.metaKey) &&
			!event.altKey &&
			event.key.toLowerCase() === "s"
		) {
			event.preventDefault();
			void save();
		}
	};

	const close = () => (dirty ? setConfirmClose(true) : onClose());
	const name = baseName(path);
	const on = api.placeName ?? "the host";

	let body: React.ReactNode;
	if (read.isPending) {
		body = (
			<div className="fb-ed-state">
				<Skeleton lines={6} />
			</div>
		);
	} else if (read.isError && !doc) {
		body = (
			<div className="fb-ed-state">
				<Empty
					icon="alert-circle"
					title="Cannot open this file"
					text={errorText(read.error)}
					actions={
						<Button onClick={() => void read.refetch()} icon="refresh">
							Try again
						</Button>
					}
				/>
			</div>
		);
	} else if (read.data && read.data.kind !== "text" && !dirty) {
		const why =
			read.data.kind === "binary"
				? "This looks like a binary file, so it opens no editor."
				: read.data.kind === "encoding"
					? "This text is not valid UTF-8. The editor opens UTF-8 text only."
					: `This file is ${formatBytes(read.data.size)}. The editor opens files up to ${formatBytes(FILES.MAX_EDIT_BYTES)}.`;
		body = (
			<div className="fb-ed-state">
				<Empty
					icon="file-text"
					title="Not editable here"
					text={why}
					actions={
						<Button icon="download" onClick={() => void download(path)}>
							Download
						</Button>
					}
				/>
			</div>
		);
	} else if (doc) {
		body = (
			<>
				{conflict ? (
					<Banner
						kind="warn"
						title={
							conflict === "deleted"
								? `This file was deleted on ${on}`
								: `This file changed on ${on}`
						}
						action={
							<span className="fb-ed-acts">
								<Button
									size="sm"
									variant="danger"
									onClick={() => void save(true)}
									loading={saving}
								>
									{conflict === "deleted" ? "Save anyway" : "Overwrite"}
								</Button>
								{conflict === "modified" ? (
									<Button size="sm" onClick={() => void reload()}>
										Reload
									</Button>
								) : null}
							</span>
						}
					>
						{conflict === "deleted"
							? "Your text is still here. Save it to create the file again."
							: "Someone or something else saved it after you opened it. Overwrite it with your text, or reload it and lose your changes."}
					</Banner>
				) : null}
				{problem ? <Banner kind="error">{problem}</Banner> : null}
				{/* A reload that failed (the connection dropped): the text stays on screen. */}
				{read.isError ? (
					<Banner kind="error">{errorText(read.error)}</Banner>
				) : null}
				{readOnly && note ? <Banner kind="info">{note}</Banner> : null}
				<div className="fb-ed-body">
					<ComposeEditor
						value={doc.text}
						onChange={(text) => setDoc((now) => (now ? { ...now, text } : now))}
						readOnly={readOnly}
						language="plain"
						label={`Contents of ${name}`}
						height={400}
					/>
				</div>
			</>
		);
	}

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: the key handler catches Ctrl+S from the editor inside
		<div className="fb-ed" onKeyDown={onKeyDown}>
			<div className="fb-ed-bar">
				<Tip text="Back to the folder">
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="arrow-left"
						aria-label="Close the editor"
						onClick={close}
					/>
				</Tip>
				<Icon name="file-text" size="sm" />
				<b className="fb-ed-name" title={path}>
					{name}
				</b>
				{dirty ? (
					<span
						className="fb-dot"
						role="img"
						aria-label="Unsaved changes"
						title="Unsaved changes"
					/>
				) : null}
				<span className="fb-ed-meta">
					{doc
						? `${formatBytes(doc.size)}${doc.eol === "\r\n" ? " · CRLF" : ""}`
						: ""}
					{doc && !dirty && !saving && savedAt !== null
						? ` · Saved ${formatTime(savedAt)}`
						: ""}
				</span>
				<span className="grow" />
				<Tip text="Download">
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="download"
						aria-label="Download this file"
						onClick={() => void download(path)}
					/>
				</Tip>
				{readOnly ? null : (
					<Button
						size="sm"
						variant="primary"
						icon="check"
						onClick={() => void save()}
						disabled={saving}
						disabledReason={
							!dirty && !saving
								? "Nothing has changed since it was opened or saved"
								: undefined
						}
						loading={saving}
					>
						{saving ? "Saving…" : "Save"}
					</Button>
				)}
			</div>
			{body}
			{confirmClose ? (
				<DiscardDialog
					name={name}
					onKeep={() => setConfirmClose(false)}
					onDiscard={() => {
						setConfirmClose(false);
						onClose();
					}}
				/>
			) : null}
		</div>
	);
}
