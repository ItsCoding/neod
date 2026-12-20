import type { TakeoutLocation, TakeoutSettings } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { trpcClient } from "@/lib/trpc";
import { DestinationField } from "../icloud/DestinationField";
import {
	TAKEOUT_COPY_ROOTS,
	TAKEOUT_SOURCE_ROOTS,
	useTakeoutCall,
} from "./queries";

/**
 * The two folders: the one the Takeout files are in (only ever read) and the one that holds neo's copy of the photos. Saving is
 * confirmed with the owner's password (the server asks), because a new copy folder starts the import over.
 */
export function FoldersDialog({
	settings,
	onClose,
}: {
	settings: TakeoutSettings | null;
	onClose: () => void;
}) {
	const [source, setSource] = useState<TakeoutLocation>(
		settings?.source ?? { share: null, folder: "" },
	);
	const [archive, setArchive] = useState<TakeoutLocation>(
		settings?.archive ?? { share: null, folder: "" },
	);
	const save = useTakeoutCall(
		(input: { source: TakeoutLocation; archive: TakeoutLocation }) =>
			trpcClient.backups.takeout.setFolders.mutate(input),
		"Choose the folders of the Google Photos import",
	);
	const ready = source.folder !== "" && archive.folder !== "";
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !save.isPending && onClose()}
			title="Choose folders"
			subtitle="Your Takeout files are only read, never changed."
			icon="folder"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={save.isPending}
						disabled={!ready}
						onClick={() =>
							save.mutate({ source, archive }, { onSuccess: onClose })
						}
					>
						Save
					</Button>
				</>
			}
		>
			<div className="stack-12">
				<DestinationField
					value={source}
					onChange={setSource}
					roots={TAKEOUT_SOURCE_ROOTS}
				/>
				<DestinationField
					value={archive}
					onChange={setArchive}
					roots={TAKEOUT_COPY_ROOTS}
					diskTitle="The copy is on this host's disk"
				/>
				{save.problem ? (
					<Banner kind="error" title="The folders were not saved">
						{save.problem}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
