/** `5.0 MB`, or `812.3 KB` below a megabyte (one decimal). */
export function sizeText(bytes: number): string {
	return bytes >= 1024 * 1024
		? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
		: `${(bytes / 1024).toFixed(1)} KB`;
}
