import { LinkRules } from "@platejs/link";
import { LinkPlugin } from "@platejs/link/react";

import { LINK_SCHEMES } from "@/features/notes/editor/embed";
import { LinkElement } from "@/features/notes/editor/ui/link-node";
import { LinkFloatingToolbar } from "@/features/notes/editor/ui/link-toolbar";

export const LinkKit = [
	LinkPlugin.configure({
		// http, https and mailto only: `javascript:` and the like are refused when a link is made and again when one is shown.
		options: { allowedSchemes: [...LINK_SCHEMES] },
		inputRules: [
			LinkRules.markdown(),
			LinkRules.autolink({ variant: "paste" }),
			LinkRules.autolink({ variant: "space" }),
			LinkRules.autolink({ variant: "break" }),
		],
		render: {
			node: LinkElement,
			afterEditable: () => <LinkFloatingToolbar />,
		},
	}),
];
