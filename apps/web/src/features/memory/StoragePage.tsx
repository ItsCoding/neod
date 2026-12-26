import type {
	MemoryDelete,
	MemoryDeleteSize,
	MemoryIndexStatus,
	MemoryKeepMonths,
	MemoryLocation,
	MemoryStorage,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";
import { useInFrontInterval } from "@/lib/visible-interval";
import { AgentRightsCard } from "./AgentRights";
import { DrawCard } from "./DrawCard";
import { ALSO_GOES, AskDialog, DeleteDialog } from "./dialogs";
import { MemoryFrame } from "./MemoryFrame";
import { deletedWords, memorySize, plural } from "./model";
import { memoryKeys, useComputers, useProjects } from "./queries";
import { RunningNotesCard } from "./RunningNotes";
import { visible } from "./safe-text";
import { TimelineSettingsCards } from "./TimelineSettings";
import { useDeleteSize } from "./use-facts-going";

const Section = ({
	title,
	children,
}: {
	title: string;
	children: ReactNode;
}) => (
	<section className="card" aria-label={title}>
		<div className="card-h">
			<h2 className="card-title">{title}</h2>
		</div>
		<div className="card-b">{children}</div>
	</section>
);

const KEEP: [string, string][] = [
	["3", "3 months"],
	["6", "6 months"],
	["12", "12 months"],
	["24", "24 months"],
	["0", "No limit"],
];
const keepOf = (value: string) =>
	(value === "0" ? null : Number(value)) as MemoryKeepMonths;

type Mode = "project" | "device" | "age";
const AGES: [string, string][] = [
	["1", "Older than 1 month"],
	["3", "Older than 3 months"],
	["6", "Older than 6 months"],
	["all", "Everything"],
];

/** What the chosen deletion is, as the server takes it. */
function deletionOf(mode: Mode, value: string): MemoryDelete | null {
	if (value === "") return null;
	if (mode === "project") return { by: "project", project: value };
	if (mode === "device") return { by: "device", device: value };
	return value === "all"
		? { by: "everything" }
		: { by: "age", months: Number(value) as 1 | 3 | 6 };
}

const KEEP_SENDING = "Computers that say Yes keep sending new conversations.";
const noteOf: Record<MemoryDelete["by"], string | undefined> = {
	project: `${ALSO_GOES.project} ${KEEP_SENDING}`,
	device: `${ALSO_GOES.device} ${KEEP_SENDING}`,
	everything: ALSO_GOES.everything,
	age: undefined,
};

/** How often while a move or an export runs, and how long to look out for one after asking. */
const BUSY_MS = 1_000;
const AFTER_ASKING_MS = 6_000;
const IDLE_MS = 15_000;
const INDEXING_MS = 5_000;

/** The search index still changes: something is left to take in, to download or to rebuild. */
const indexing = ({ index, rebuildPercent }: MemoryStorage) =>
	rebuildPercent !== null ||
	index.rowsLeft > 0 ||
	index.meaningLeft > 0 ||
	index.model.state === "downloading";

function useStorage(expectUntil: number) {
	const interval = useInFrontInterval(IDLE_MS, memoryKeys.storage);
	return useQuery({
		queryKey: memoryKeys.storage,
		queryFn: () => trpcClient.memory.storage.get.query(),
		refetchInterval: (query) => {
			if (interval === false) return false;
			const data = query.state.data;
			const busy =
				data?.move?.running === true ||
				(data?.exportPercent ?? null) !== null ||
				Date.now() < expectUntil;
			if (busy) return BUSY_MS;
			return data && indexing(data) ? INDEXING_MS : interval;
		},
	});
}

const download = (url: string) => {
	const link = document.createElement("a");
	link.href = url;
	link.download = "";
	document.body.append(link);
	link.click();
	link.remove();
};

type ModelStatus = MemoryIndexStatus["model"];

const count = (n: number) => n.toLocaleString("en-US");

/** A time only when the server measured a rate. */
function timeLeft(seconds: number | null) {
	if (seconds === null) return "estimating the time left";
	if (seconds < 60) return "less than a minute left";
	if (seconds < 3600) {
		const minutes = Math.round(seconds / 60);
		return `about ${plural(minutes, "minute")} left`;
	}
	return `about ${plural(Math.round(seconds / 3600), "hour")} left`;
}

const PAUSED = {
	"disk-full": "Paused: neod’s disk is almost full. It goes on by itself.",
	"hardware-check":
		"Paused while the hardware check runs. It goes on by itself.",
	unavailable:
		"Search is not running, neither by words nor by meaning. neod goes on trying. On the server, systemctl status neo-memory.socket and journalctl -u neo-memory say why.",
} as const;

const FAILED = {
	network:
		"The search model could not be downloaded: huggingface.co cannot be reached. neod tries again.",
	checksum:
		"The search model could not be downloaded: what arrived is not the expected file.",
	"disk-full":
		"The search model could not be downloaded: neod’s disk has too little room. neod tries again.",
} as const;

function modelLine({ state, doneBytes, totalBytes, reason }: ModelStatus) {
	const mb = (bytes: number) => Math.round(bytes / 1_000_000);
	if (state === "downloading")
		return `Downloading the search model, ${mb(doneBytes)} of ${mb(totalBytes)} MB.`;
	if (state === "failed") return FAILED[reason ?? "network"];
	if (state === "missing")
		return "The search model is not on neod yet. It is downloaded once the search index runs.";
	return null;
}

function IndexStatus({ storage }: { storage: MemoryStorage }) {
	const { index, indexBytes } = storage;
	const lines = [
		index.paused ? PAUSED[index.paused] : null,
		modelLine(index.model),
		index.rowsLeft > 0
			? `Indexing: ${count(index.rowsLeft)} messages left.`
			: null,
		index.rowsLeft === 0 && index.meaningLeft > 0
			? `Everything can be found by words. Search by meaning: ${count(index.meaningLeft)} pieces left, ${timeLeft(index.secondsLeft)}.`
			: null,
		index.setAside > 0
			? `${plural(index.setAside, "conversation")} could not be indexed. neod tries them again when it restarts.`
			: null,
	].filter((line) => line !== null);
	return (
		<div className="mm-gap">
			<p className="t12 dim">
				The search index takes {memorySize(indexBytes)} on neod’s disk.
			</p>
			{lines.map((line) => (
				<p className="muted mt8" key={line} role="status">
					{line}
				</p>
			))}
		</div>
	);
}

export function StoragePage() {
	const [expectUntil, setExpectUntil] = useState(0);
	const query = useStorage(expectUntil);
	const storage = query.data;
	return (
		<MemoryFrame
			section="storage"
			title="Storage and settings"
			phoneTitle="Storage"
		>
			{storage ? (
				<Cards
					storage={storage}
					expect={() => setExpectUntil(Date.now() + AFTER_ASKING_MS)}
				/>
			) : query.error ? (
				<Banner kind="error" title="Memory cannot be read">
					{errorText(query.error)}
				</Banner>
			) : (
				<Skeleton kind="rows" />
			)}
		</MemoryFrame>
	);
}

type Open =
	| { type: "move"; to: MemoryLocation }
	| { type: "keep"; months: MemoryKeepMonths; size: MemoryDeleteSize }
	| {
			type: "delete";
			what: MemoryDelete;
			title: string;
			size: MemoryDeleteSize;
	  };

function Cards({
	storage,
	expect,
}: {
	storage: MemoryStorage;
	expect: () => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [open, setOpen] = useState<Open>();
	const [busy, setBusy] = useState(false);
	const [job, setJob] = useState<string>();
	const [mode, setMode] = useState<Mode>("project");
	const [value, setValue] = useState("");
	const projects = useProjects().data ?? [];
	const computers = useComputers().data ?? [];

	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: memoryKeys.all });
	const rebuild = async () => {
		try {
			await trpcClient.memory.storage.rebuild.mutate();
			expect();
			await refresh();
		} catch (error) {
			toast(errorText(error), { kind: "error" });
		}
	};
	useWatchJob(job, {
		invalidate: [memoryKeys.storage],
		onDone: (done) => {
			setJob(undefined);
			if (done.state === "succeeded")
				toast("Conversations moved", { kind: "success" });
			else if (done.state !== "cancelled")
				toast("The move did not finish", {
					kind: "error",
					sub: done.message || undefined,
				});
		},
	});

	const change = async (run: () => Promise<void>) => {
		setBusy(true);
		try {
			await run();
		} catch (cause) {
			if (!isConfirmCancelled(cause))
				toast(errorText(cause), { kind: "error" });
		} finally {
			setBusy(false);
			void refresh();
		}
	};

	const move = (to: MemoryLocation) => {
		setOpen(undefined);
		return change(async () => {
			const made = await trpcClient.memory.storage.move.mutate({ to });
			expect();
			setJob(made.job);
		});
	};
	const stop = () =>
		change(async () => {
			await trpcClient.memory.storage.stopMove.mutate();
			setJob(undefined);
			toast("Move stopped", {
				kind: "success",
				sub: "Everything stays where it was.",
			});
		});
	const setKeep = async (months: MemoryKeepMonths) => {
		queryClient.setQueryData(
			memoryKeys.storage,
			await trpcClient.memory.storage.setKeep.mutate({ keepMonths: months }),
		);
	};
	const chooseKeep = (chosen: string) => {
		const months = keepOf(chosen);
		return change(async () => {
			const size = await trpcClient.memory.storage.keepSize.query({
				keepMonths: months,
			});
			if (size.sessions > 0 || size.notes > 0 || size.summaries > 0)
				return setOpen({ type: "keep", months, size });
			await setKeep(months);
			toast("Saved", { kind: "success" });
		});
	};
	const exportAll = () =>
		change(async () => {
			const link = await retryAfterConfirm(() =>
				trpcClient.memory.storage.export.mutate(),
			);
			expect();
			download(link.url);
		});

	const { sessions, bytes } = storage;
	const moving = storage.move;
	const where = storage.settings.location;

	const options: [string, string][] =
		mode === "project"
			? projects.filter((p) => p.sessions > 0).map((p) => [p.id, p.name])
			: mode === "device"
				? computers.filter((c) => c.sessions > 0).map((c) => [c.id, c.name])
				: sessions > 0
					? AGES
					: [];
	const chosen = options.some(([v]) => v === value) ? value : "";
	const what = deletionOf(mode, chosen);
	const size = useDeleteSize(what).data;
	const label = options.find(([v]) => v === chosen)?.[1] ?? "";
	const askDelete = () => {
		if (!what || !size) return;
		const title =
			what.by === "everything"
				? "Delete all conversations?"
				: what.by === "age"
					? `Delete conversations ${label.toLowerCase()}?`
					: `Delete conversations from ${visible(label)}?`;
		setOpen({ type: "delete", what, title, size });
	};

	return (
		<div className="stack-16">
			<DrawCard />
			<RunningNotesCard />
			<Section title="Size">
				<div className="mm-stats">
					<div>
						<span>Conversations</span>
						<b className="num">{memorySize(bytes)}</b>
						<small>{plural(sessions, "session")}, compressed</small>
					</div>
					<div>
						<span>Search index</span>
						<b className="num">{memorySize(storage.indexBytes)}</b>
						<small>Can be rebuilt, not backed up</small>
					</div>
				</div>
			</Section>

			<Section title="Where conversations are stored">
				{moving ? (
					<>
						<Progress
							label={
								moving.to === "nas"
									? "Moving to the NAS"
									: "Moving to neod’s disk"
							}
							value={moving.doneBytes}
							max={Math.max(1, moving.totalBytes)}
							right={`${memorySize(moving.doneBytes)} of ${memorySize(moving.totalBytes)}`}
						/>
						<p className="t12 dim mt8">
							{moving.running
								? "Search keeps working. You can close this window."
								: "The move did not finish. neod goes on with it at its next start, or when you try again."}
						</p>
						<div className="row g8 mt12">
							{moving.running ? null : (
								<Button
									size="sm"
									disabled={busy}
									onClick={() => void move(moving.to)}
								>
									Try again
								</Button>
							)}
							<Button size="sm" disabled={busy} onClick={() => void stop()}>
								Stop
							</Button>
						</div>
					</>
				) : where === "disk" ? (
					<>
						<div className="row g12 wrap-f">
							<span className="tile">
								<Icon name="hard-drive" />
							</span>
							<div className="name-2 grow mm-flex-text">
								<b>neod’s own disk</b>
								<span className="mm-wrap">
									{storage.freeBytes === null
										? "Free space unknown"
										: `${formatBytes(storage.freeBytes)} free`}
								</span>
							</div>
							{storage.nasFolder === null ? null : (
								<Button
									disabled={busy}
									onClick={() => setOpen({ type: "move", to: "nas" })}
								>
									Move to the NAS…
								</Button>
							)}
						</div>
						{storage.nasFolder === null ? (
							<p className="t12 dim mt12">
								No NAS is set up. With one, the conversations can be kept there,
								encrypted.
							</p>
						) : null}
					</>
				) : (
					<>
						<div className="row g12 wrap-f">
							<span className="tile">
								<Icon name="server" />
							</span>
							<div className="name-2 grow mm-flex-text">
								<b>NAS</b>
								<span className="mm-wrap mono">{storage.nasFolder ?? ""}</span>
							</div>
							<Button
								disabled={busy}
								onClick={() => setOpen({ type: "move", to: "disk" })}
							>
								Move back to neod’s disk…
							</Button>
						</div>
						<p className="t12 dim mt12">
							Encrypted by neod. The files can’t be opened directly on the NAS;
							use Export for that.
						</p>
					</>
				)}
				{storage.left ? (
					<p className="t12 dim mt12">
						{storage.left.files === 1
							? `1 file (${formatBytes(storage.left.bytes)}) on the old place is unknown to neod and was left there.`
							: `${storage.left.files} files (${formatBytes(storage.left.bytes)}) on the old place are unknown to neod and were left there.`}
					</p>
				) : null}
			</Section>

			<Section title="Keep conversations">
				<div className="mm-set">
					<p className="muted">
						Older ones are deleted, from storage and from the search index.
						Facts stay.
					</p>
					<span className="select mm-select">
						<select
							className="control"
							aria-label="Keep conversations for"
							disabled={busy}
							value={String(storage.settings.keepMonths ?? 0)}
							onChange={(event) => void chooseKeep(event.target.value)}
						>
							{KEEP.map(([v, l]) => (
								<option key={v} value={v}>
									{l}
								</option>
							))}
						</select>
					</span>
				</div>
			</Section>

			<Section title="Search index">
				<IndexStatus storage={storage} />
				{storage.rebuildPercent === null ? (
					<div className="mm-set">
						<p className="muted">
							Rebuild it if results look wrong or incomplete. With many
							conversations this takes hours; search keeps working.
						</p>
						<Button
							icon="refresh"
							disabled={busy || storage.index.model.state !== "ready"}
							onClick={() => void rebuild()}
						>
							Rebuild index
						</Button>
					</div>
				) : (
					<>
						<Progress
							label="Rebuilding"
							value={storage.rebuildPercent}
							right={`${Math.round(storage.rebuildPercent)}%`}
						/>
						<p className="t12 dim mt8">
							With many conversations this takes hours; search keeps working.{" "}
							<a className="btn btn-link" href="/memory">
								Go to search
							</a>
						</p>
					</>
				)}
			</Section>

			<Section title="Export">
				{storage.exportPercent === null ? (
					<div className="mm-set">
						<p className="muted">
							All conversations, facts with their history and settings of Memory
							in one file, without encryption. Keep it somewhere safe. Text of
							“Only facts” sessions is never in it.
						</p>
						<Button
							icon="download"
							disabled={busy || sessions === 0}
							onClick={() => void exportAll()}
						>
							Export everything
						</Button>
					</div>
				) : (
					<>
						<Progress
							label="Downloading the export"
							value={storage.exportPercent}
							right={`${Math.round(storage.exportPercent)}%`}
						/>
						<p className="t12 dim mt8">
							The file holds your conversations without encryption. Keep it
							somewhere safe.
						</p>
					</>
				)}
			</Section>

			<Section title="Delete conversations">
				<Segmented
					size="md"
					label="Delete by"
					value={mode}
					onValueChange={(next) => {
						setMode(next as Mode);
						setValue("");
					}}
					options={[
						{ value: "project", label: "By project" },
						{ value: "device", label: "By computer" },
						{ value: "age", label: "By age" },
					]}
				/>
				<div className="mm-del mt12">
					<span className="select">
						<select
							className="control"
							aria-label="What to delete"
							value={chosen}
							onChange={(event) => setValue(event.target.value)}
						>
							<option value="">
								{mode === "project"
									? "Choose a project"
									: mode === "device"
										? "Choose a computer"
										: "Choose an age"}
							</option>
							{options.map(([v, l]) => (
								<option key={v} value={v}>
									{visible(l)}
								</option>
							))}
						</select>
					</span>
					<Button
						variant="danger"
						icon="trash"
						disabled={
							!what ||
							!(size?.sessions || size?.facts || size?.notes || size?.summaries)
						}
						onClick={askDelete}
					>
						Delete…
					</Button>
				</div>
				<p className="t12 dim mt8">
					{what && size
						? `${plural(size.sessions, "session")}, ${memorySize(size.bytes)}`
						: "Nothing chosen"}
				</p>
			</Section>

			<TimelineSettingsCards />

			<AgentRightsCard />

			<Banner title="Secrets">
				Known forms of keys, tokens, passwords and private keys, and what the
				project’s .env files and key files hold, are removed on the computer
				before anything is sent. Of a command that reaches another folder, only
				the program’s name is sent. This finds much, not everything: a value
				that a program changed or split, that stands in a picture, or that is
				only in a file with an ordinary name can still go. An answer that quotes
				any other file Claude read is sent as it was written.
			</Banner>
			{storage.tooLarge?.length ? (
				<Banner kind="warn" title="Projects too large to look through">
					{storage.tooLarge
						.map((one) => `${visible(one.project)} on ${visible(one.computer)}`)
						.join(", ")}
					. Not every folder could be searched for .env and key files, so of
					commands only the program’s name is sent. Messages, answers and file
					changes are sent; what such a file holds is found in them by its form
					and name only.
				</Banner>
			) : null}
			{storage.waits?.length ? (
				<Banner kind="warn" title="Projects that wait on their computer">
					{storage.waits
						.map((one) => `${visible(one.project)} on ${visible(one.computer)}`)
						.join(", ")}
					. A folder of the project is gone, empty or replaced, or a file in it
					cannot be read, so what was written there is not sent for now. Claude
					Code says there which folder it is. No for the project ends the
					waiting.
				</Banner>
			) : null}

			{open?.type === "move" ? (
				open.to === "nas" ? (
					<AskDialog
						title="Move conversations to the NAS?"
						subtitle={`${memorySize(bytes)}, ${storage.nasFolder ?? ""}`}
						icon="server"
						confirm="Move to the NAS"
						onConfirm={() => void move("nas")}
						onClose={() => setOpen(undefined)}
					>
						<Banner title="Encrypted on the NAS">
							neod encrypts the conversations there. The key stays on neod and
							is part of neod’s encrypted backup.
						</Banner>
						<p className="mm-p mt12">
							The files can’t be opened directly on the NAS. Use Export for
							that.
						</p>
						<p className="mm-p">
							The search index stays on neod’s disk. When the NAS is off, search
							shows passages but cannot open the whole conversation.
						</p>
					</AskDialog>
				) : (
					<AskDialog
						title="Move back to neod’s disk?"
						icon="hard-drive"
						confirm="Move"
						onConfirm={() => void move("disk")}
						onClose={() => setOpen(undefined)}
					>
						<p className="mm-p">
							{memorySize(bytes)} are copied to neod’s disk and removed from the
							NAS. Search keeps working.
						</p>
					</AskDialog>
				)
			) : null}
			{open?.type === "keep" ? (
				<DeleteDialog
					title={
						open.months === null
							? "Keep conversations without limit?"
							: `Keep conversations for ${open.months} months?`
					}
					sessions={open.size.sessions}
					bytes={open.size.bytes}
					notes={open.size.notes}
					summaries={open.size.summaries}
					paragraphs={open.size.paragraphs}
					pages={open.size.pages}
					mine={open.size.mine}
					taken={open.size.taken}
					note="They are older than that and are deleted now."
					run={() => setKeep(open.months)}
					onClose={() => setOpen(undefined)}
					onDone={() => {
						setOpen(undefined);
						toast(`Deleted ${plural(open.size.sessions, "session")}`, {
							kind: "success",
						});
						void refresh();
					}}
				/>
			) : null}
			{open?.type === "delete" ? (
				<DeleteDialog
					title={open.title}
					{...open.size}
					whole={open.what.by === "project"}
					note={noteOf[open.what.by]}
					typed={open.what.by === "everything"}
					choose={
						open.what.by === "everything" ||
						(open.what.by === "project" && !open.what.devices)
					}
					run={(choice) =>
						trpcClient.memory.storage.delete.mutate({ ...open.what, ...choice })
					}
					onClose={() => setOpen(undefined)}
					onDone={() => {
						setOpen(undefined);
						setValue("");
						toast(deletedWords(open.size), { kind: "success" });
						void refresh();
					}}
				/>
			) : null}
		</div>
	);
}
