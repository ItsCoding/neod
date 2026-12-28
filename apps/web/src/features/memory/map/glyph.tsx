import type { MapKind, MapNode } from "@neo/shared";
import clsx from "clsx";

/** The shape of a kind, as the graph draws it: for the key and for the rows. */
export function Glyph({
	kind,
	node,
}: {
	kind: MapKind;
	node?: Pick<MapNode, "old" | "replaced" | "wrong" | "doubt">;
}) {
	return (
		<svg
			className={clsx(
				"mm-glyph",
				`is-${kind}`,
				node?.old && "is-old",
				node?.doubt && "is-doubt",
				node?.replaced && (node.wrong ? "is-wrong" : "is-replaced"),
			)}
			viewBox="0 0 16 16"
			aria-hidden="true"
		>
			{kind === "project" ? (
				<>
					<circle cx="8" cy="8" r="4" />
					<circle className="mm-glyph-ring" cx="8" cy="8" r="6.6" />
				</>
			) : kind === "page" ? (
				<rect x="3" y="3" width="10" height="10" rx="2.2" />
			) : kind === "topic" ? (
				<path d="M8 2 14.4 13.4H1.6Z" />
			) : kind === "fact" ? (
				<path d="M8 1.8 14.2 8 8 14.2 1.8 8Z" />
			) : kind === "group" ? (
				<circle className="mm-glyph-ring" cx="8" cy="8" r="6" />
			) : (
				<circle cx="8" cy="8" r="4.6" />
			)}
		</svg>
	);
}
