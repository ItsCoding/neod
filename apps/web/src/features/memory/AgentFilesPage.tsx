import type { MemoryAgentFile } from "@neo/shared";
import {
	useInfiniteQuery,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { ResponsiveTable, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { useAppHost } from "@/features/native/app-host";
import { ago } from "@/lib/ago";
import { errorText } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import { MemoryFrame } from "./MemoryFrame";
import { plural } from "./model";
import { memoryKeys } from "./queries";
import { visible } from "./safe-text";

// The shared folder "Agent files": who put a file there, its text as plain text, delete. Names and contents are words of
// others: nothing here is ever drawn, run or loaded from them. Uploading and downloading belong to Files.

const SUBTITLE =
	"A shared folder for you, the Assistant and Claude Code on your computers.";

const putBy = (file: Pick<MemoryAgentFile, "by" | "computer">): string =>
	file.by === "assistant"
		? "Assistant"
		: file.by === "computer"
			? `Claude Code on ${file.computer ? visible(file.computer) : "a removed computer"}`
			: "You";

function putWhere(file: MemoryAgentFile): string {
	const where =
		file.by === "computer"
			? [file.project, file.session?.title]
					.filter((part) => !!part)
					.map((part) => visible(part as string))
					.join(" · ")
			: file.by === "assistant"
				? "in a chat"
				: "added in Files or by hand";
	return file.changedOutside
		? [where, "changed outside neod since"].filter(Boolean).join(" · ")
		: where;
}

type Open = { type: "file" | "delete"; name: string };

/** What the file held before it was written over, the newest first. */
function Versions({ file }: { file: MemoryAgentFile }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [shown, setShown] = useState<string>();
	const versions = useQuery({
		queryKey: [...memoryKeys.agentFile(file.name), "versions", file.at],
		queryFn: () =>
			trpcClient.memory.agentFiles.versions.query({ name: file.name }),
		gcTime: 0,
	});
	const content = useQuery({
		queryKey: [...memoryKeys.agentFile(file.name), "version", shown],
		queryFn: () =>
			trpcClient.memory.agentFiles.readVersion.query({
				name: file.name,
				id: shown as string,
			}),
		enabled: shown !== undefined,
		gcTime: 0,
	});
	if (!versions.data?.length) return null;
	const now = Date.now();
	const back = (id: string) =>
		trpcClient.memory.agentFiles.restore
			.mutate({ name: file.name, id })
			.then(() => {
				setShown(undefined);
				toast("Put back", { kind: "success" });
				return queryClient.invalidateQueries({
					queryKey: memoryKeys.agentFiles,
				});
			})
			.catch((cause) => toast(errorText(cause), { kind: "error" }));
	return (
		<div className="mm-af-versions">
			<h4>Earlier versions</h4>
			{versions.data.map((version) => (
				<div key={version.id}>
					<div className="mm-af-version">
						<span className="t12">
							{`${putBy(version)} · ${ago(version.at, now)} · ${formatBytes(version.size)}`}
						</span>
						<Button
							size="sm"
							onClick={() =>
								setShown(shown === version.id ? undefined : version.id)
							}
						>
							{shown === version.id ? "Hide" : "Show"}
						</Button>
						<Button size="sm" onClick={() => void back(version.id)}>
							Go back to this
						</Button>
					</div>
					{shown === version.id && content.data ? (
						"text" in content.data ? (
							<pre className="mm-af-pre">{content.data.text}</pre>
						) : (
							<p className="t12 dim">No preview for this version.</p>
						)
					) : null}
				</div>
			))}
		</div>
	);
}

export function AgentFilesPage() {
	const interval = useInFrontInterval(10_000, memoryKeys.agentFiles);
	const query = useQuery({
		queryKey: memoryKeys.agentFiles,
		queryFn: () => trpcClient.memory.agentFiles.list.query(),
		refetchInterval: interval,
	});
	const queryClient = useQueryClient();
	const toast = useToast();
	const go = useGo();
	const phone = useAppHost()?.kind === "phone";
	const [open, setOpen] = useState<Open>();
	const folder = query.data;
	const now = Date.now();
	const path = folder?.path;
	const openFiles = path
		? () => go(`/files?path=${encodeURIComponent(path)}`)
		: undefined;
	const filesButton = (variant?: "primary") =>
		openFiles ? (
			<Button variant={variant} icon="folder" onClick={openFiles}>
				Open in Files
			</Button>
		) : undefined;
	const file = folder?.files.find((f) => f.name === open?.name);

	const nameButton = (row: MemoryAgentFile) => (
		<button
			type="button"
			className="mm-af-name"
			onClick={() => setOpen({ type: "file", name: row.name })}
		>
			{visible(row.name)}
		</button>
	);

	let body: React.ReactNode;
	if (!folder)
		body = query.error ? (
			<Banner kind="error" title="The folder cannot be read">
				{errorText(query.error)}
			</Banner>
		) : (
			<Skeleton kind="rows" />
		);
	else if (!folder.available)
		body = (
			<div className="card">
				<Empty
					icon="folder"
					title="Not available"
					text="neod cannot reach your files on this system."
				/>
			</div>
		);
	else if (folder.blocked)
		body = (
			<Banner kind="warn" title="The folder cannot be used">
				“Agent files” in your home folder is a file or a link. neod does not use
				it until that is a folder or gone.
			</Banner>
		);
	else
		body = (
			<>
				<div className="mm-gap mm-af-ban">
					<Banner
						kind="info"
						action={
							<a className="btn btn-link" href="/memory/storage">
								Who may read and write
							</a>
						}
					>
						Anything here can be read by the Assistant and by Claude Code on the
						computers you allow. Do not put passwords or keys here.
					</Banner>
				</div>
				{folder.files.length === 0 ? (
					<div className="card">
						<Empty
							icon="folder"
							title="Nothing here yet"
							text="Put a file here for an agent, or ask one to save something here."
							actions={filesButton("primary")}
						/>
					</div>
				) : (
					<ResponsiveTable
						rows={folder.files}
						rowKey={(row) => row.name}
						columns={[
							{ key: "name", label: "Name", render: nameButton },
							{
								key: "by",
								label: "Put there by",
								render: (row) => (
									<span className="name-2">
										<b>{putBy(row)}</b>
										<span className="mm-af-where">{putWhere(row)}</span>
									</span>
								),
							},
							{
								key: "at",
								label: "Changed",
								render: (row) => ago(row.at, now),
							},
							{
								key: "size",
								label: "Size",
								align: "r",
								render: (row) => formatBytes(row.size),
							},
						]}
						quick={(row) => (
							<button
								type="button"
								className="icon-btn"
								aria-label={`Delete ${visible(row.name)}`}
								onClick={() => setOpen({ type: "delete", name: row.name })}
							>
								<Icon name="trash" />
							</button>
						)}
						lead={() => <Tile icon="file-text" />}
						title={nameButton}
						sub={(row) =>
							`${putBy(row)} · ${ago(row.at, now)} · ${formatBytes(row.size)}`
						}
						trail={() => null}
					/>
				)}
				<p className="t12 dim mt8">
					{folder.files.length > 0
						? `${plural(folder.files.length, "file")}, ${formatBytes(folder.bytes)}`
						: ""}
				</p>
				<p className="t12 dim mt8">
					{folder.backedUp
						? "One of your folder backups holds it. "
						: "None of your backups holds it. "}
					<a className="btn btn-link" href="/backups">
						Backups
					</a>
				</p>
			</>
		);

	return (
		<MemoryFrame
			section="files"
			title="Agent files"
			subtitle={SUBTITLE}
			phoneSubtitle="Shared with your agents."
			primary={filesButton()}
			phoneAction={
				phone && openFiles
					? {
							id: "files",
							label: "Open in Files",
							icon: "folder",
							onSelect: openFiles,
						}
					: undefined
			}
		>
			{body}
			{file && open?.type === "file" ? (
				<FileDialog
					file={file}
					onClose={() => setOpen(undefined)}
					onDelete={() => setOpen({ type: "delete", name: file.name })}
				/>
			) : null}
			{open?.type === "delete" ? (
				<ConfirmDialog
					open
					onOpenChange={(next) => !next && setOpen(undefined)}
					title={`Delete ${visible(open.name)}?`}
					danger
					confirmLabel="Move to Trash"
					message="It moves to “.trash” inside Agent files and is removed after 30 days. Agents no longer see it."
					onConfirm={async () => {
						await trpcClient.memory.agentFiles.delete.mutate({
							name: open.name,
						});
						toast("Deleted", { kind: "success" });
						void queryClient.invalidateQueries({
							queryKey: memoryKeys.agentFiles,
						});
					}}
				/>
			) : null}
		</MemoryFrame>
	);
}

function FileDialog({
	file,
	onClose,
	onDelete,
}: {
	file: MemoryAgentFile;
	onClose: () => void;
	onDelete: () => void;
}) {
	const content = useInfiniteQuery({
		// a change of the file reads it anew; what was read is dropped when the dialog closes
		queryKey: [...memoryKeys.agentFile(file.name), file.at, file.size],
		queryFn: ({ pageParam }) =>
			trpcClient.memory.agentFiles.read.query({
				name: file.name,
				...(pageParam ? { offset: pageParam } : {}),
			}),
		initialPageParam: 0,
		getNextPageParam: (last) => ("next" in last ? last.next : undefined),
		gcTime: 0,
	});
	const parts = content.data?.pages ?? [];
	const first = parts[0];

	let body: React.ReactNode;
	if (content.error && !first)
		body = (
			<Banner kind="error" title="The file cannot be read">
				{errorText(content.error)}
			</Banner>
		);
	else if (!first) body = <Skeleton kind="rows" />;
	else if ("binary" in first)
		body = (
			<Empty
				icon="file-text"
				title="No preview for this kind of file"
				text="Only text can be looked at here. Download it in Files to open it."
			/>
		);
	else if ("tooLarge" in first)
		body = (
			<Empty
				icon="file-text"
				title="Too large to preview"
				text="The preview shows files up to 1 MB. Download it in Files to read it."
			/>
		);
	else
		body = (
			<>
				<p className="t12 dim mm-gap">
					Shown as plain text. Nothing in this file is run, drawn or loaded.
				</p>
				<pre className="mm-af-pre">
					{parts.map((part) => ("text" in part ? part.text : "")).join("")}
				</pre>
				{content.hasNextPage ? (
					<Button
						size="sm"
						loading={content.isFetchingNextPage}
						onClick={() => void content.fetchNextPage()}
					>
						Show more
					</Button>
				) : null}
			</>
		);

	return (
		<Dialog
			open
			onOpenChange={(next) => !next && onClose()}
			title={visible(file.name)}
			subtitle={[
				putBy(file),
				putWhere(file),
				ago(file.at, Date.now()),
				formatBytes(file.size),
			]
				.filter(Boolean)
				.join(" · ")}
			size="lg"
			footer={
				<Button variant="danger" onClick={onDelete}>
					Delete…
				</Button>
			}
		>
			{file.session ? (
				<p className="mm-gap">
					<a className="btn btn-link" href={`/memory/c/${file.session.id}`}>
						Open the session
					</a>
				</p>
			) : null}
			{body}
			<Versions file={file} />
		</Dialog>
	);
}
