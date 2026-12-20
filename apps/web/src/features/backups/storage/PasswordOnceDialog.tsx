import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, CopyField } from "@/components/ui/fields";

/**
 * Shows the repository password. A new repository's password is shown once and the dialog cannot be dismissed until the
 * owner ticks "I stored it"; a revealed one (after a confirmation) closes freely. The text lives in this component only and is
 * dropped when the dialog closes.
 */
export function PasswordOnceDialog({
	password,
	first,
	onClose,
}: {
	password: string;
	/** True right after the repository was made: the owner must confirm before closing. */
	first: boolean;
	onClose: () => void;
}) {
	const [stored, setStored] = useState(false);
	return (
		<Dialog
			open
			persistent={first}
			onOpenChange={(open) => !open && (!first || stored) && onClose()}
			title={first ? "Store the repository password" : "Repository password"}
			subtitle="The restic password of the backup repository"
			icon="key"
			size="md"
			phone="full"
			footer={
				<Button variant="primary" disabled={first && !stored} onClick={onClose}>
					Done
				</Button>
			}
		>
			<div className="stack-16">
				<Banner
					kind="warn"
					title={
						first
							? "This is the only time it is shown by default"
							: "Handle with care"
					}
				>
					Without this password the backups cannot be restored, not even by
					neod. Keep it in your password manager. Anyone with it and the share
					can read the backups.
				</Banner>
				<CopyField value={password} label="Repository password" />
				{first ? (
					<Checkbox
						label="I stored it"
						desc="In a password manager or somewhere equally safe, apart from this host."
						checked={stored}
						onChange={(event) => setStored(event.target.checked)}
					/>
				) : null}
			</div>
		</Dialog>
	);
}
