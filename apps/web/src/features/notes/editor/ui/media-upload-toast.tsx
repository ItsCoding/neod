// Turns the placeholder plugin's own refusals (too many files, too large, wrong type) into a message. Based on the Plate
// playground template (MIT, see THIRD-PARTY-NOTICES.md); the toast library is replaced by the app's `notify`.
import { PlaceholderPlugin, UploadErrorCode } from "@platejs/media/react";
import { usePluginOption } from "platejs/react";
import * as React from "react";
import { useNoteEditorEnv } from "@/features/notes/editor/context";

export function MediaUploadToast() {
	useUploadErrorToast();
	return null;
}

const names = (files: { name: string }[]) =>
	files.map((f) => f.name).join(", ");

const useUploadErrorToast = () => {
	const uploadError = usePluginOption(PlaceholderPlugin, "error");
	const { notify } = useNoteEditorEnv();

	React.useEffect(() => {
		if (!uploadError) return;
		const { code, data } = uploadError;
		switch (code) {
			case UploadErrorCode.INVALID_FILE_SIZE:
			case UploadErrorCode.TOO_LARGE:
				notify(`${names(data.files)} is too large`, "error");
				break;
			case UploadErrorCode.INVALID_FILE_TYPE:
				notify(`${names(data.files)} has a type that is not accepted`, "error");
				break;
			case UploadErrorCode.TOO_MANY_FILES:
				notify(
					`At most ${data.maxFileCount} files can be added at a time`,
					"error",
				);
				break;
			case UploadErrorCode.TOO_LESS_FILES:
				notify("Choose at least one file", "error");
				break;
		}
	}, [uploadError, notify]);
};
