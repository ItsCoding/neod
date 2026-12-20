import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { HostFolderPicker } from "../item/included/HostFolderPicker";
import { refreshBackups } from "../queries";
import { itemHref } from "../shell/nav";

/** Makes a new "This host" item: a name and the folders it backs up, picked from the host's folders. */
export function AddFoldersDialog({ onClose }: { onClose: () => void }) {
	const go = useGo();
	const retry = useRetryAfterConfirm();
	const queryClient = useQueryClient();
	const [name, setName] = useState("Folders");
	const [paths, setPaths] = useState<string[]>([]);
	const [picking, setPicking] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const create = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const view = await retry(() =>
				trpcClient.backups.items.folders.create.mutate({
					name: name.trim(),
					config: { kind: "host-folders", paths, excludes: [] },
				}),
			);
			await refreshBackups(queryClient);
			onClose();
			go(itemHref(view.id, "included"));
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};
	return (
		<>
			<Dialog
				open
				onOpenChange={(open) => !open && !busy && onClose()}
				title="Add folders"
				subtitle="Folders of this host, backed up together as one item"
				icon="folder"
				size="md"
				phone="full"
				footer={
					<>
						<Button onClick={onClose} disabled={busy}>
							Cancel
						</Button>
						<Button
							variant="primary"
							loading={busy}
							{...(name.trim() === ""
								? { disabledReason: "Give the item a name." }
								: paths.length === 0
									? { disabledReason: "Add at least one folder." }
									: {})}
							onClick={() => void create()}
						>
							Add item
						</Button>
					</>
				}
			>
				<div className="stack-16">
					<Field label="Name" htmlFor="bk-folders-name">
						<Input
							id="bk-folders-name"
							value={name}
							onChange={(event) => setName(event.target.value)}
						/>
					</Field>
					<div className="stack-8">
						<div className="label">Folders</div>
						{paths.length === 0 ? (
							<p className="bk-help">No folder chosen yet.</p>
						) : (
							<div className="lst bk-sws">
								{paths.map((path) => (
									<div className="bk-ir" key={path}>
										<span className="r-main">
											<b className="mono">{path}</b>
										</span>
										<Button
											size="sm"
											variant="ghost"
											icon="trash"
											aria-label={`Remove ${path}`}
											onClick={() => setPaths(paths.filter((p) => p !== path))}
										>
											Remove
										</Button>
									</div>
								))}
							</div>
						)}
						<div>
							<Button size="sm" icon="plus" onClick={() => setPicking(true)}>
								Add a folder…
							</Button>
						</div>
					</div>
					{error ? (
						<Banner kind="error" title="The folders were not added">
							{error}
						</Banner>
					) : null}
				</div>
			</Dialog>
			{picking ? (
				<HostFolderPicker
					taken={paths}
					onClose={() => setPicking(false)}
					onPick={(path) => {
						setPicking(false);
						setPaths([...paths, path]);
					}}
				/>
			) : null}
		</>
	);
}
