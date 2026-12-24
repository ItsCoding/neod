import * as Popover from "@radix-ui/react-popover";
import { Icon } from "@/components/icons";
import { useLayer } from "@/components/ui/layer";

/** The "i" of a folder neod fills or an app uses: what the folder is, on a click or a tap. */
export function Mark({ name, text }: { name: string; text: string }) {
	const layer = useLayer();
	return (
		<Popover.Root>
			<Popover.Trigger asChild>
				<button
					type="button"
					className="fg-mark"
					title={text}
					aria-label={`${name}: ${text}`}
					// a press on the mark is not a press on the row it stands in
					onClick={(event) => event.stopPropagation()}
					onDoubleClick={(event) => event.stopPropagation()}
					onKeyDown={(event) => event.stopPropagation()}
				>
					<Icon name="info" size="sm" />
				</button>
			</Popover.Trigger>
			<Popover.Portal container={layer.container}>
				<Popover.Content
					className="fg-note rx"
					sideOffset={6}
					collisionPadding={12}
					aria-label={name}
					onClick={(event) => event.stopPropagation()}
					{...(layer.boundary ? { collisionBoundary: layer.boundary } : {})}
				>
					<b>{name}</b>
					<p>{text}</p>
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
