import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { RemoteBrowser } from "./RemoteBrowser";

/** The folder browser of a server (B6): ticks folders of a saved server and hands them back. Buttons that open it check `available`. */
export const available = true;

export function RemoteFolderPicker({
	serverId,
	title = "Add folders",
	taken = [],
	open,
	onOpenChange,
	onPick,
}: {
	serverId: string;
	title?: string;
	/** Folders the item has already. */
	taken?: readonly string[];
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onPick: (paths: string[]) => void;
}) {
	const [selected, setSelected] = useState<string[]>([]);
	if (!open) return null;
	const close = () => {
		setSelected([]);
		onOpenChange(false);
	};
	return (
		<Dialog
			open
			onOpenChange={(next) => !next && close()}
			title={title}
			subtitle="Folders of the server, listed over SSH. A backup reads them, never changes them."
			icon="folder"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button
						variant="primary"
						icon="plus"
						{...(selected.length === 0
							? { disabledReason: "Tick at least one folder." }
							: {})}
						onClick={() => {
							onPick(selected);
							setSelected([]);
							onOpenChange(false);
						}}
					>
						Add {selected.length > 0 ? selected.length : ""}{" "}
						{selected.length === 1 ? "folder" : "folders"}
					</Button>
				</>
			}
		>
			<RemoteBrowser
				remote={{ id: serverId as never }}
				selected={selected}
				onChange={setSelected}
				taken={taken}
			/>
		</Dialog>
	);
}
