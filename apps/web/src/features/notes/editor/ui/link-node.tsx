import { getLinkAttributes } from "@platejs/link";
import type { TLinkElement } from "platejs";
import type { PlateElementProps } from "platejs/react";
import { PlateElement } from "platejs/react";

/**
 * A link. `getLinkAttributes` sanitises the address against the plugin's `allowedSchemes` (http, https, mailto), so a
 * `javascript:` address that arrived through paste or from another device renders without an `href`.
 */
export function LinkElement(props: PlateElementProps<TLinkElement>) {
	return (
		<PlateElement
			{...props}
			as="a"
			attributes={{
				...props.attributes,
				...getLinkAttributes(props.editor, props.element),
				onMouseOver: (e) => {
					e.stopPropagation();
				},
			}}
			className="font-medium text-primary underline decoration-primary underline-offset-4"
		>
			{props.children}
		</PlateElement>
	);
}
