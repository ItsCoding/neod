import {
	MEMORY_IMPORT_DEVICE,
	MEMORY_IMPORT_ZIP_MAX,
	type MemoryChatSource,
	type MemoryImportPreview,
	type MemoryImportReport,
	type MemoryImportStatus,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Select, Switch } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import {
	calendarDay,
	calendarWords,
	formatBytes,
	formatDate,
} from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import {
	type ChatUpload,
	resetChatUpload,
	uploadChats,
	useChatUpload,
} from "./chat-upload";
import { DeleteDialog } from "./dialogs";
import { plural } from "./model";
import { memoryKeys, useImportStatus, useProjects } from "./queries";
import { visible } from "./safe-text";
import { useDeleteSize } from "./use-facts-going";
import { useFocusBack } from "./use-focus-back";

// Web chats from a ZIP: choose it, say where the chats belong, see what came in, and take it away again. The monthly
// reminder, off at first.

const count = new Intl.NumberFormat("en-US");
const SERVICE: Record<MemoryChatSource, string> = {
	chatgpt: "ChatGPT",
	"claude-web": "claude.ai",
};
const month = (at: number) =>
	calendarWords(calendarDay(at), { month: "long", year: "numeric" });

const Row = ({
	title,
	children,
	actions,
	icon,
}: {
	title: ReactNode;
	children?: ReactNode;
	actions?: ReactNode;
	icon?: ReactNode;
}) => (
	<div className="mm-imp-row">
		{icon}
		<div className="mm-imp-main">
			<b>{title}</b>
			{children}
		</div>
		{actions ? <div className="mm-imp-acts">{actions}</div> : null}
	</div>
);

/** What one import did, in numbers. */
function Report({ report }: { report: MemoryImportReport }) {
	const left: [number, string][] = [
		[report.left.deleted, "that you deleted"],
		[report.left.old, "older than neod keeps"],
		[report.left.empty, "with nothing in them"],
		[report.left.blocked, "in a project answered No"],
		[report.left.tooLarge, "too large to read"],
	];
	const out = left
		.filter(([n]) => n > 0)
		.map(([n, why]) => `${count.format(n)} ${why}`);
	if (report.attachments > 0)
		out.push(`${plural(report.attachments, "file")} that were part of chats`);
	const kv: [string, string][] = [
		[
			"Imported",
			`${plural(report.added, "new chat")}, ${count.format(report.messages)} messages${report.updated > 0 ? `; ${count.format(report.updated)} had new messages` : ""}`,
		],
		...(report.unchanged > 0
			? [
					["Were here already", count.format(report.unchanged)] as [
						string,
						string,
					],
				]
			: []),
		...(out.length > 0
			? [["Left out", out.join(", ")] as [string, string]]
			: []),
	];
	return (
		<>
			<Row title={`Last import from ${SERVICE[report.source]}`}>
				<span>{formatDate(report.at)}</span>
			</Row>
			<dl className="mm-imp-kv">
				{kv.map(([term, value]) => (
					<div key={term} style={{ display: "contents" }}>
						<dt>{term}</dt>
						<dd>{value}</dd>
					</div>
				))}
			</dl>
		</>
	);
}

const STOPPED = {
	cancelled: "You stopped it.",
	deletion: "It stopped because something was deleted.",
	storage: "neod had no room for it.",
	failed: "It did not work.",
};

/** Where neod is with the file, as far as it says. */
function State({
	status,
	upload,
	onChoose,
	onCancel,
}: {
	status: MemoryImportStatus;
	upload: ChatUpload | null;
	onChoose: () => void;
	onCancel: () => void;
}) {
	const cancel = (label: string) => (
		<Button size="sm" onClick={onCancel}>
			{label}
		</Button>
	);
	const busy = (title: string, percent: number, label: string) => (
		<Row title={title} actions={cancel(label)}>
			<Progress
				label={title}
				value={percent}
				right={`${Math.round(percent)}%`}
			/>
			<span>You can go to another screen meanwhile.</span>
		</Row>
	);
	if (upload && !upload.error && upload.sent < upload.size)
		return busy(
			`Sending ${visible(upload.name)}`,
			(upload.sent / upload.size) * 100,
			"Cancel",
		);
	if (upload?.error)
		return (
			<Banner kind="error" title="The file did not arrive">
				{upload.error}
			</Banner>
		);
	switch (status.state) {
		case "uploading":
			return busy("Receiving a file", status.percent, "Cancel");
		case "checking":
			return busy("Looking through the file", status.percent, "Cancel");
		case "importing":
			return busy("Importing the chats", status.percent, "Stop");
		case "ready":
			return (
				<Row
					title="The file is ready"
					actions={
						<>
							<Button size="sm" variant="primary" onClick={onChoose}>
								Choose where they belong…
							</Button>
							{cancel("Cancel")}
						</>
					}
				>
					<span>Nothing is stored yet.</span>
				</Row>
			);
		case "refused":
			return (
				<Banner kind="error" title="neod did not take the file">
					{status.message}
				</Banner>
			);
		case "stopped":
			return (
				<Banner kind="warn" title="The import stopped">
					{status.reason ? `${STOPPED[status.reason]} ` : ""}Importing the same
					file again adds what is missing.
				</Banner>
			);
		default:
			return null;
	}
}

