import { FOLDER_MAX_FILES, TEXT_MAX_BYTES } from "@neo/shared";
import clsx from "clsx";
import { type DragEvent, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/fields";
import { useAppHost } from "@/features/native/app-host";
import { formatBytes } from "@/lib/format";
import { usePhoneDevice } from "@/lib/hooks";
import { coverUp } from "@/lib/signed-out";
import { useKeepMounted } from "@/lib/window";
import { pasteStamp } from "./paste-stamp";
import type { UploadSource } from "./upload-client";

/** What a drop or a choice of files brings: loose files, and folders with the relative path of each file in them. */
export interface Dropped {
	files: File[];
	folders: { name: string; files: { path: string; file: File }[] }[];
}

// The two parts of the File System Access entries that the drop uses (`webkitGetAsEntry`).
interface FsEntry {
	isFile: boolean;
	isDirectory: boolean;
	name: string;
	file?: (done: (file: File) => void, fail: (error: unknown) => void) => void;
	createReader?: () => {
		readEntries: (
			done: (entries: FsEntry[]) => void,
			fail: (error: unknown) => void,
		) => void;
	};
}

/** A folder with more files than the server takes in one upload is refused as a whole: a part of it would look like all of it. */
export class FolderTooLargeError extends Error {
	constructor(readonly folder: string) {
		super(
			`The folder ${folder} has more than ${FOLDER_MAX_FILES.toLocaleString("en-US")} files. Zip it first, or send its subfolders one by one.`,
		);
		this.name = "FolderTooLargeError";
	}
}

async function readDirectory(
	dir: FsEntry,
	prefix: string,
	out: { path: string; file: File }[],
	top: string,
): Promise<void> {
	const reader = dir.createReader?.();
	if (!reader) return;
	// `readEntries` hands out the entries in batches; an empty batch is the end.
	for (;;) {
		const batch = await new Promise<FsEntry[]>((done, fail) =>
			reader.readEntries(done, fail),
		);
		if (batch.length === 0) return;
		for (const entry of batch) {
			if (entry.isFile && out.length >= FOLDER_MAX_FILES) {
				throw new FolderTooLargeError(top);
			}
			if (entry.isFile && entry.file) {
				const file = await new Promise<File>((done, fail) =>
					entry.file?.(done, fail),
				);
				out.push({ path: `${prefix}${entry.name}`, file });
			} else if (entry.isDirectory) {
				await readDirectory(entry, `${prefix}${entry.name}/`, out, top);
			}
		}
	}
}

/** The files and folders of a drop. The entries must be taken before the first `await`: the list is emptied when the event ends. */
export async function readDropped(data: DataTransfer): Promise<Dropped> {
	const entries: (FsEntry | null)[] = Array.from(data.items ?? [])
		.filter((item) => item.kind === "file")
		.map(
			(item) =>
				(
					item as DataTransferItem & {
						webkitGetAsEntry?: () => FsEntry | null;
					}
				).webkitGetAsEntry?.() ?? null,
		);
	const loose = Array.from(data.files ?? []);
	const result: Dropped = { files: [], folders: [] };
	if (entries.length === 0 || entries.every((e) => e === null)) {
		result.files = loose;
		return result;
	}
	for (const entry of entries) {
		if (!entry) continue;
		if (entry.isDirectory) {
			const files: { path: string; file: File }[] = [];
			await readDirectory(entry, "", files, entry.name);
			if (files.length > 0) result.folders.push({ name: entry.name, files });
		} else if (entry.isFile && entry.file) {
			result.files.push(
				await new Promise<File>((done, fail) => entry.file?.(done, fail)),
			);
		}
	}
	return result;
}

/** A folder chosen with the folder picker: its files carry `webkitRelativePath` (`folder/a/b.txt`). */
export function folderFromPicker(
	files: File[],
): Dropped["folders"][number] | null {
	const first = files[0] as
		| (File & { webkitRelativePath?: string })
		| undefined;
	const name = first?.webkitRelativePath?.split("/")[0];
	if (!first || !name) return null;
	if (files.length > FOLDER_MAX_FILES) throw new FolderTooLargeError(name);
	return {
		name,
		files: files.map((file) => ({
			path: (
				(file as File & { webkitRelativePath?: string }).webkitRelativePath ??
				file.name
			)
				.split("/")
				.slice(1)
				.join("/"),
			file,
		})),
	};
}

const EXTENSIONS: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/heic": "heic",
	"image/heif": "heif",
	"image/avif": "avif",
};

