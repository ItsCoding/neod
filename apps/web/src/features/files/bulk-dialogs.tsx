import type { FileEntry, FilePlace } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { errorText } from "@/features/settings/format";
import { type BatchResult, CROSS_SIDE_MESSAGE, sideOf } from "./bulk";
import type { FilesApi } from "./client";
import { Question } from "./dialogs";
import { FolderRows } from "./parts/FolderRows";
import { PathCrumbs } from "./parts/PathCrumbs";
import { baseName, isFolder, joinPath, nameProblem, parentOf } from "./paths";
import { PlaceSelect } from "./places";

const SHOWN = 6;
/** The server's sentence for a name that is taken. */
const TAKEN = "Already exists";

/** The names of what a bulk action is about: the first few, then how many more. */
function NameList({ names }: { names: readonly string[] }) {
	return (
		<ul className="fb-bulk-names">
			{names.slice(0, SHOWN).map((name) => (
				<li key={name} className="mono">
					{name}
				</li>
			))}
			{names.length > SHOWN ? (
				<li className="muted">and {names.length - SHOWN} more</li>
			) : null}
		</ul>
	);
}

/**
 * What went wrong for the items that failed, one line each (the first few). What a saved server's refusal held back is said
 * once, with "Try again" for all of it.
 */
function Failures({
	results,
	busy,
	onRetry,
}: {
	results: readonly BatchResult[];
	busy: boolean;
	onRetry: (names: string[]) => void;
}) {
	const held = results.filter((r) => r.refused);
	const failed = results.filter((r) => !r.ok && !r.refused);
	return (
		<>
			{held[0] ? (
				<Banner
					kind="error"
					title={held[0].error}
					action={
						<Button
							size="sm"
							loading={busy}
							onClick={() => onRetry(held.map((r) => r.name))}
						>
							Try again
						</Button>
					}
				>
					{held.length === 1
						? "1 item was not done."
						: `${held.length} items were not done.`}
				</Banner>
			) : null}
			{/* the list follows its banner: a banner's text is a paragraph, which holds no list */}
			{failed.length > 0 ? (
				<>
					<Banner kind="error">
						{failed.length === 1
							? "1 item could not be done:"
							: `${failed.length} items could not be done:`}
					</Banner>
					<ul className="fb-bulk-names">
						{failed.slice(0, SHOWN).map((r) => (
							<li key={r.name}>
								<span className="mono">{r.name}</span>: {r.error}
							</li>
						))}
						{failed.length > SHOWN ? (
							<li>and {failed.length - SHOWN} more</li>
						) : null}
					</ul>
				</>
			) : null}
		</>
	);
}

/** One batch of a dialog and the further tries of it: the dialog closes by itself once everything is done. */
function useBatch(
	run: (
		names: readonly string[],
		onProgress: (done: number) => void,
	) => Promise<BatchResult[]>,
	onClose: (results: BatchResult[]) => void,
) {
	const [busy, setBusy] = useState(false);
	const [done, setDone] = useState(0);
	const [total, setTotal] = useState(0);
	const [results, setResults] = useState<BatchResult[] | null>(null);
	const start = async (names: readonly string[]) => {
		setBusy(true);
		setDone(0);
		setTotal(names.length);
		const outcome = await run(names, setDone);
		setBusy(false);
		// the items of the last try are replaced by their new outcome; other names (a copy that was renamed) stand alone
		const all = results?.some((r) => names.includes(r.name))
			? results.map((r) => outcome.find((o) => o.name === r.name) ?? r)
			: outcome;
		if (all.every((r) => r.ok)) onClose(all);
		else setResults(all);
	};
	return { busy, done, total, results, start };
}

/**
 * Deleting what is ticked: one confirmation with the number and the first names. A folder is deleted with everything in it,
 * so when the choice holds one the number is typed too.
 */
