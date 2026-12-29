import type { CatalogFolder } from "@neo/shared";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Select, Switch } from "@/components/ui/fields";
import { PlaceField } from "@/features/docker/data/PlaceField";
import { useDataPlaces } from "@/features/docker/data/queries";
import { formatSize } from "@/features/docker/format";
import { FolderSheet } from "./FolderSheet";
import { folderPath, joinPath, localOf, setFolder, splitPath } from "./state";
import type { StepProps } from "./Wizard";

/** One choice per volume, with what it is mounted as. */
const volumesOf = (folders: CatalogFolder[]) => [
	...new Map(folders.map((f) => [f.volume, f])).values(),
];

function FolderChoice({
	folder,
	ctx,
	state,
	update,
}: { folder: CatalogFolder } & StepProps) {
	const [browsing, setBrowsing] = useState(false);
	const { locations } = ctx.context;
	const path = folderPath(state, locations, folder) ?? "";
	const here = splitPath(path, locations);
	const location = here?.location ?? localOf(locations);
	if (!location) return null;
	const rel = here?.rel ?? "";
	const choose = (next: string) =>
		update((s) => setFolder(s, ctx.app, folder.volume, next));
	return (
		<fieldset className="sto-group" aria-label={folder.label}>
			<div className="sto-cell sto-cell-h">
				<div>
					<h3>{folder.label}</h3>
					<p className="muted">
						{folder.service} keeps it in {folder.target}
					</p>
				</div>
				{folder.kind === "app" ? (
					<Button
						size="sm"
						variant="ghost"
						onClick={() =>
							update((s) => setFolder(s, ctx.app, folder.volume, undefined))
						}
					>
						Keep it in a volume
					</Button>
				) : null}
			</div>
			<div className="sto-cell">
				<span className="sto-lab">Location</span>
				<Select
					aria-label={`Location of ${folder.label}`}
					value={location.id}
					options={locations.map((l) => ({
						value: l.id,
						label:
							l.freeBytes === null
								? l.label
								: `${l.label} · ${formatSize(l.freeBytes)} free`,
					}))}
					onChange={(event) => {
						const next = locations.find((l) => l.id === event.target.value);
						if (next) choose(joinPath(next, ""));
					}}
				/>
				<span className="sto-lab">Folder</span>
				<div className="sto-join">
					<span className="mono muted">{location.path}/</span>
					<Input
						mono
						aria-label={`Folder of ${folder.label}`}
						value={rel}
						onChange={(event) => choose(joinPath(location, event.target.value))}
					/>
					<Button onClick={() => setBrowsing(true)}>Browse</Button>
				</div>
			</div>
			{browsing ? (
				<FolderSheet
					location={location}
					start={rel}
					onClose={() => setBrowsing(false)}
					onPick={(picked) => {
						choose(joinPath(location, picked));
						setBrowsing(false);
					}}
				/>
			) : null}
		</fieldset>
	);
}

export function StepStorage(props: StepProps) {
	const { ctx, state, update } = props;
	const volumes = volumesOf(ctx.app.folders);
	const choice = useDataPlaces().length > 0;
	const inFolders = volumes.filter(
		(f) => folderPath(state, ctx.context.locations, f) !== null,
	);
	const inVolumes = volumes.filter((f) => !inFolders.includes(f));
	return (
		<>
			{inFolders.map((folder) => (
				<FolderChoice key={folder.volume} folder={folder} {...props} />
			))}
			<div className="sto-group">
				{inVolumes.length > 0 ? (
					<div className="sto-cell sto-cell-h">
						<div>
							<h3>App data</h3>
							<p className="muted">
								Docker volumes, managed by neod.
								{choice ? "" : " Nothing to choose."}
							</p>
						</div>
						<Badge>automatic</Badge>
					</div>
				) : null}
				{choice && inVolumes.length > 0 ? (
					<div className="sto-cell">
						<PlaceField
							id="install-data-place"
							value={state.dataPlace}
							onChange={(dataPlace) => update((s) => ({ ...s, dataPlace }))}
						/>
					</div>
				) : null}
				{inVolumes.map((folder) => (
					<div className="sto-cell sto-cell-h" key={folder.volume}>
						<span>
							{folder.label} <span className="muted mono">{folder.target}</span>
						</span>
						<Button
							size="sm"
							variant="ghost"
							onClick={() => {
								const local = localOf(ctx.context.locations);
								if (local)
									update((s) =>
										setFolder(
											s,
											ctx.app,
											folder.volume,
											joinPath(local, `${s.name}/${folder.volume}`),
										),
									);
							}}
						>
							Use a folder instead
						</Button>
					</div>
				))}
				<div className="sto-cell sto-cell-h">
					<div>
						<h3>Include in backups</h3>
						{ctx.app.requiresProjectBackup ? (
							<p>Required for the app’s project files.</p>
						) : null}
						<p className="muted">Volumes and the folders above.</p>
					</div>
					<Switch
						aria-label="Include in backups"
						disabled={ctx.app.requiresProjectBackup === true}
						checked={ctx.app.requiresProjectBackup || state.backup}
						onChange={(event) =>
							update((s) => ({ ...s, backup: event.target.checked }))
						}
					/>
				</div>
			</div>
		</>
	);
}
