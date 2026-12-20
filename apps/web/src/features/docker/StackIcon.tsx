import type { Stack } from "@neo/shared";
import { useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Tile } from "@/components/ui/table";

/** What stands for a stack that has no picture: where it comes from. */
export const SOURCE_ICON: Record<Stack["source"], IconName> = {
	inline: "file-text",
	directory: "folder",
	git: "git",
};

// The picture's size is set on the element: the sidebar may draw it before the Docker stylesheet is loaded.
const SIDE = { sm: 16, md: 22, lg: 30 } as const;

/**
 * A stack's picture: the one address the server picked (`stack.icon`), and the glyph when there is none or it does not
 * load. The browser never tries another address.
 */
export function StackIcon({
	stack,
	size = "md",
}: {
	stack: Pick<Stack, "icon" | "source">;
	size?: "sm" | "md" | "lg";
}) {
	const url = stack.icon?.url;
	const [failed, setFailed] = useState<string>();
	if (!url || failed === url)
		return size === "sm" ? (
			<Icon name="layers" />
		) : (
			<Tile icon={SOURCE_ICON[stack.source]} lg={size === "lg"} />
		);
	const picture = (
		<img
			src={url}
			alt=""
			width={SIDE[size]}
			height={SIDE[size]}
			style={{ objectFit: "contain", borderRadius: 4 }}
			onError={() => setFailed(url)}
		/>
	);
	return size === "sm" ? (
		picture
	) : (
		<span className={size === "lg" ? "tile tile-lg" : "tile"}>{picture}</span>
	);
}