/** What a paste of a picture is called: the clipboard's own name is always "image.png". */
export function pastedName(file: File, now = new Date()): string {
	if (file.name && file.name !== "image.png") return file.name;
	const ext = EXTENSIONS[file.type] ?? "png";
	return `Pasted image ${pasteStamp(now)}.${ext}`;
}

/** The sources a list of loose files makes: pictures that were pasted go as `image`, anything else as `file`. */
export function sourcesOf(dropped: Dropped, pasted = false): UploadSource[] {
	return [
		...dropped.files.map<UploadSource>((file) => ({
			kind: pasted && file.type.startsWith("image/") ? "image" : "file",
			name: pasted ? pastedName(file) : file.name,
			blob: file,
		})),
		...dropped.folders.map<UploadSource>((folder) => ({
			kind: "folder",
			name: folder.name,
			files: folder.files,
		})),
	];
}

const EDITABLE = "input, textarea, select, [contenteditable='true']";

/**
 * Pasting on the page: text becomes a text item, pictures and files are uploaded. A paste into a field (the search box) is left
 * alone. Used while the history is on screen.
 */
export function usePasteToDrop(handlers: {
	onText: (text: string) => void;
	onFiles: (files: File[]) => void;
}) {
	const latest = useRef(handlers);
	latest.current = handlers;
	useEffect(() => {
		const onPaste = (event: ClipboardEvent) => {
			// Nothing is taken in while the sign-in covers the desktop.
			if (coverUp()) return;
			const target = event.target as Element | null;
			if (target?.closest?.(EDITABLE)) return;
			const files = Array.from(event.clipboardData?.files ?? []);
			if (files.length > 0) {
				event.preventDefault();
				latest.current.onFiles(files);
				return;
			}
			const text = event.clipboardData?.getData("text/plain") ?? "";
			if (text.trim() !== "") {
				event.preventDefault();
				latest.current.onText(text);
			}
		};
		document.addEventListener("paste", onPaste);
		return () => document.removeEventListener("paste", onPaste);
	}, []);
}

/**
 * The place to put things: a box to drop files and folders on, buttons to choose them (a phone has no drag), and a field for
 * a text. Pasting works anywhere on the page.
 */
