import { useEffect, useReducer, useRef } from "react";
import { Icon } from "@/components/icons";
import { useAssistantApi } from "./api";
import {
	ACCEPT,
	ATTACH,
	type AttachLimits,
	afterFit,
	attachmentHref,
	type Filed,
	isPicture,
	planFiles,
	shrinkPicture,
	sizeText,
	type Waiting,
	type WaitingAction,
	waitingReducer,
} from "./attach";
import { Glyph } from "./icons";

const NO_CHAT = "The chat could not be created.";

/** The composer's attach button: it opens the file picker, which takes several files of the types the Assistant reads. */
export function AttachButton({ onFiles }: { onFiles(files: File[]): void }) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<>
			<button
				type="button"
				className="asst-ib"
				aria-label="Attach an image or file"
				title="Attach an image or file"
				onClick={() => input.current?.click()}
			>
				<Glyph name="paperclip" />
			</button>
			<input
				ref={input}
				type="file"
				multiple
				accept={ACCEPT}
				hidden
				tabIndex={-1}
				onChange={(event) => {
					const picked = Array.from(event.target.files ?? []);
					// Cleared, so that the same file can be picked again.
					event.target.value = "";
					if (picked.length > 0) onFiles(picked);
				}}
			/>
		</>
	);
}

/** The files waiting for a send, as a row of chips above the box. A file that is uploading has no remove button yet. */
export function WaitingFiles({
	list,
	onRemove,
}: {
	list: Waiting[];
	onRemove(key: string): void;
}) {
	if (list.length === 0) return null;
	return (
		<div className="asst-box-a">
			{list.map((item) => (
				<span
					key={item.key}
					className={`asst-att${item.state === "failed" ? " is-bad" : ""}`}
				>
					{item.state === "uploaded" && item.preview ? (
						<img src={item.preview} alt="" className="asst-att-pic" />
					) : (
						<Glyph name="file" size="sm" />
					)}
					<span>{item.name}</span>
					{item.state === "uploading" ? (
						<span className="dim">Uploading</span>
					) : null}
					{item.state === "uploaded" ? (
						<span className="dim">{sizeText(item.bytes)}</span>
					) : null}
					{item.state === "failed" ? (
						<span className="asst-att-bad" role="alert">
							{item.problem}
						</span>
					) : null}
					{item.state !== "uploading" ? (
						<button
							type="button"
							aria-label={`Remove ${item.name}`}
							onClick={() => onRemove(item.key)}
						>
							<Icon name="x" size="xs" />
						</button>
					) : null}
				</span>
			))}
		</div>
	);
}

/** A sent message's files: a picture is a thumbnail that opens in a new tab; any other file is a chip that downloads it. */
export function SentFiles({ files }: { files: Filed[] }) {
	return (
		<div className="asst-atts">
			{files.map((file) => {
				const href = attachmentHref(file.id);
				// No address for an id that is not a UUID: the file is shown as text only.
				if (!href) {
					return (
						<span key={file.id} className="asst-att">
							<Glyph name="file" size="sm" />
							<span>{file.name}</span>
						</span>
					);
				}
				if (isPicture(file.kind)) {
					return (
						<a
							key={file.id}
							className="asst-pic"
							href={href}
							target="_blank"
							rel="noopener noreferrer"
						>
							<img src={href} alt={file.name} />
						</a>
					);
				}
				return (
					<a key={file.id} className="asst-att" href={href} download>
						<Glyph name="file" size="sm" />
						<span>{file.name}</span>
						<span className="dim">{sizeText(file.bytes)}</span>
					</a>
				);
			})}
		</div>
	);
}

/**
 * The composer's waiting files. Each file is checked (count, size) and then uploaded at once, into the chat `ensureChat`
 * gives (the first upload makes the chat, once, as the first send does). A refused file stays on the list with the server's
 * own sentence. `take` gives the list to a send; `restore` puts it back when the send was refused.
 */
export function useWaitingFiles(
	ensureChat: () => Promise<string>,
	notice: (text: string) => void,
	/** The server's limits (`assistant.config`). */
	limits: AttachLimits = ATTACH,
) {
	const api = useAssistantApi();
	const [list, dispatch] = useReducer(
		(
			current: Waiting[],
			action: WaitingAction | { type: "restore"; taken: Waiting[] },
		) =>
			action.type === "restore"
				? [...action.taken, ...current]
				: waitingReducer(current, action),
		[],
	);
	const keys = useRef(0);
	const listRef = useRef(list);
	listRef.current = list;
	const previews = useRef(new Set<string>());

	useEffect(() => {
		const urls = previews.current;
		return () => {
			for (const url of urls) URL.revokeObjectURL(url);
		};
	}, []);

	async function upload(key: string, file: File) {
		let chatId: string;
		try {
			chatId = await ensureChat();
		} catch {
			dispatch({ type: "failed", key, problem: NO_CHAT });
			return;
		}
		const blob = await shrinkPicture(file, limits);
		const tooBig = afterFit(file.name, blob, limits);
		if (tooBig) {
			dispatch({ type: "failed", key, problem: tooBig });
			return;
		}
		const result = await api.upload(chatId, blob, file.name);
		if (result.ok) {
			let preview: string | undefined;
			if (
				isPicture(result.file.kind) &&
				typeof URL.createObjectURL === "function"
			) {
				preview = URL.createObjectURL(blob);
				previews.current.add(preview);
			}
			dispatch({ type: "uploaded", key, file: result.file, preview });
		} else {
			dispatch({ type: "failed", key, problem: result.problem });
		}
	}

	/** Files picked, pasted or dropped. Past the limit, the first ones that fit are taken and the owner is told why. */
	function add(picked: File[]) {
		const plan = planFiles(listRef.current.length, picked, limits);
		if (plan.notice) notice(plan.notice);
		const items = [
			...plan.take.map((file) => ({
				key: `file-${++keys.current}`,
				name: file.name,
				bytes: file.size,
				file,
			})),
		];
		if (items.length > 0) {
			dispatch({
				type: "added",
				items: items.map(({ key, name, bytes }) => ({ key, name, bytes })),
			});
			for (const item of items) void upload(item.key, item.file);
		}
		// A file refused by size is on the list as failed, with the sentence, so the owner sees which one and why.
		for (const refused of plan.refused) {
			const key = `file-${++keys.current}`;
			dispatch({
				type: "added",
				items: [{ key, name: refused.name, bytes: 0 }],
			});
			dispatch({ type: "failed", key, problem: refused.reason });
		}
	}

	/** A waiting file is taken off the list; an uploaded one is deleted on the server. */
	function remove(key: string) {
		const item = listRef.current.find((known) => known.key === key);
		if (item?.state === "uploaded") {
			void api.removeAttachment(item.file.id).catch(() => undefined);
			if (item.preview) URL.revokeObjectURL(item.preview);
		}
		dispatch({ type: "removed", key });
	}

	return {
		list,
		add,
		remove,
		/** The list as it was, which a send takes; the list is empty after it. */
		take(): Waiting[] {
			const taken = listRef.current;
			dispatch({ type: "cleared" });
			return taken;
		},
		/** Puts a taken list back in front of what was picked since. */
		restore(taken: Waiting[]) {
			dispatch({ type: "restore", taken });
		},
		clear: () => dispatch({ type: "cleared" }),
	};
}
