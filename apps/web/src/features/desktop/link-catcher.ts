import { isPlainClick } from "@/components/shell/nav";

/** Paths that are files or sockets of the server, never pages: a click on them keeps its browser behaviour. */
const SERVER_PREFIXES = ["/download/", "/ws/", "/trpc"];

type ClickLike = {
	button: number;
	metaKey: boolean;
	ctrlKey: boolean;
	shiftKey: boolean;
	altKey: boolean;
	defaultPrevented: boolean;
	target: EventTarget | null;
};

/**
 * The in-app path of a click that would make the browser leave the desktop, or null when the click is none of the
 * link catcher's business (spec 2.3): a plain left click on a same-origin `a[href]` without `target` (other than
 * `_self`) or `download`, no modifier keys, nobody called `preventDefault` before, and not a server path.
 * `origin` is the page's origin; an absolute URL of that origin counts as a path.
 */
export function linkClickTarget(
	event: ClickLike,
	origin: string,
	within?: Element,
): string | null {
	if (event.defaultPrevented || !isPlainClick(event)) return null;
	const target = event.target;
	if (!(target instanceof Element)) return null;
	const anchor = target.closest("a[href]");
	if (!anchor || (within && !within.contains(anchor))) return null;
	const attr = anchor.getAttribute("href");
	if (!attr || anchor.hasAttribute("download")) return null;
	const frame = anchor.getAttribute("target");
	if (frame && frame !== "_self") return null;
	let url: URL;
	try {
		url = new URL(attr, origin);
	} catch {
		return null;
	}
	if (url.origin !== origin) return null;
	// `//host/path` is another origin: the URL parser already said so; a bare `#` is a fragment of this page.
	if (attr.startsWith("#")) return null;
	const path = url.pathname;
	if (SERVER_PREFIXES.some((prefix) => path.startsWith(prefix))) return null;
	return `${path}${url.search}${url.hash}`;
}
