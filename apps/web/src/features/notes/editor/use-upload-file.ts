import { useCallback, useEffect, useRef, useState } from "react";
import { useKeepMounted } from "@/lib/window";
import { useNoteEditorEnv } from "./context";
import { type UploadError, uploadNoteFile } from "./upload";

export type UploadedFile = {
	name: string;
	url: string;
	size: number;
	mime: string;
};

/** Uploads one file of the open note at a time and reports its progress. Replaces the template's uploadthing hook. */
export function useUploadFile({
	onUploadComplete,
	onUploadError,
}: {
	onUploadComplete?: (file: UploadedFile) => void;
	onUploadError?: (error: UploadError) => void;
} = {}) {
	const { noteId, notify } = useNoteEditorEnv();
	const [uploadedFile, setUploadedFile] = useState<UploadedFile>();
	const [uploadingFile, setUploadingFile] = useState<File>();
	const [progress, setProgress] = useState(0);
	const [isUploading, setIsUploading] = useState(false);
	const abort = useRef<AbortController | null>(null);

	useKeepMounted(isUploading);

	// A removed placeholder (or a closed note) must not keep an upload running.
	useEffect(() => () => abort.current?.abort(), []);

	const uploadFile = useCallback(
		async (file: File) => {
			if (!noteId) {
				notify("Open a note before adding files", "error");
				return undefined;
			}
			const controller = new AbortController();
			abort.current = controller;
			setIsUploading(true);
			setUploadingFile(file);
			setProgress(0);
			try {
				const info = await uploadNoteFile(noteId, file, {
					onProgress: setProgress,
					signal: controller.signal,
				});
				const done = {
					name: info.name,
					url: info.url,
					size: info.size,
					mime: info.mime,
				};
				setUploadedFile(done);
				onUploadComplete?.(done);
				return done;
			} catch (error) {
				if (controller.signal.aborted) return undefined;
				const failure = error as UploadError;
				notify(failure.message, "error");
				onUploadError?.(failure);
				return undefined;
			} finally {
				setProgress(0);
				setIsUploading(false);
				setUploadingFile(undefined);
			}
		},
		[noteId, notify, onUploadComplete, onUploadError],
	);

	return { isUploading, progress, uploadedFile, uploadFile, uploadingFile };
}
