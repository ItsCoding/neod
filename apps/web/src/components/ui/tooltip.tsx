import * as T from "@radix-ui/react-tooltip";
import type { ReactElement } from "react";
import { useLayer } from "./layer";

/** Tooltip on hover and keyboard focus. `children` must accept a ref and props. */
export function Tip({
	text,
	children,
}: {
	text: string;
	children: ReactElement;
}) {
	const layer = useLayer();
	return (
		<T.Provider delayDuration={300}>
			<T.Root>
				<T.Trigger asChild>{children}</T.Trigger>
				<T.Portal container={layer.container}>
					<T.Content
						className="tip rx"
						sideOffset={8}
						{...(layer.boundary ? { collisionBoundary: layer.boundary } : {})}
					>
						{text}
					</T.Content>
				</T.Portal>
			</T.Root>
		</T.Provider>
	);
}
