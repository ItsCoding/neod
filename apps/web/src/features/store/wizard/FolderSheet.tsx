import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/fields";
import { useDirListing } from "@/features/docker/wizard/DirectoryPicker";
import { FolderRows } from "@/features/files/parts/FolderRows";
import { PathCrumbs } from "@/features/files/parts/PathCrumbs";
import { trpcClient } from "@/lib/trpc";
import { joinPath, type Location } from "./state";
import { relError } from "./validate";

/**
 * The folders of one location. `rel` is the folder below the location the owner looks at; there is no way above it.
 */
export function FolderSheet({
	location,
	start,
	onPick,
	onClose,
}: {
	location: Location;
	start: string;
	onPick: (rel: string) => void;
	onClose: () => void;
}) {
	const [rel, setRel] = useState(relError(start) ? "" : start);
	const [name, setName] = useState("");
	const dir = rel ? joinPath(location, rel) : location.path;
	const listing = useDirListing(dir);
	const entries = listing.data ?? [];
	const below = (part: string) => (rel ? `${rel}/${part}` : part);
	const client = useQueryClient();
	const make = useMutation({
		mutationFn: (path: string) =>
			trpcClient.catalog.makeFolder.mutate({
				location: location.id,
				rel: path,
			}),
		onSuccess: (_made, path) => {
			setName("");
			setRel(path);
			client.invalidateQueries({ queryKey: ["docker", "browse"] });
		},
	});
	const bad = name.includes("/") || relError(below(name)) !== null;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={`Choose a folder · ${location.label}`}
			icon="folder"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>Close</Button>
					<Button
						variant="primary"
						disabled={rel === ""}
						onClick={() => onPick(rel)}
					>
						Use this folder
					</Button>
				</>
			}
		>
			<div className="fb-pick">
				<div className="fb-pick-bar">
					<PathCrumbs
						path={dir}
						root={location.path}
						rootLabel={location.path}
						label="Folder path"
						onOpen={(path) => setRel(path.slice(location.path.length + 1))}
					/>
				</div>
				<FolderRows
					folders={entries.map((entry) => ({
						name: entry.name,
						file: !entry.dir,
					}))}
					state={
						listing.isPending && listing.fetchStatus !== "idle"
							? "loading"
							: listing.isError
								? "error"
								: "ready"
					}
					error={
						listing.isError ? (
							<span role="alert">{listing.error.message}</span>
						) : undefined
					}
					emptyText="Empty folder."
					onOpen={(name) => setRel(below(name))}
				/>
			</div>
			<form
				className="sto-join"
				onSubmit={(event) => {
					event.preventDefault();
					if (!bad) make.mutate(below(name));
				}}
			>
				<Input
					aria-label="New folder"
					placeholder="New folder"
					value={name}
					onChange={(event) => setName(event.target.value)}
				/>
				<Button type="submit" disabled={bad} loading={make.isPending}>
					Create
				</Button>
			</form>
			{make.isError ? (
				<p className="err" role="alert">
					{make.error.message}
				</p>
			) : null}
		</Dialog>
	);
}
