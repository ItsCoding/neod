import type { WindowContentProps } from "./registry";
import { WindowRouterHost } from "./WindowRouterHost";

/** The content of every page app (Overview, Machines, Docker, Terminal, Settings): a window router at the window's href. */
export default function RouterWindow({ id, href }: WindowContentProps) {
	if (!href) return <p className="muted wm-gone">This window has no page.</p>;
	return <WindowRouterHost id={id} href={href} />;
}
