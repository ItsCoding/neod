import {
	type IsoImage,
	isNasPool,
	type MountName,
	NAS_UNSET,
	type NasSetting,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Checkbox, Field, Select } from "@/components/ui/fields";
import { FolderPicker } from "@/features/disk/storage/FolderPicker";
import { messageOf } from "@/features/machines/detail/queries";
import { formatBytes } from "@/features/machines/format";
import { isoListKey, useIsoList } from "@/features/machines/queries";
import { trpcClient } from "@/lib/trpc";

const nasKey = ["iso", "nas"] as const;
const sharesKey = [...nasKey, "shares"] as const;

/** The images of the NAS pools, grouped by the subfolder they lie in; the folder itself first. */
export function groupByFolder(
	images: IsoImage[],
): { folder: string | null; images: IsoImage[] }[] {
	const groups = new Map<string | null, IsoImage[]>();
	for (const image of images) {
		const list = groups.get(image.folder) ?? [];
		list.push(image);
		groups.set(image.folder, list);
	}
	return [...groups.entries()]
		.sort(([a], [b]) =>
			a === b ? 0 : a === null ? -1 : b === null ? 1 : a.localeCompare(b),
		)
		.map(([folder, list]) => ({ folder, images: list }));
}

const describeSetting = (setting: NasSetting) =>
	`${setting.mount}:/${setting.folder}`;

/**
 * "NAS": the folder on a mounted NAS share that holds images (the shares are set up in Disk > NAS shares). neo uses
 * the files where they are, it does not copy them; they appear in the library and are attached from there. With
 * "Include subfolders" each direct subfolder is listed too.
 */
export function NasPanel({ onDone }: { onDone: () => void }) {
	const queryClient = useQueryClient();
	const setting = useQuery({
		queryKey: nasKey,
		queryFn: () => trpcClient.iso.nas.get.query(),
	});
	const shares = useQuery({
		queryKey: sharesKey,
		queryFn: () => trpcClient.iso.nas.shares.query(),
	});
	const isos = useIsoList();
	const [choosing, setChoosing] = useState(false);
	const [mount, setMount] = useState<MountName | "">("");
	const [rel, setRel] = useState("");
	const [subfolders, setSubfolders] = useState<boolean | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const current = setting.data ?? NAS_UNSET;
	const set = current.mount !== null;
	const include = subfolders ?? current.includeSubfolders;
	const nasImages = (isos.data ?? []).filter((i) => isNasPool(i.pool));
	const unavailable = nasImages.some((i) => i.unavailable);
	const mounted = (shares.data ?? []).filter(
		(s) => s.status.state === "mounted",
	);

	async function save(next: NasSetting) {
		setBusy(true);
		setError(null);
		try {
			await trpcClient.iso.nas.set.mutate(next);
			await queryClient.invalidateQueries({ queryKey: nasKey });
			await queryClient.invalidateQueries({ queryKey: isoListKey });
			setChoosing(false);
			setSubfolders(null);
		} catch (failure) {
			setError(messageOf(failure, "The folder could not be set."));
		} finally {
			setBusy(false);
		}
	}

	async function refresh() {
		setBusy(true);
		setError(null);
		try {
			await trpcClient.iso.nas.refresh.mutate();
			await queryClient.invalidateQueries({ queryKey: isoListKey });
		} catch (failure) {
			setError(messageOf(failure, "The NAS folder could not be read."));
		} finally {
			setBusy(false);
		}
	}

	if (setting.isPending)
		return <p className="dim">Looking up the NAS folder…</p>;
	const chosen = mount || mounted[0]?.spec.name || "";
	return (
		<div className="stack-16">
			<div className="row between wrap-f g12">
				<div>
					<b>{set ? "NAS folder" : "No NAS folder set"}</b>
					<p className="dim t12">
						{set ? (
							<span className="mono">{describeSetting(current)}</span>
						) : (
							"Choose the folder of a NAS share that holds installers and disk images."
						)}
					</p>
				</div>
				<div className="row g8">
					<Button
						icon="folder"
						disabled={busy || mounted.length === 0}
						onClick={() => {
							setMount(current.mount ?? "");
							setRel(current.folder);
							setChoosing(true);
						}}
					>
						{set ? "Change folder" : "Choose folder"}
					</Button>
					{set ? (
						<Button
							variant="ghost"
							disabled={busy}
							onClick={() => void save(NAS_UNSET)}
						>
							Stop using it
						</Button>
					) : null}
				</div>
			</div>

			{shares.isSuccess && mounted.length === 0 ? (
				<Banner kind="info" title="No NAS share is mounted">
					Add and mount an NFS share in Disk, NAS shares first.
				</Banner>
			) : null}

			<Checkbox
				label="Include subfolders"
				checked={include}
				disabled={busy}
				onChange={(event) => {
					setSubfolders(event.target.checked);
					if (set && !choosing)
						void save({ ...current, includeSubfolders: event.target.checked });
				}}
			/>

			{choosing && chosen ? (
				<div className="stack-8">
					<Field label="Share" htmlFor="nas-share">
						<Select
							id="nas-share"
							value={chosen}
							options={mounted.map((s) => ({
								value: s.spec.name,
								label: `${s.spec.name} (${s.spec.server}:${s.spec.export})`,
							}))}
							onChange={(event) => {
								setMount(event.target.value as MountName);
								setRel("");
							}}
						/>
					</Field>
					<FolderPicker
						via="iso"
						mount={chosen as MountName}
						rel={rel}
						onRel={setRel}
						picking={busy}
						onPick={(picked) =>
							void save({
								mount: chosen as MountName,
								folder: picked,
								includeSubfolders: include,
							})
						}
					/>
				</div>
			) : null}
			{error ? (
				<Banner kind="error" title="The NAS folder was not changed">
					{error}
				</Banner>
			) : null}
			{unavailable ? (
				<Banner kind="warn" title="The NAS share is not answering">
					Its images are shown but cannot be attached until it answers again.
				</Banner>
			) : null}

			{set ? (
				<div>
					<div className="row between g8">
						<h4>Images on the NAS</h4>
						<Button size="sm" disabled={busy} onClick={() => void refresh()}>
							Refresh
						</Button>
					</div>
					{nasImages.length === 0 ? (
						<p className="dim t12">No image files found in this folder.</p>
					) : (
						groupByFolder(nasImages).map((group) => (
							<section
								key={group.folder ?? ""}
								aria-label={group.folder ?? "NAS folder"}
							>
								{group.folder !== null ? (
									<h5 className="mono">{group.folder}</h5>
								) : null}
								<ul
									className="list"
									aria-label={`Images on the NAS${group.folder ? `, ${group.folder}` : ""}`}
								>
									{group.images.map((image) => (
										<li
											key={`${image.pool}/${image.name}`}
											className="row between g8"
										>
											<span className="mono">{image.name}</span>
											<span className="dim t12">
												{formatBytes(image.sizeBytes)}
											</span>
										</li>
									))}
								</ul>
							</section>
						))
					)}
					<p className="dim t12">
						The files stay where they are. Attach them to a machine from the
						library.
					</p>
				</div>
			) : null}
			<div className="row g8">
				<Button onClick={onDone}>Close</Button>
			</div>
		</div>
	);
}
