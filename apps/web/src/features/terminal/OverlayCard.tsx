import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";

/** The two things that lie over a terminal: a card when it cannot be used, a banner when it can. */
type Tone = "bad" | "warn" | "info";

export function Card({
	icon,
	tone,
	title,
	children,
	actions,
}: {
	icon: IconName;
	tone: Tone;
	title: string;
	children: ReactNode;
	actions?: ReactNode;
}) {
	return (
		<div className="trm-scrim">
			<div
				className={`trm-card is-${tone}`}
				role="alertdialog"
				aria-label={title}
			>
				<span className="trm-card-ic">
					<Icon name={icon} size="lg" />
				</span>
				<h3>{title}</h3>
				<p>{children}</p>
				{actions ? <div className="trm-card-b">{actions}</div> : null}
			</div>
		</div>
	);
}

export function Banner({
	icon,
	tone,
	title,
	children,
	actions,
}: {
	icon: IconName;
	tone: Tone;
	title: string;
	children: ReactNode;
	actions?: ReactNode;
}) {
	return (
		<div className={`trm-banner is-${tone}`} role="status">
			<Icon name={icon} size="sm" />
			<div className="trm-banner-t">
				<b>{title}</b>
				<span>{children}</span>
			</div>
			{actions}
		</div>
	);
}
