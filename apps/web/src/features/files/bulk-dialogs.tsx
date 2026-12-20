import type { FileEntry, FilePlace } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input, Select } from "@/components/ui/fields";
import { errorText } from "@/features/settings/format";
import { type BatchResult, CROSS_SIDE_MESSAGE, sideOf } from "./bulk";
import type { FilesApi } from "./client";
import { baseName, breadcrumbsOf, isFolder, joinPath, parentOf } from "./paths";

const SHOWN = 6;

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

/** What went wrong for the items that failed, one line each (the first few). */
function Failures({ results }: { results: readonly BatchResult[] }) {
	const failed = results.filter((r) => !r.ok);
	if (failed.length === 0) return null;
	return (
		<Banner kind="error">
			{failed.length === 1
				? "1 item could not be done:"
				: `${failed.length} items could not be done:`}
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
		</Banner>
	);
}

/**
 * Deleting what is ticked: one confirmation with the number and the first names. A folder is deleted with everything in it,
 * so when the choice holds one the number is typed too.
 */
export function BulkDeleteDialog({
	names,
	entries,
	onConfirm,
	onClose,
}: {
	names: readonly string[];
	entries: ReadonlyMap<string, FileEntry>;
	onConfirm: (onProgress: (done: number) => void) => Promise<BatchResult[]>;
	onClose: (results: BatchResult[] | null) => void;
}) {
	const folders = names.filter((n) => entries.get(n)?.type === "dir").length;
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [done, setDone] = useState(0);
	const [results, setResults] = useState<BatchResult[] | null>(null);
	const blocked = folders > 0 && typed.trim() !== String(names.length);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (blocked || busy) return;
		setBusy(true);
		const outcome = await onConfirm(setDone);
		setBusy(false);
		if (outcome.every((r) => r.ok)) onClose(outcome);
		else setResults(outcome);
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
							loading={busy}
							disabled={blocked}
						>
							{busy
								? `Deleting ${done} of ${names.length}`
								: `Delete ${names.length} ${names.length === 1 ? "item" : "items"}`}
						</Button>
					</>
				)
			}
		>
			<form id="fb-bulk-delete-form" onSubmit={submit}>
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
				{results ? <Failures results={results} /> : null}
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
	api,
	places,
	home,
	root,
	rootLabel,
	onSubmit,
	onClose,
}: {
	verb: "Move" | "Copy";
	names: readonly string[];
	/** The folder the items are in. */
	from: string;
	api: FilesApi;
	places: readonly FilePlace[];
	home: string | undefined;
	/** The browser is locked to this folder: the picker starts in `from` and cannot leave it (no places, no Home). */
	root?: string;
	rootLabel?: string;
	onSubmit: (
		to: string,
		onProgress: (done: number) => void,
	) => Promise<BatchResult[]>;
	onClose: (results: BatchResult[] | null) => void;
}) {
	const [dir, setDir] = useState(from);
	const [busy, setBusy] = useState(false);
	const [done, setDone] = useState(0);
	const [results, setResults] = useState<BatchResult[] | null>(null);
	const listing = useQuery({
		queryKey: api.listKey(dir),
		queryFn: () => api.list(dir),
		retry: false,
	});
	const folders = (listing.data?.entries ?? [])
		.filter((e) => isFolder(e) && e.type === "dir")
		.sort((a, b) => a.name.localeCompare(b.name));
	// A folder that is being moved cannot be entered as a destination.
	const moving = new Set(names.map((n) => joinPath(from, n)));
	const side = sideOf(dir, places);
	const crossing = side !== sideOf(from, places);
	const same = verb === "Move" && dir === from;
	const placeIn = places.find(
		(p) => dir === p.path || dir.startsWith(`${p.path}/`) || p.path === "/",
	);
	const target = baseName(dir) || "/";

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (busy || crossing || same || listing.isError) return;
		setBusy(true);
		const outcome = await onSubmit(dir, setDone);
		setBusy(false);
		if (outcome.every((r) => r.ok)) onClose(outcome);
		else setResults(outcome);
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose(results)}
			title={`${verb} ${names.length} ${names.length === 1 ? "item" : "items"} to…`}
			size="md"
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
							form="fb-pick-form"
							variant="primary"
							loading={busy}
							disabled={crossing || same || listing.isError}
						>
							{busy
								? `${verb === "Move" ? "Moving" : "Copying"} ${done} of ${names.length}`
								: `${verb} to ${target}`}
						</Button>
					</>
				)
			}
		>
			<form id="fb-pick-form" onSubmit={submit}>
				<div className="fb-pick-bar">
					{places.length > 1 && root === undefined ? (
						<Select
							aria-label="Place"
							value={placeIn?.id ?? ""}
							options={places.map((p) => ({
								value: p.id,
								label: p.label,
								disabled: !p.available,
							}))}
							onChange={(event) => {
								const place = places.find((p) => p.id === event.target.value);
								if (place) setDir(place.path);
							}}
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
					<nav className="fb-crumbs" aria-label="Destination path">
						<ol>
							{breadcrumbsOf(dir, root, rootLabel).map((crumb, index, all) => (
								<li key={crumb.path}>
									{index > 0 ? <Icon name="chevron-right" size="xs" /> : null}
									<button
										type="button"
										className={index === all.length - 1 ? "is-last" : undefined}
										onClick={() => setDir(crumb.path)}
									>
										{crumb.name}
									</button>
								</li>
							))}
						</ol>
					</nav>
				</div>
				<div className="fb-pick-list" aria-busy={listing.isPending}>
					{listing.isPending ? (
						<Skeleton lines={4} />
					) : listing.isError ? (
						<p className="fb-note">{errorText(listing.error)}</p>
					) : folders.length === 0 ? (
						<p className="fb-note">There are no folders here.</p>
					) : (
						<ul>
							{folders.map((folder) => {
								const path = joinPath(dir, folder.name);
								const blocked = moving.has(path);
								return (
									<li key={folder.name}>
										<button
											type="button"
											className="fb-pick-item"
											disabled={blocked}
											title={blocked ? "This folder is being moved" : path}
											onClick={() => setDir(path)}
										>
											<Icon name="folder" size="sm" />
											<span>{folder.name}</span>
										</button>
									</li>
								);
							})}
						</ul>
					)}
				</div>
				{crossing ? <Banner kind="warn">{CROSS_SIDE_MESSAGE}</Banner> : null}
				{same ? (
					<Banner kind="info">The items are in this folder already.</Banner>
				) : null}
				{results ? <Failures results={results} /> : null}
			</form>
		</Dialog>
	);
}