export function BulkDeleteDialog({
	names,
	entries,
	warning,
	checking = false,
	onConfirm,
	onClose,
}: {
	names: readonly string[];
	entries: ReadonlyMap<string, FileEntry>;
	/** What deleting could break. */
	warning?: string;
	/** That is still being asked. */
	checking?: boolean;
	onConfirm: (
		names: readonly string[],
		onProgress: (done: number) => void,
	) => Promise<BatchResult[]>;
	onClose: (results: BatchResult[] | null) => void;
}) {
	const folders = names.filter((n) => entries.get(n)?.type === "dir").length;
	const [typed, setTyped] = useState("");
	const { busy, done, total, results, start } = useBatch(onConfirm, onClose);
	const blocked = folders > 0 && typed.trim() !== String(names.length);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (blocked || busy || checking) return;
		await start(names);
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose(results)}
			title={`Delete ${names.length} ${names.length === 1 ? "item" : "items"}?`}
			icon="alert-triangle"
			tone="bad"
			size="sm"
			footer={
				results ? (
					<Button onClick={() => onClose(results)}>Close</Button>
				) : (
					<>
						<Button onClick={() => onClose(null)} disabled={busy}>
							Cancel
						</Button>
						<Button
							type="submit"
							form="fb-bulk-delete-form"
							variant="danger"
							solid
							loading={busy || checking}
							disabled={blocked || checking}
						>
							{busy
								? `Deleting ${done} of ${total}`
								: `Delete ${names.length} ${names.length === 1 ? "item" : "items"}`}
						</Button>
					</>
				)
			}
		>
			<form id="fb-bulk-delete-form" onSubmit={submit}>
				<Question text={warning} checking={checking} />
				<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
					{folders > 0
						? `${folders === 1 ? "A folder is" : `${folders} folders are`} deleted with everything in it. This cannot be undone. Links are deleted, not what they point at.`
						: "This cannot be undone. Links are deleted, not what they point at."}
				</p>
				<NameList names={names} />
				{folders > 0 && !results ? (
					<Field
						className="mt16"
						label={`Type ${names.length} to confirm`}
						htmlFor="fb-bulk-delete-confirm"
					>
						<Input
							id="fb-bulk-delete-confirm"
							mono
							inputMode="numeric"
							value={typed}
							placeholder={String(names.length)}
							onChange={(e) => setTyped(e.target.value)}
						/>
					</Field>
				) : null}
				{results ? (
					<Failures results={results} busy={busy} onRetry={start} />
				) : null}
			</form>
		</Dialog>
	);
}

/**
 * Where to move or copy what is ticked: the folders of the host, one level at a time, in the place chosen. The server is the
 * judge of what can be done (names that are taken, permissions); what cannot be done is listed after the try. A move or a
 * copy between the host's own files and a share is said to be impossible before it is tried.
 */
