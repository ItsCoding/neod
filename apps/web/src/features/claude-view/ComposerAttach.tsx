import { useCallback, useRef, useState } from "react";
import { AttachButton } from "@/features/terminal/AttachButton";
import {
	PasteError,
	pasteProblem,
	pathWord,
	uploadPasteFile,
} from "@/features/terminal/paste-files";

// Files for the message box: each goes through the terminal's own upload route (`POST /api/terminal/:id/paste`, unchanged), which
// stores it on the machine the session runs on and answers with the path. The path goes into the text as a word, at the cursor,
// and Claude Code reads a plain path as a file to attach. It works for both senders: the path is plain text in the prompt.

export interface AttachHandle {
	/** Uploads the files one after the other; each stored path is handed to `onPath` as it arrives. */
	attach(files: readonly File[]): Promise<void>;
	busy: boolean;
	error: string | null;
}

export function useAttach(input: {
	sessionId: string;
	device: string;
	/** A path as one word with a trailing space, ready to be put in the text. */
	onPath(word: string): void;
}): AttachHandle {
	const { sessionId, device } = input;
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// the latest callback, so a slow upload puts its path where the box is now
	const onPath = useRef(input.onPath);
	onPath.current = input.onPath;
	const running = useRef(false);

	const attach = useCallback(
		async (files: readonly File[]) => {
			if (files.length === 0 || running.current) return;
			setError(null);
			const problem = pasteProblem(files);
			if (problem) {
				setError(problem);
				return;
			}
			running.current = true;
			setBusy(true);
			try {
				for (const file of files) {
					try {
						const stored = await uploadPasteFile({ sessionId, device, file });
						onPath.current(`${pathWord(stored.path)} `);
					} catch (cause) {
						setError(
							cause instanceof PasteError ? cause.message : "The upload failed",
						);
						return;
					}
				}
			} finally {
				running.current = false;
				setBusy(false);
			}
		},
		[sessionId, device],
	);
	return { attach, busy, error };
}

/** The attach button and what went wrong with the last upload. */
export function ComposerAttach({
	sessionId,
	device,
	onPath,
	disabled,
	handle,
}: {
	sessionId: string;
	device: string;
	onPath(word: string): void;
	disabled?: boolean;
	/** The composer's own handle, when it also takes pasted and dropped files; else the button has one of its own. */
	handle?: AttachHandle;
}) {
	const own = useAttach({ sessionId, device, onPath });
	const attached = handle ?? own;
	return (
		<>
			<AttachButton
				iconOnly
				disabled={disabled || attached.busy}
				onFiles={(files) => void attached.attach(files)}
			/>
			{attached.error ? (
				<div className="cv-warn cv-attach-err" role="alert">
					{attached.error}
				</div>
			) : null}
		</>
	);
}
