import { useState } from "react";
import { Icon, type IconName, type IconSize } from "@/components/icons";

/**
 * An app's icon (milestone AI): the app's own picture when the server has one (`url` is the panel's own origin,
 * `/api/desktop/icon/<routeId>?v=...`, so the panel's CSP and privacy stay as they are), and the built-in glyph `name` when
 * there is none or the picture does not load. The picture is decorative (the label next to it names the app), has a fixed
 * box (no layout shift whether it has loaded, failed or not), and sits on a plain tile (`.ai-img`, see desktop.css) so a
 * transparent or dark-on-dark logo stays visible in both themes.
 *
 * A failure is remembered per URL: when the list gives a new URL (the app's icon changed, or it only now has one) the
 * picture is tried again.
 */
export function AppIcon({
	name,
	url,
	size,
	bare,
}: {
	name: IconName;
	url?: string | undefined;
	size?: IconSize;
	/** No glyph when there is no picture (the window title bar, which never had an icon). */
	bare?: boolean;
}) {
	const [failed, setFailed] = useState<string | null>(null);
	if (url === undefined || url === failed)
		return bare ? null : <Icon name={name} size={size} />;
	return (
		<img
			className="ai-img"
			src={url}
			alt=""
			width={64}
			height={64}
			loading="lazy"
			decoding="async"
			draggable={false}
			onError={() => setFailed(url)}
		/>
	);
}
