import type { ReactNode } from "react";

/** One tile of the stats row above a Docker list. */
export function Stat({
	k,
	v,
	sub,
	tone,
}: {
	k: string;
	v: ReactNode;
	sub: string;
	tone?: "warn" | "info";
}) {
	return (
		<div className={`dkr-stat${tone ? ` is-${tone}` : ""}`}>
			<span>{k}</span>
			<b>{v}</b>
			<em>{sub}</em>
		</div>
	);
}
