import type { ReactNode } from "react";

/** One card of the settings, named for what it is about. */
export const Group = ({
	title,
	action,
	children,
}: {
	title: string;
	action?: ReactNode;
	children: ReactNode;
}) => (
	<section className="card" aria-label={title}>
		<div className="card-h">
			<h2 className="card-title">{title}</h2>
			{action}
		</div>
		<div className="card-b">{children}</div>
	</section>
);
