// What the editor lets into a page from the outside. The panel's CSP only lets it frame its own zone (`frame-src
// https://*.<zone>`) and load pictures from its own origin, and the notes app does not widen it. So an embed is an iframe
// only for an https address one label below the panel's parent domain (a neo app); every other address is shown as a
// plain link, and a picture counts only when it is served by this origin.

/** The schemes a link may have (the spec's list): anything else, `javascript:` first, is refused. */
export const LINK_SCHEMES = ["http", "https", "mailto"] as const;

const PANEL_ZONE = (host: string): string | null => {
	if (/^[\d.]+$/.test(host) || host.includes(":")) return null;
	const labels = host.split(".");
	// `neo.lab.example.org` -> `lab.example.org`; a host with fewer than three labels has no zone to share.
	return labels.length >= 3 ? labels.slice(1).join(".") : null;
};

/**
 * The address to put into an iframe, or null when the address must stay a plain link. Allowed: `https://<label>.<zone>`
 * where the zone is the panel's own parent domain, no credentials, not the panel's own host.
 */
export function embedSrc(
	raw: string,
	panelHost: string = window.location.hostname,
): string | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol !== "https:") return null;
	if (url.username !== "" || url.password !== "") return null;
	const host = url.hostname.toLowerCase();
	const zone = PANEL_ZONE(panelHost.toLowerCase());
	if (zone === null || host === panelHost.toLowerCase()) return null;
	if (!host.endsWith(`.${zone}`) || host === zone) return null;
	return url.href;
}

/** Whether a stored file address is served by this origin (`/api/notes/files/<id>`); only those are loaded as pictures. */
export function isOwnFileUrl(raw: string): boolean {
	return /^\/api\/notes\/files\/[a-z0-9]{12}$/.test(raw);
}
