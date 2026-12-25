import { CaptionPlugin } from "@platejs/caption/react";
import {
	FilePlugin,
	ImagePlugin,
	MediaEmbedPlugin,
	PlaceholderPlugin,
} from "@platejs/media/react";
import { KEYS } from "platejs";
import { guarded } from "@/features/notes/editor/ui/guard";

import { MediaEmbedElement } from "@/features/notes/editor/ui/media-embed-node";
import { FileElement } from "@/features/notes/editor/ui/media-file-node";
import { ImageElement } from "@/features/notes/editor/ui/media-image-node";
import { PlaceholderElement } from "@/features/notes/editor/ui/media-placeholder-node";
import { MediaPreviewDialog } from "@/features/notes/editor/ui/media-preview-dialog";
import { MediaUploadToast } from "@/features/notes/editor/ui/media-upload-toast";

const MAX_FILES = 10;
// The server refuses over NOTES_LIMITS.maxFileBytes (50 MiB) and `uploadProblem` checks that before sending; the plugin only accepts fixed steps.
const maxFileSize = "64MB" as const;
const rule = <T extends typeof KEYS.file | typeof KEYS.img>(mediaType: T) => ({
	maxFileCount: MAX_FILES,
	maxFileSize,
	mediaType,
	minFileCount: 1,
});

export const MediaKit = [
	ImagePlugin.configure({
		options: { disableUploadInsert: true },
		render: { afterEditable: MediaPreviewDialog, node: ImageElement },
	}),
	MediaEmbedPlugin.withComponent(guarded(MediaEmbedElement)),
	FilePlugin.withComponent(guarded(FileElement)),
	PlaceholderPlugin.configure({
		options: {
			disableEmptyPlaceholder: true,
			maxFileCount: MAX_FILES,
			// Pictures become picture blocks; every other type is an attachment (the server decides what it accepts, and
			// serves everything but pictures as a download).
			uploadConfig: {
				audio: rule(KEYS.file),
				blob: rule(KEYS.file),
				image: rule(KEYS.img),
				pdf: rule(KEYS.file),
				text: rule(KEYS.file),
				video: rule(KEYS.file),
			},
		},
		render: { afterEditable: MediaUploadToast, node: PlaceholderElement },
	}),
	CaptionPlugin.configure({
		options: {
			query: { allow: [KEYS.img, KEYS.file, KEYS.mediaEmbed] },
		},
	}),
];