export function DropZone({
	onDropped,
	onError,
	onText,
	busy,
	start,
	room,
}: {
	onDropped: (dropped: Dropped) => void;
	/** Something was refused before it was sent (a folder with too many files). */
	onError?: (message: string) => void;
	onText: (text: string) => Promise<unknown> | undefined;
	busy?: boolean;
	/** The box of Drop's own page: its text field takes the box's place and goes on to "Who is it for?". */
	start?: boolean;
	/** The box under a room's list: its text field is always there, with "Send". */
	room?: boolean;
}) {
	const [over, setOver] = useState(false);
	const [writing, setWriting] = useState(false);
	const [text, setText] = useState("");
	// typed text lives here only, whether the field is shown or not
	useKeepMounted(text.trim() !== "");
	const filesInput = useRef<HTMLInputElement>(null);
	const folderInput = useRef<HTMLInputElement>(null);
	const textArea = useRef<HTMLTextAreaElement>(null);
	// A phone has nothing to drop on: its copy names the buttons (touch copy, P-102).
	const phoneApp = useAppHost()?.kind === "phone";
	const phoneDevice = usePhoneDevice();
	const touch = phoneApp || phoneDevice;

	// "Add text" opens the field with the cursor in it (P-11).
	useEffect(() => {
		if (writing) textArea.current?.focus();
	}, [writing]);

	const drop = (event: DragEvent<HTMLElement>) => {
		event.preventDefault();
		setOver(false);
		// The entries are taken now; reading them goes on after the event.
		void readDropped(event.dataTransfer).then(onDropped, (error: unknown) =>
			onError?.(
				error instanceof Error ? error.message : "That could not be read",
			),
		);
	};

	const addText = async () => {
		if (text.trim() === "" || busy) return;
		// false: it was not taken (the caller said why), and what was typed stays
		if ((await onText(text)) === false) return;
		setText("");
		setWriting(false);
	};

	return (
		<section
			className={clsx("drp-zone", room && "dr-zone-room", over && "is-over")}
			aria-label={room ? "Add to the room" : "Add to Drop"}
			onDragOver={(event) => {
				event.preventDefault();
				setOver(true);
			}}
			onDragLeave={() => setOver(false)}
			onDrop={drop}
		>
			{room || (start && writing) ? null : (
				<>
					<Icon name="upload" size="lg" />
					<p className="drp-zone-text">
						{start && touch
							? "What do you want to send?"
							: touch
								? "Tap Add files, Add folder or Add text. Pasting works too."
								: "Drop files or folders here, or paste text and pictures."}
					</p>
				</>
			)}
			{room ? (
				<Textarea
					ref={textArea}
					aria-label="Text or a link"
					placeholder="Text or a link"
					value={text}
					rows={2}
					spellCheck
					onChange={(event) => setText(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
							event.preventDefault();
							void addText();
						}
					}}
				/>
			) : null}
			<div className="drp-zone-actions" hidden={start && writing}>
				<Button
					variant={start ? "primary" : undefined}
					icon="file-text"
					onClick={() => filesInput.current?.click()}
				>
					Add files
				</Button>
				<Button icon="folder" onClick={() => folderInput.current?.click()}>
					Add folder
				</Button>
				{room ? (
					<Button
						variant="primary"
						icon="send"
						loading={busy}
						disabledReason={
							text.trim() === "" ? "Type or paste some text first." : undefined
						}
						onClick={() => void addText()}
					>
						Send
					</Button>
				) : (
					<Button
						icon="clipboard"
						aria-expanded={writing}
						onClick={() => setWriting((w) => !w)}
					>
						Add text
					</Button>
				)}
			</div>
			<input
				ref={filesInput}
				type="file"
				multiple
				hidden
				aria-label="Choose files"
				onChange={(event) => {
					const files = Array.from(event.target.files ?? []);
					event.target.value = "";
					if (files.length > 0) onDropped({ files, folders: [] });
				}}
			/>
			<input
				ref={(node) => {
					folderInput.current = node;
					node?.setAttribute("webkitdirectory", "");
				}}
				type="file"
				hidden
				aria-label="Choose a folder"
				onChange={(event) => {
					const files = Array.from(event.target.files ?? []);
					event.target.value = "";
					try {
						const folder = folderFromPicker(files);
						if (folder) onDropped({ files: [], folders: [folder] });
					} catch (error) {
						onError?.(
							error instanceof Error ? error.message : "That could not be read",
						);
					}
				}}
			/>
			{writing ? (
				<form
					className="drp-text"
					onSubmit={(event) => {
						event.preventDefault();
						void addText();
					}}
				>
					{start ? (
						<label className="drp-text-label" htmlFor="drop-text">
							Text or a link
						</label>
					) : null}
					<Textarea
						ref={textArea}
						id="drop-text"
						aria-label={start ? undefined : "Text to add"}
						placeholder={`Type or paste text. Up to ${formatBytes(TEXT_MAX_BYTES)}.`}
						value={text}
						rows={3}
						spellCheck
						onChange={(event) => setText(event.target.value)}
						onKeyDown={(event) => {
							// Cmd+Enter on a Mac, Ctrl+Enter elsewhere
							if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
								event.preventDefault();
								void addText();
							}
						}}
					/>
					<div className="drp-text-end">
						{start ? (
							<Button
								variant="ghost"
								onClick={() => {
									setText("");
									setWriting(false);
								}}
							>
								Cancel
							</Button>
						) : null}
						<Button
							type="submit"
							variant="primary"
							loading={busy}
							disabledReason={
								text.trim() === ""
									? "Type or paste some text first."
									: undefined
							}
						>
							{start ? "Continue" : "Add"}
						</Button>
					</div>
				</form>
			) : null}
		</section>
	);
}
