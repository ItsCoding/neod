import {
	BoxFolder,
	type StorageKind,
	type StorageLayout,
	shareLabel,
	type UsedFolder,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Field, Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, timeAgo } from "@/features/settings/format";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import { DiskPage } from "../DiskPage";
import {
	LAYOUT_KEY,
	useLayout,
	useMounts,
	WHERE_KEY,
} from "../storage/queries";
import {
	BACKED_UP_TEXT,
	FIXED_TEXT,
	folderName,
	groupByKind,
	KIND_ORDER,
	KIND_TEXT,
	sizeText,
	usersText,
} from "./folders";
import { useBoxFolderState, useWhere } from "./queries";

/** Disk › Where things are: the folder of this box, then every folder neod uses, one table per kind of the storage rule. */
export function WherePage() {
	const layout = useLayout();
	const where = useWhere();
	const mounts = useMounts();
	const shares = mounts.data?.map((mount) => mount.spec.name) ?? [];
	return (
		<DiskPage current="where">
			<section aria-label="Where things are" className="stack-16">
				{layout.isPending || where.isPending ? (
					<Skeleton kind="rows" lines={3} />
				) : layout.isError ? (
					<Banner kind="error" title="Could not load the layout">
						{errorText(layout.error)}
					</Banner>
				) : where.isError ? (
					<Banner kind="error" title="Could not list the folders">
						{errorText(where.error)}
					</Banner>
				) : (
					<>
						<BoxFolderCard layout={layout.data} />
						<WhereTables
							layout={layout.data}
							folders={where.data}
							shares={shares}
						/>
					</>
				)}
			</section>
		</DiskPage>
	);
}

type Names = {
	layout: StorageLayout;
	/** The names of the NAS shares: a folder that is a Home share's root is shown by its display name. */
	shares: readonly string[];
};

function WhereTables({ folders, ...names }: Names & { folders: UsedFolder[] }) {
	if (folders.length === 0)
		return (
			<Empty
				icon="folder"
				title="No folder in use yet"
				text="Folders appear here once neod keeps something in them."
			/>
		);
	const groups = groupByKind(folders);
	return (
		<>
			{KIND_ORDER.map((kind) => (
				<KindTable key={kind} kind={kind} folders={groups[kind]} {...names} />
			))}
		</>
	);
}

function KindTable({
	kind,
	folders,
	...names
}: Names & { kind: StorageKind; folders: UsedFolder[] }) {
	const heading = `where-${kind}`;
	return (
		<section aria-labelledby={heading} className="stack-8">
			<h3 id={heading} className="t14">
				{KIND_TEXT[kind].title}
			</h3>
			<p className="dim t12">{KIND_TEXT[kind].text}</p>
			{folders.length === 0 ? (
				<p className="dim t12">Nothing of this kind yet.</p>
			) : (
				<div className="dsk-where-scroll">
					<table className="dsk-table dsk-where-table">
						<thead>
							<tr>
								<th scope="col">Name</th>
								<th scope="col">Path</th>
								<th scope="col">Size</th>
								<th scope="col">What it is for</th>
								<th scope="col">Used by</th>
								<th scope="col">In the backup</th>
							</tr>
						</thead>
						<tbody>
							{folders.map((folder) => (
								<FolderRow key={folder.path} folder={folder} {...names} />
							))}
						</tbody>
					</table>
				</div>
			)}
		</section>
	);
}

function FolderRow({ folder, ...names }: Names & { folder: UsedFolder }) {
	const [copied, setCopied] = useState(false);
	return (
		<tr>
			<td>
				<span className="row g8 wrap-f">
					<span>{folderName(folder, names.layout, names.shares)}</span>
					{folder.fixed ? (
						<Badge kind="outline" sq>
							Fixed place
						</Badge>
					) : null}
				</span>
			</td>
			<td>
				<span className="row g8">
					<code className="mono t12">{folder.path}</code>
					<Button
						iconOnly
						size="sm"
						icon={copied ? "check" : "copy"}
						aria-label={`Copy path ${folder.path}`}
						onClick={async () => {
							await copyText(folder.path);
							setCopied(true);
							setTimeout(() => setCopied(false), 1200);
						}}
					/>
				</span>
			</td>
			<td className="r dsk-where-size">
				{sizeText(folder)}
				{folder.sizeAt !== null ? (
					<div className="dim t12">{timeAgo(folder.sizeAt)}</div>
				) : null}
			</td>
			<td>
				{folder.purpose}
				{folder.fixed ? <p className="dim t12">{FIXED_TEXT}</p> : null}
			</td>
			<td>{usersText(folder.users)}</td>
			<td>{BACKED_UP_TEXT[folder.backedUp]}</td>
		</tr>
	);
}

/**
 * The folder of this box on neod's share. It can be renamed only while it is empty: the name is the path of everything the box keeps
 * there, and a rename would leave those files behind.
 */
function BoxFolderCard({ layout }: { layout: StorageLayout }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const current = layout.boxFolders.local ?? "";
	const [draft, setDraft] = useState(current);
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);
	const share = layout.neoShare;
	const state = useBoxFolderState(share, current);

	const parsed = BoxFolder.safeParse(draft);
	const problem = parsed.success
		? undefined
		: "Use lower case letters, digits and -, up to 31 characters.";
	const editable = share !== null && state.data === "empty";
	const changed = draft !== current;

	const save = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.storage.layout.set.mutate({
					...layout,
					boxFolders: { ...layout.boxFolders, local: draft },
				}),
			);
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: LAYOUT_KEY }),
				queryClient.invalidateQueries({ queryKey: WHERE_KEY }),
			]);
			toast(`Saved the folder ${draft}`, { kind: "success", duration: 2000 });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const why =
		share === null
			? "Choose neod's share under NAS shares first. Until then neod keeps nothing of this server on a share."
			: state.data === "used"
				? "Files are in this folder, so its name stays as it is."
				: state.data === "unknown"
					? "The share cannot be read now (it is not mounted or not answering), so the name cannot be changed."
					: null;

	return (
		<Card
			title="This server's folder on neod's share"
			subtitle={
				share === null ? undefined : `${shareLabel(layout, share)} · ${current}`
			}
		>
			<Field
				label="Folder name"
				htmlFor="where-box-folder"
				help={
					why ??
					"Lower case letters, digits and -. This server keeps its backups, machine images and ISO images in this folder."
				}
				error={editable ? problem : undefined}
			>
				<Input
					id="where-box-folder"
					mono
					value={draft}
					disabled={!editable || busy}
					onChange={(event) => setDraft(event.target.value)}
				/>
			</Field>
			{error ? (
				<Banner kind="error" title="Not saved">
					{error}
				</Banner>
			) : null}
			{editable ? (
				<div className="row g8 mt12">
					<Button
						variant="primary"
						loading={busy}
						disabled={!changed || problem !== undefined}
						onClick={() => void save()}
					>
						Save folder name
					</Button>
				</div>
			) : null}
		</Card>
	);
}