function ChatsDialog({
	preview,
	file,
	onStart,
	onCancel,
	onClose,
}: {
	preview: MemoryImportPreview;
	/** The file as this browser chose it; absent where another chose it. */
	file: ChatUpload | null;
	onStart: (project: string | null) => Promise<void>;
	onCancel: () => void;
	onClose: () => void;
}) {
	const projects = useProjects().data ?? [];
	const [project, setProject] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const source = SERVICE[preview.source];
	const out = [
		preview.attachments > 0
			? `Pictures and files in them are left out (${count.format(preview.attachments)}).`
			: "",
		preview.tooLarge > 0
			? `${plural(preview.tooLarge, "chat")} too large to read ${preview.tooLarge === 1 ? "is" : "are"} left out.`
			: "",
		preview.otherVersions > 0
			? "Of an edited or repeated message only the version shown last is taken."
			: "",
		preview.otherParts > 0 ? "Tool calls and reasoning are left out." : "",
	].filter(Boolean);
	const start = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await onStart(project || null);
		} catch (cause) {
			setError(errorText(cause));
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={`Import ${source} chats`}
			subtitle={
				file ? `${visible(file.name)}, ${formatBytes(file.size)}` : undefined
			}
			footer={
				<>
					<Button onClick={onCancel} disabled={busy}>
						Cancel import
					</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={preview.chats === 0}
						onClick={() => void start()}
					>
						Import {plural(preview.chats, "chat")}
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<p className="mm-p">
					<b>{plural(preview.chats, "chat")}</b> from {month(preview.firstAt)}{" "}
					to {month(preview.lastAt)}. {out.join(" ")}
				</p>
				<Field label="Where they belong" htmlFor="mm-chats-to">
					<Select
						id="mm-chats-to"
						value={project}
						disabled={busy}
						onChange={(event) => setProject(event.target.value)}
						options={[
							{ value: "", label: "Only your own memory, no project" },
							...projects
								.filter((p) => !p.blocked)
								.map((p) => ({ value: p.id, label: visible(p.name) })),
						]}
					/>
				</Field>
				<p className="mm-p">
					The Assistant can search and read these chats. What it reads goes to
					the model when you ask it something.
				</p>
				<p className="mm-p">
					{project
						? "A computer that sends to this project will then see only what it sent itself: not these chats, not facts that no computer sent, and not the project’s name, until you give it this project."
						: "Without a project they are kept under “Web chats”, which no computer reads unless you allow it under Computers."}
				</p>
				<p className="mm-p dim">
					neod deletes its copy of the ZIP file after the import. The file you
					downloaded stays where it is.
				</p>
				{error ? (
					<Banner kind="error" title="Not started">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

/** What neod holds of one service, with the way to take it away. */
function Imported({ source }: { source: MemoryChatSource }) {
	const what = { by: "device" as const, device: MEMORY_IMPORT_DEVICE[source] };
	const size = useDeleteSize(what).data;
	const [asked, setAsked] = useState(false);
	useFocusBack(asked);
	const queryClient = useQueryClient();
	const toast = useToast();
	if (!size || size.sessions === 0) return null;
	return (
		<>
			<Row
				title={`${plural(size.sessions, "chat")} from ${SERVICE[source]}`}
				actions={
					<Button size="sm" variant="danger" onClick={() => setAsked(true)}>
						Remove…
					</Button>
				}
			>
				<span>{formatBytes(size.bytes)}</span>
			</Row>
			{asked ? (
				<DeleteDialog
					title={`Remove all chats from ${SERVICE[source]}?`}
					{...size}
					run={() => trpcClient.memory.storage.delete.mutate(what)}
					onClose={() => setAsked(false)}
					onDone={() => {
						setAsked(false);
						toast("Removed", { kind: "success" });
						void queryClient.invalidateQueries({ queryKey: memoryKeys.all });
					}}
				/>
			) : null}
		</>
	);
}

function Reminder() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const query = useQuery({
		queryKey: memoryKeys.reminder,
		queryFn: () => trpcClient.memory.imports.reminder.query(),
	});
	const reminder = query.data;
	if (!reminder) return null;
	const save = async (run: () => Promise<unknown>) => {
		try {
			await run();
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
		}
		await queryClient.invalidateQueries({ queryKey: memoryKeys.reminder });
	};
	return (
		<>
			<div className="mm-imp-row">
				<div className="mm-imp-main">
					<Switch
						label="Remind me every month"
						desc="A line under Attention on Home, a month after the last import."
						checked={reminder.on}
						onChange={(event) =>
							void save(() =>
								trpcClient.memory.imports.setReminder.mutate({
									on: event.target.checked,
								}),
							)
						}
					/>
				</div>
			</div>
			{reminder.due ? (
				<Row
					title="It is a month since the last import"
					actions={
						<Button
							size="sm"
							onClick={() =>
								void save(() => trpcClient.memory.imports.reminderDone.mutate())
							}
						>
							Not this month
						</Button>
					}
				/>
			) : null}
		</>
	);
}

export function ChatImportCard() {
	const query = useImportStatus();
	const status = query.data;
	const upload = useChatUpload();
	const queryClient = useQueryClient();
	const toast = useToast();
	const input = useRef<HTMLInputElement>(null);
	// the window for where they belong; closing it keeps the file
	const [open, setOpen] = useState(true);
	const [tooBig, setTooBig] = useState(false);

	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: memoryKeys.imports });
	// an ended import brought conversations: the lists are read again
	const done = status?.state === "done";
	useEffect(() => {
		if (!done) return;
		resetChatUpload();
		void queryClient.invalidateQueries({ queryKey: memoryKeys.all });
	}, [done, queryClient]);

	const choose = (file: File | undefined) => {
		if (!file) return;
		setTooBig(file.size > MEMORY_IMPORT_ZIP_MAX);
		if (file.size > MEMORY_IMPORT_ZIP_MAX) return;
		setOpen(true);
		void uploadChats(file, () => void refresh()).then(refresh);
	};
	const cancel = async () => {
		resetChatUpload();
		try {
			await trpcClient.memory.imports.cancel.mutate();
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
		}
		await refresh();
	};
	const start = async (project: string | null) => {
		if (!status?.id) return;
		await trpcClient.memory.imports.start.mutate({ id: status.id, project });
		await refresh();
	};
	const running =
		(!!upload && !upload.error && upload.sent < upload.size) ||
		["uploading", "checking", "ready", "importing"].includes(
			status?.state ?? "",
		);

	return (
		<section className="card" aria-label="Web chats">
			<div className="card-h">
				<h2 className="card-title">Web chats</h2>
			</div>
			<div className="card-b flush">
				<Row
					icon={<Icon name="message-square" />}
					title="ChatGPT or Claude chats"
					actions={
						<Button
							size="sm"
							disabled={running || !status}
							onClick={() => input.current?.click()}
						>
							Choose ZIP
						</Button>
					}
				>
					<span>
						Ask for your export in the settings of{" "}
						<a href="https://chatgpt.com/" target="_blank" rel="noreferrer">
							ChatGPT
						</a>{" "}
						or{" "}
						<a href="https://claude.ai/" target="_blank" rel="noreferrer">
							claude.ai
						</a>
						, then choose the ZIP file here.
					</span>
				</Row>
				<input
					ref={input}
					type="file"
					accept=".zip,application/zip"
					className="sr-only"
					tabIndex={-1}
					aria-label="Export ZIP file"
					onChange={(event) => {
						choose(event.target.files?.[0]);
						event.target.value = "";
					}}
				/>
				{tooBig ? (
					<Banner kind="error" title="The file is too large">
						neod takes a ZIP file of at most{" "}
						{formatBytes(MEMORY_IMPORT_ZIP_MAX)}.
					</Banner>
				) : null}
				{query.error && !status ? (
					<Banner
						kind="error"
						title="The import cannot be read"
						action={
							<Button size="sm" onClick={() => void query.refetch()}>
								Try again
							</Button>
						}
					>
						{errorText(query.error)}
					</Banner>
				) : null}
				{status ? (
					<State
						status={status}
						upload={upload}
						onChoose={() => setOpen(true)}
						onCancel={() => void cancel()}
					/>
				) : null}
				{status?.report ? <Report report={status.report} /> : null}
				<Imported source="chatgpt" />
				<Imported source="claude-web" />
				<Reminder />
			</div>
			{open && status?.state === "ready" && status.preview ? (
				<ChatsDialog
					preview={status.preview}
					file={upload}
					onStart={start}
					onCancel={() => void cancel()}
					onClose={() => setOpen(false)}
				/>
			) : null}
		</section>
	);
}
