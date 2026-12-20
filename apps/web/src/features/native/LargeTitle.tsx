import { type RefObject, useEffect, useState } from "react";

/**
 * Whether the large title has scrolled out of the scroll container (the navigation bar then shows the title itself).
 * Without IntersectionObserver the large title counts as visible.
 */
export function useLargeTitleScrolledAway(
	ref: RefObject<HTMLElement | null>,
	enabled: boolean,
): boolean {
	const [away, setAway] = useState(false);
	useEffect(() => {
		const el = ref.current;
		if (!enabled || !el || typeof IntersectionObserver === "undefined") {
			setAway(false);
			return;
		}
		const observer = new IntersectionObserver((entries) => {
			const last = entries.at(-1);
			if (last) setAway(!last.isIntersecting);
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, [ref, enabled]);
	return away;
}

/** The big title of a root screen, with the line the desktop shows under its title. */
export function LargeTitle({
	title,
	subtitle,
	titleRef,
}: {
	title: string;
	subtitle?: string | undefined;
	titleRef: RefObject<HTMLDivElement | null>;
}) {
	return (
		<div className="nx-large" ref={titleRef}>
			<h1>{title}</h1>
			{subtitle ? <p>{subtitle}</p> : null}
		</div>
	);
}
