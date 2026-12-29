/** Saves text as a file in the browser. */
export function downloadText(
	filename: string,
	text: string,
	type = "text/plain",
) {
	const url = URL.createObjectURL(new Blob([text], { type }));
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1500);
}
