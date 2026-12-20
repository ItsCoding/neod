import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/fields";
import { useDirListing } from "@/features/docker/wizard/DirectoryPicker";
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
	const parts = rel ? rel.split("/") : [];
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
			<nav className="sto-crumbs" aria-label="Folder path">
				<button type="button" onClick={() => setRel("")}>
					{location.path}
				</button>
				{parts.map((part, i) => (
					<button
						type="button"
						key={parts.slice(0, i + 1).join("/")}
						onClick={() => setRel(parts.slice(0, i + 1).join("/"))}
					>
						/ {part}
					</button>
				))}
			</nav>
			<div className="sto-files">
				{listing.isPending && listing.fetchStatus !== "idle" ? (
					<p className="muted">Loading…</p>
				) : listing.isError ? (
					<p className="muted">{listing.error.message}</p>
				) : entries.length === 0 ? (
					<p className="muted">Empty folder.</p>
				) : (
					entries.map((entry) => (
						<button
							type="button"
							key={entry.name}
							disabled={!entry.dir}
							onClick={() => setRel(below(entry.name))}
						>
							<Icon name={entry.dir ? "folder" : "file-text"} size="sm" />
							{entry.name}
						</button>
					))
				)}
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
			{make.isError ? <p className="sto-why">{make.error.message}</p> : null}
		</Dialog>
	);
}
