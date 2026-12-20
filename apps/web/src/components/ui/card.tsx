import clsx from "clsx";
import type { ReactNode } from "react";

export function Card({
	title,
	subtitle,
	actions,
	footer,
	flush,
	interactive,
	href,
	tone,
	className,
	children,
}: {
	title?: ReactNode;
	subtitle?: string;
	actions?: ReactNode;
	footer?: ReactNode;
	/** Body without padding (tables, lists). */
	flush?: boolean;
	interactive?: boolean;
	/** Makes the whole card a link. */
	href?: string;
	tone?: "bad";
	className?: string;
	children?: ReactNode;
}) {
	const cls = clsx(
		"card",
		(interactive || href) && "card-interactive",
		href && "card-link",
		tone && `card-${tone}`,
		className,
	);
	const inner = (
		<>
			{title || actions ? (
				<div className="card-h">
					<div className="min0">
						<div className="card-title">{title}</div>
						{subtitle ? <div className="card-sub">{subtitle}</div> : null}
					</div>
					{actions ? <div className="row g8">{actions}</div> : null}
				</div>
			) : null}
			{children !== undefined ? (
				<div className={clsx("card-b", flush && "flush")}>{children}</div>
			) : null}
			{footer ? <div className="card-f">{footer}</div> : null}
		</>
	);
	return href ? (
		<a className={cls} href={href}>
			{inner}
		</a>
	) : (
		<div className={cls}>{inner}</div>
	);
}
