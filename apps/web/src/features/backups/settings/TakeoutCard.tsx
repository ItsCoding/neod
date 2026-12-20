import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { errorText } from "@/lib/errors";
import { FoldersDialog } from "../takeout/FoldersDialog";
import { TAKEOUT_HREF, useTakeout } from "../takeout/queries";

/** Settings: set up the Google Photos import, or go to its page. */
export function TakeoutCard() {
	const go = useGo();
	const view = useTakeout();
	const [choosing, setChoosing] = useState(false);
	const set = view.data?.settings;
	return (
		<section aria-label="Google Photos (Takeout)">
			<Card
				title="Google Photos (Takeout)"
				subtitle="Read a Google Takeout of your photos, compare it with the iCloud archive and fix dates in Immich. Your Takeout files are never changed."
				actions={
					set ? (
						<Button size="sm" onClick={() => go(TAKEOUT_HREF)}>
							Open
						</Button>
					) : view.data?.available ? (
						<Button size="sm" icon="plus" onClick={() => setChoosing(true)}>
							Set up import…
						</Button>
					) : undefined
				}
			>
				{view.isError ? (
					<Banner kind="error" title="Could not read the import settings">
						{errorText(view.error)}
					</Banner>
				) : view.data && !view.data.available ? (
					<p className="bk-help">Needs Docker. {view.data.reason}</p>
				) : set ? (
					<p className="bk-help">
						Takeout: {set.source.share ?? "this host"}/{set.source.folder} ·
						Copy: {view.data?.archivePath ?? set.archive.folder}
					</p>
				) : null}
			</Card>
			{choosing ? (
				<FoldersDialog
					settings={null}
					onClose={() => {
						setChoosing(false);
						go(TAKEOUT_HREF);
					}}
				/>
			) : null}
		</section>
	);
}
