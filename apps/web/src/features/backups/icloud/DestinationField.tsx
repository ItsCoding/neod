import type { ICloudDestination, ICloudDisk } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Field, Input, Select } from "@/components/ui/fields";
import { FolderRows } from "@/features/files/parts/FolderRows";
import { PathCrumbs } from "@/features/files/parts/PathCrumbs";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { DiskNote } from "./DiskNote";
import { useICloudCall } from "./queries";

/** The folders of one feature: what to list and how to make one. Both are calls of the server; the choice is the same. */
export type FolderRoots = {
	/** Keeps the lists of two fields apart. */
	id: string;
	/** "This host (/srv/icloud)". */
	local: string;
	/** "Where the archive is kept". */
	label: string;
	/** "Archive folder: ". */
	chosen: string;
	/** "Open or make a folder for the archive." */
	empty: string;
	list: (input: {
		share: string | null;
		folder: string;
	}) => Promise<{ path: string; folders: string[]; disk: ICloudDisk | null }>;
	make: (input: ICloudDestination) => Promise<unknown>;
};

export const ICLOUD_ROOTS: FolderRoots = {
	id: "icloud",
	local: "This host (/srv/icloud)",
	label: "Where the archive is kept",
	chosen: "Archive folder",
	empty: "Open or make a folder for the archive.",
	list: (input) => trpcClient.backups.icloud.folders.query(input),
	make: (input) => trpcClient.backups.icloud.createFolder.mutate(input),
};

/**
 * Where a copy goes (or a folder is read from): a NAS share or this host, then a folder. The folder that is open is the one
 * chosen; a new one is made by a job on the host.
 */
export function DestinationField({
	value,
	onChange,
	roots = ICLOUD_ROOTS,
	diskTitle,
}: {
	value: ICloudDestination;
	onChange: (next: ICloudDestination) => void;
	roots?: FolderRoots;
	diskTitle?: string;
}) {
	const { share, folder } = value;
	const [name, setName] = useState("");
	const mounts = useQuery({
		queryKey: ["storage", "mounts"],
		queryFn: () => trpcClient.storage.mounts.list.query(),
	});
	const listing = useQuery({
		queryKey: [`${roots.id}-folders`, share, folder],
		queryFn: () => roots.list({ share, folder }),
		retry: false,
	});
	const make = useICloudCall((input: ICloudDestination) => roots.make(input));
	const below = (child: string) => (folder ? `${folder}/${child}` : child);
	const create = () => {
		const next = { share, folder: below(name.trim()) };
		make.mutate(next, {
			onSuccess: () => {
				setName("");
				onChange(next);
			},
		});
	};
	return (
		<div className="stack-12">
			<Field label={roots.label} htmlFor={`${roots.id}-share`}>
				<Select
					id={`${roots.id}-share`}
					value={share ?? ""}
					onChange={(event) =>
						onChange({ share: event.target.value || null, folder: "" })
					}
					options={[
						{ value: "", label: roots.local },
						...(mounts.data ?? [])
							.filter((m) => !m.foreign)
							.map((m) => ({
								value: m.spec.name,
								label: `NAS share ${m.spec.name}`,
							})),
					]}
				/>
			</Field>
			{share === null && listing.data?.disk ? (
				<DiskNote
					disk={listing.data.disk}
					{...(diskTitle ? { title: diskTitle } : {})}
				/>
			) : null}
			<span className="bk-help">
				{folder ? (
					<>
						{roots.chosen}:{" "}
						<code className="mono">{listing.data?.path ?? folder}</code>
					</>
				) : (
					roots.empty
				)}
			</span>
			{/* the field stands in a form, so the list is only as high as what it holds */}
			<div className="fb-pick is-fit">
				<div className="fb-pick-bar">
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="arrow-up"
						aria-label="Parent folder"
						disabled={!folder}
						onClick={() =>
							onChange({
								share,
								folder: folder.split("/").slice(0, -1).join("/"),
							})
						}
					/>
					{/* "/" is the top of the place chosen above; the folder handed out has no slash first */}
					<PathCrumbs
						path={`/${folder}`}
						label="Path"
						onOpen={(path) => onChange({ share, folder: path.slice(1) })}
					/>
				</div>
				{/* a folder with nothing in it, or one still being read, has no list */}
				{listing.isError || listing.data?.folders.length ? (
					<FolderRows
						folders={(listing.data?.folders ?? []).map((child) => ({
							name: child,
						}))}
						state={listing.isError ? "error" : "ready"}
						error={
							listing.isError ? (
								<span role="status">
									<b>Cannot list this folder</b>
									<br />
									{errorText(listing.error)}
								</span>
							) : undefined
						}
						emptyText=""
						onOpen={(child) => onChange({ share, folder: below(child) })}
					/>
				) : null}
			</div>
			<Field label="New folder in here" htmlFor={`${roots.id}-new-folder`}>
				<div className="row g8">
					<Input
						id={`${roots.id}-new-folder`}
						value={name}
						onChange={(event) => setName(event.target.value)}
						onKeyDown={(event) => {
							if (event.key !== "Enter") return;
							event.preventDefault();
							if (name.trim()) create();
						}}
					/>
					<Button
						loading={make.isPending}
						disabled={!name.trim()}
						onClick={create}
					>
						Make folder
					</Button>
				</div>
			</Field>
			{make.problem ? (
				<Banner kind="error" title="The folder was not made">
					{make.problem}
				</Banner>
			) : null}
		</div>
	);
}
