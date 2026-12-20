import type { ReactNode } from "react";

/**
 * Wraps content that stays on screen while it is read again (kept previous data, a range switch): while `active` the content
 * is dimmed and a thin bar runs along its top edge (design rule 4). Pass `isPlaceholderData || isFetching`.
 * Screen readers get `aria-busy` only: a poll would otherwise announce itself every few seconds.
 */
export function Refreshing({
	active,
	children,
}: {
	active: boolean;
	children: ReactNode;
}) {
	return (
		<div className="refreshing" data-active={active || undefined}>
			{active ? <span className="refreshing-bar" aria-hidden="true" /> : null}
			<div className="refreshing-body" aria-busy={active || undefined}>
				{children}
			</div>
		</div>
	);
}