export function FolderPickerDialog({
	verb,
	names,
	from,
	outside = false,
	api,
	places,
	grouped = false,
	why = () => undefined,
	home,
	root,
	rootLabel,
	warning,
	checking = false,
	onSubmit,
	onClose,
	onStop,
	note,
}: {
	/** What moving could break is still being asked. */
	checking?: boolean;
	/** The places are this server's own, shown in their groups. */
	grouped?: boolean;
	/** Why a folder is not to be listed (below a share that does not answer). */
	why?: (path: string) => string | undefined;
	/** What moving could break (a copy changes nothing). */
	warning?: string;
	verb: "Move" | "Copy";
	names: readonly string[];
	/** The folder the items are in; with `outside`, only where the picker starts. */
	from: string;
	/** The items are not in a folder of this server (a file of a volume): any folder may take them. */
	outside?: boolean;
	api: FilesApi;
	places: readonly FilePlace[];
	home: string | undefined;
	/** The browser is locked to this folder: the picker starts in `from` and cannot leave it (no places, no Home). */
	root?: string;
	rootLabel?: string;
	onSubmit: (
		to: string,
		names: readonly string[],
		onProgress: (done: number) => void,
	) => Promise<BatchResult[]>;
	onClose: (results: BatchResult[] | null) => void;
	/** The work can be called off while it runs: a "Stop" button, and closing the dialog does the same. */
	onStop?: () => void;
	/** Said while it runs. */
	note?: string | undefined;
}) {
	const [dir, setDir] = useState(from);
	// with `outside`, the one item may get another name: a file of a volume is not in the folder it goes to
	const [newName, setNewName] = useState(names[0] ?? "");
	const [tried, setTried] = useState<{ dir: string; name: string }>();
	const { busy, done, total, results, start } = useBatch(
		(some, onProgress) => onSubmit(dir, some, onProgress),
		onClose,
	);
	const blocked = why(dir);
	const listing = useQuery({
		queryKey: api.listKey(dir),
		queryFn: () => api.list(dir),
		enabled: blocked === undefined,
		retry: false,
	});
	const unlisted = blocked !== undefined || listing.isError;
	const folders = (listing.data?.entries ?? [])
		.filter((e) => isFolder(e) && e.type === "dir")
		.sort((a, b) => a.name.localeCompare(b.name));
	// A folder that is being moved cannot be entered as a destination.
	const moving = new Set(outside ? [] : names.map((n) => joinPath(from, n)));
	const side = sideOf(dir, places);
	const crossing = !outside && side !== sideOf(from, places);
	const same = verb === "Move" && dir === from;
	const target = baseName(dir) || "/";
	// what the last try was told, while the folder and the name are still the ones it was about
	const refused =
		outside && tried?.dir === dir && tried.name === newName
			? results?.find((r) => !r.ok)?.error
			: undefined;
	const inUse =
		!busy && (listing.data?.entries.some((e) => e.name === newName) ?? false);
	const nameError = outside
		? (nameProblem(newName) ?? (inUse || refused === TAKEN ? TAKEN : null))
		: null;

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (busy || checking || crossing || same || unlisted || nameError) return;
		if (outside) setTried({ dir, name: newName });
		await start(outside ? [newName] : names);
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (open) return;
				if (busy) onStop?.();
				else onClose(results);
			}}
			title={`${verb} ${names.length} ${names.length === 1 ? "item" : "items"} to…`}
			size="md"
			footer={
				results && !outside ? (
					<Button onClick={() => onClose(results)}>Close</Button>
				) : (
					<>
						{busy && onStop ? (
							<Button onClick={onStop}>Stop</Button>
						) : (
							<Button onClick={() => onClose(null)} disabled={busy}>
								Cancel
							</Button>
						)}
						<Button
							type="submit"
							form="fb-pick-form"
							variant="primary"
							loading={busy || checking}
							disabled={
								checking || crossing || same || unlisted || nameError !== null
							}
						>
							{busy
								? `${verb === "Move" ? "Moving" : "Copying"} ${done} of ${total}`
								: `${verb} to ${target}${warning ? " anyway" : ""}`}
						</Button>
					</>
				)
			}
		>
			<form id="fb-pick-form" onSubmit={submit}>
				<Question text={warning} checking={checking} />
				<div className="fb-pick-bar">
					{places.length > 1 && root === undefined ? (
						<PlaceSelect
							places={places}
							grouped={grouped}
							current={dir}
							onOpen={setDir}
						/>
					) : null}
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="arrow-up"
						aria-label="Parent folder"
						disabled={dir === "/" || dir === root}
						onClick={() => setDir(parentOf(dir))}
					/>
					{root === undefined && home && dir !== home ? (
						<Button
							variant="ghost"
							size="sm"
							iconOnly
							icon="folder"
							aria-label="Home folder"
							onClick={() => setDir(home)}
						/>
					) : null}
					<PathCrumbs
						path={dir}
						root={root}
						rootLabel={rootLabel}
						label="Destination path"
						onOpen={setDir}
					/>
				</div>
				<FolderRows
					folders={folders.map((folder) => {
						const path = joinPath(dir, folder.name);
						const blocked = moving.has(path);
						return {
							name: folder.name,
							disabled: blocked,
							title: blocked ? "This folder is being moved" : path,
						};
					})}
					state={unlisted ? "error" : listing.isPending ? "loading" : "ready"}
					error={
						blocked !== undefined
							? `${blocked}.`
							: listing.isError
								? errorText(listing.error)
								: undefined
					}
					emptyText="There are no folders here."
					onOpen={(name) => setDir(joinPath(dir, name))}
				/>
				{crossing ? <Banner kind="warn">{CROSS_SIDE_MESSAGE}</Banner> : null}
				{same ? (
					<Banner kind="info">The items are in this folder already.</Banner>
				) : null}
				{outside ? (
					<Field
						className="mt16"
						label="Name"
						htmlFor="fb-pick-name"
						error={nameError ?? undefined}
					>
						<Input
							id="fb-pick-name"
							mono
							value={newName}
							invalid={nameError !== null}
							disabled={busy}
							onChange={(e) => setNewName(e.target.value)}
						/>
					</Field>
				) : null}
				{busy && note ? <Banner kind="info">{note}</Banner> : null}
				{refused !== undefined && refused !== TAKEN ? (
					<Banner kind="error">{refused}</Banner>
				) : null}
				{results && !outside ? (
					<Failures results={results} busy={busy} onRetry={start} />
				) : null}
			</form>
		</Dialog>
	);
}
