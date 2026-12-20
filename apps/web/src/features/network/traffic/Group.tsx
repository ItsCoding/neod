import type { ReactNode } from "react";

/** A named group of controls. A div: a fieldset would bring its own border and layout, which `.seg` and the tiles do not want. */
export function Group({
	label,
	className,
	children,
}: {
	label: string;
	className?: string;
	children: ReactNode;
}) {
	return (
		// biome-ignore lint/a11y/useSemanticElements: a div group avoids fieldset's default styling
		<div role="group" aria-label={label} className={className}>
			{children}
		</div>
	);
}
