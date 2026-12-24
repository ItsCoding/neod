import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";

export function Empty({
	icon = "layers",
	title = "Nothing here",
	text,
	actions,
	children,
}: {
	icon?: IconName;
	title?: string;
	text?: string;
	actions?: ReactNode;
	/** More than one line of text: paragraphs under the title, before the actions. */
	children?: ReactNode;
}) {
	return (
		<div className="empty">
			<div className="empty-ic">
				<Icon name={icon} />
			</div>
			<h3>{title}</h3>
			{text ? <p>{text}</p> : null}
			{children}
			{actions ? <div className="acts">{actions}</div> : null}
		</div>
	);
}

/** The small empty state (design rule 7): one line inside a card or section, with the next step as an optional action. */
export function EmptyLine({
	children,
	action,
}: {
	children: ReactNode;
	action?: ReactNode;
}) {
	return (
		<p className="empty-line">
			<span>{children}</span>
			{action}
		</p>
	);
}

/** What a screen reader hears while a skeleton shows (every skeleton is `aria-hidden`). */
const LoadingStatus = () => (
	<span role="status" className="sr-only">
		Loading…
	</span>
);

/** Shimmer placeholder: text lines, a block or list rows. Announces "Loading…" to screen readers. */
export function Skeleton({
	lines = 3,
	kind = "text",
}: {
	lines?: number;
	kind?: "text" | "block" | "rows";
}) {
	if (kind === "block") {
		return (
			<>
				<LoadingStatus />
				<span className="skel skel-block" aria-hidden="true" />
			</>
		);
	}
	if (kind === "rows") {
		return (
			<>
				<LoadingStatus />
				<div className="card" aria-hidden="true">
					{Array.from({ length: lines }, (_, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
						<div className="lrow" key={i}>
							<span
								className="skel skel-circle"
								style={{ width: 34, height: 34 }}
							/>
							<div className="grow">
								<span className="skel" style={{ width: "40%" }} />
								<span
									className="skel"
									style={{ width: "24%", marginTop: 8, height: 9 }}
								/>
							</div>
						</div>
					))}
				</div>
			</>
		);
	}
	return (
		<>
			<LoadingStatus />
			{Array.from({ length: lines }, (_, i) => (
				<span
					// biome-ignore lint/suspicious/noArrayIndexKey: static placeholder lines
					key={i}
					className="skel skel-line"
					aria-hidden="true"
					style={{ width: i === lines - 1 ? "60%" : "100%" }}
				/>
			))}
		</>
	);
}
