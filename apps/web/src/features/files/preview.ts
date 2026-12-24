import { type FileEntry, previewKindOf } from "@neo/shared";
import { isFolder, isRegular, joinPath } from "./paths";

/** An iPhone, iPod or iPad. An iPad says it is a Macintosh; it is the one with a touch screen. */
export function isIOS(ua: string, maxTouchPoints: number): boolean {
	return (
		/iPhone|iPad|iPod/.test(ua) ||
		(ua.includes("Macintosh") && maxTouchPoints > 1)
	);
}

/**
 * The files of a folder that Previous and Next go through, in the order given. PDFs are not among them: they do not show
 * in the dialog.
 */
export function previewSiblings(dir: string, entries: FileEntry[]): string[] {
	return entries
		.filter((entry) => {
			const kind = previewKindOf(entry.name);
			return (
				kind !== null && kind !== "pdf" && isRegular(entry) && !isFolder(entry)
			);
		})
		.map((entry) => joinPath(dir, entry.name));
}

/**
 * Opens a new tab now (inside the click), so it is not taken for a pop-up; the address follows when it is known. Null where
 * the browser gives none.
 */
export function reserveTab(): Window | null {
	try {
		const tab = window.open("about:blank", "_blank");
		// What loads in it must have no handle on neo's page.
		if (tab) tab.opener = null;
		return tab;
	} catch {
		return null;
	}
}

/** Opens `href` in a new tab. Not `noreferrer`: the server's gate needs the referrer of a plain link. */
export function openInTab(href: string): void {
	const link = document.createElement("a");
	link.href = href;
	link.target = "_blank";
	link.rel = "noopener";
	document.body.appendChild(link);
	link.click();
	link.remove();
}
