import type { ReactNode } from "react";
import type { IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Sheet } from "@/components/ui/dialog";

/** The frame of a tile's settings sheet: a title, the choice, Cancel and Save (disabled while the choice is not valid). */
export function ConfigShell({
	title,
	subtitle,
	icon,
	valid = true,
	onSave,
	onClose,
	children,
}: {
	title: string;
	subtitle: string;
	icon: IconName;
	valid?: boolean;
	onSave: () => void;
	onClose: () => void;
	children: ReactNode;
}) {
	return (
		<Sheet
			open
			onOpenChange={(open) => !open && onClose()}
			title={title}
			subtitle={subtitle}
			icon={icon}
			footer={
				<>
					<Button variant="ghost" onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" disabled={!valid} onClick={onSave}>
						Save
					</Button>
				</>
			}
		>
			{children}
		</Sheet>
	);
}
