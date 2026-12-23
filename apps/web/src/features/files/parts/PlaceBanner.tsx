import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";

/** Above the files of a place that is not this server: its name and address, and the ways on from there. */
export function PlaceBanner({
	label,
	name,
	badge,
	address,
	children,
}: {
	/** What a screen reader calls the banner. */
	label: string;
	name: string;
	/** The kind of place, beside the name. */
	badge: string;
	/** Where the place is on the network, when known. */
	address?: string;
	/** The buttons, at the end. */
	children?: ReactNode;
}) {
	return (
		<section className="fb-remote" aria-label={label}>
			<Icon name="monitor" size="sm" className="fb-remote-ico" />
			<b className="fb-remote-name">{name}</b>
			<Badge kind="info">{badge}</Badge>
			{address ? <span className="fb-remote-addr">{address}</span> : null}
			<span className="grow" />
			{children}
		</section>
	);
}
