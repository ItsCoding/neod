/**
 * Copying text of a note with its pictures: what one copy holds, and what a terminal takes out of it again when it is
 * pasted. The pictures travel as `data:` addresses in the formatted text, each marked with the line of the plain text it
 * stands for.
 */
export const NOTE_COPY = {
	MAX_IMAGES: 10,
	MAX_BYTES: 20 * 1024 * 1024,
	/** The attribute of a picture in the copied HTML: the index (from 0) of its line in the plain text. */
	LINE_ATTRIBUTE: "data-neo-image-line",
} as const;
