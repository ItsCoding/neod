import * as Sheet from "@radix-ui/react-dialog";
import { Icon } from "@/components/icons";
import { useSheetPresence } from "@/lib/sheet-presence";

export type AppSheetTarget = { title: string; pinned: boolean };

/** The sheet of a long press on an app (native UI spec 7.7): Open, Pin to Dock / Unpin from Dock, Edit Dock. */
export function AppActionSheet({
	target,
	onClose,
	onOpen,
	onTogglePin,
	onEditDock,
}: {
	target: AppSheetTarget | null;
	onClose(): void;
	onOpen(): void;
	onTogglePin(): void;
	onEditDock(): void;
}) {
	// The dock slides away while the sheet is open.
	useSheetPresence(target !== null);
	const run = (action: () => void) => () => {
		onClose();
		action();
	};
	return (
		<Sheet.Root
			open={target !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<Sheet.Portal>
				<Sheet.Overlay className="nx-sheet-scrim" />
				<Sheet.Content className="nx-sheet" aria-describedby={undefined}>
					<Sheet.Title className="nx-sheet-h">{target?.title}</Sheet.Title>
					<button type="button" className="nx-sheet-i" onClick={run(onOpen)}>
						<Icon name="external-link" />
						<span>Open</span>
					</button>
					<button
						type="button"
						className="nx-sheet-i"
						onClick={run(onTogglePin)}
					>
						<Icon name="pin" />
						<span>{target?.pinned ? "Unpin from Dock" : "Pin to Dock"}</span>
					</button>
					<button
						type="button"
						className="nx-sheet-i"
						onClick={run(onEditDock)}
					>
						<Icon name="edit" />
						<span>Edit Dock</span>
					</button>
				</Sheet.Content>
			</Sheet.Portal>
		</Sheet.Root>
	);
}
