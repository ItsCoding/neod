import { Fragment } from "react";
import { NavLink } from "@/components/shell/nav";
import { place } from "@/lib/words";

/** The places a plain sentence may name with "›" (design rule 8: a reference to another place is a link), and where each one is. */
const PLACES: { text: string; href: string }[] = [
	{ text: place("Disk", "NAS shares"), href: "/disk/nas" },
];

const PATTERN = new RegExp(
	`(${PLACES.map((p) => p.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
);

/** A sentence from a fixed list or from the server, with the places it names turned into links. Other text stays as it is. */
export function PlaceLinks({ text }: { text: string }) {
	// A piece is keyed by where it starts in the sentence.
	let start = 0;
	const pieces = text.split(PATTERN).map((part) => {
		const piece = { part, start };
		start += part.length;
		return piece;
	});
	return (
		<>
			{pieces.map(({ part, start: key }) => {
				const found = PLACES.find((p) => p.text === part);
				return found ? (
					<NavLink key={key} href={found.href}>
						{part}
					</NavLink>
				) : (
					<Fragment key={key}>{part}</Fragment>
				);
			})}
		</>
	);
}
