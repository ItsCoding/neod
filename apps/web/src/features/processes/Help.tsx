import * as Popover from "@radix-ui/react-popover";
import { useLayer } from "@/components/ui/layer";

/** The "i" of a column: its explanation on a click or a tap. */
export function Help({ label, text }: { label: string; text: string }) {
	const layer = useLayer();
	return (
		<Popover.Root>
			<Popover.Trigger asChild>
				<button
					type="button"
					className="prc-info"
					aria-label={`About ${label}`}
				>
					i
				</button>
			</Popover.Trigger>
			<Popover.Portal container={layer.container}>
				<Popover.Content
					className="prc-pop"
					sideOffset={8}
					collisionPadding={12}
					aria-label={`About ${label}`}
					{...(layer.boundary ? { collisionBoundary: layer.boundary } : {})}
				>
					{text}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
