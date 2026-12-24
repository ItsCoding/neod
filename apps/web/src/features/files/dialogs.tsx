import type { FileEntry } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { errorText } from "@/features/settings/format";
import type { FilesApi } from "./client";
import { isFolder, nameProblem } from "./paths";

/** Asks for a file or folder name: a new item, or the new name of an existing one. */
export function NameDialog({
	title,
	label,
	initial = "",
	submitLabel,
	taken,
	onSubmit,
	onClose,
}: {
	title: string;
	label: string;
	initial?: string;
	submitLabel: string;
	/** Names in the folder: a taken one is said so before the host has to. */
	taken: ReadonlySet<string>;
	onSubmit: (name: string) => Promise<void>;
	onClose: () => void;
}) {
	const [name, setName] = useState(initial);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const input = useRef<HTMLInputElement>(null);
	const problem =
		nameProblem(name) ??
		(name !== initial && taken.has(name)
			? "That name is already used here"
			: null);

	// Selects the name without its extension, as a file manager does.
	useEffect(() => {
		const el = input.current;
		if (!el) return;
		el.focus();
		const dot = initial.lastIndexOf(".");
		el.setSelectionRange(0, dot > 0 ? dot : initial.length);
	}, [initial]);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (problem || busy) return;
		setBusy(true);
		setError(undefined);
		try {
			await onSubmit(name);
			onClose();
		} catch (cause) {
			setError(errorText(cause));
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={title}
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						type="submit"
						form="fb-name-form"
						variant="primary"
						loading={busy}
						disabled={Boolean(problem) || (initial !== "" && name === initial)}
					>
						{submitLabel}
					</Button>
				</>
			}
		>
			<form id="fb-name-form" onSubmit={submit} noValidate>
				<Field
					label={label}
					htmlFor="fb-name"
					error={
						name !== "" && name !== initial ? (problem ?? undefined) : undefined
					}
				>
					<Input
						id="fb-name"
						ref={input}
						mono
						value={name}
						invalid={Boolean(problem) && name !== ""}
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				{error ? <Banner kind="error">{error}</Banner> : null}
			</form>
		</Dialog>
	);
}

/**
 * Deleting: a confirmation; a folder with content also needs its name typed. Whether a folder has content is looked up
 * when the dialog opens (a folder that cannot be read counts as having some: the host refuses what it cannot empty).
 */
export function DeleteDialog({
	entry,
	path,
	api,
	onConfirm,
	onClose,
}: {
	entry: FileEntry;
	path: string;
	api: FilesApi;
	onConfirm: (recursive: boolean) => Promise<void>;
	onClose: () => void;
}) {
	const folder = entry.type === "dir";
	const content = useQuery({
		queryKey: api.listKey(path),
		queryFn: () => api.list(path),
		enabled: folder,
		retry: false,
	});
	const looking = folder && content.isPending;
	const full =
		folder && (content.isError || (content.data?.entries.length ?? 0) > 0);
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const blocked = looking || (full && typed !== entry.name);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (blocked || busy) return;
		setBusy(true);
		setError(undefined);
		try {
			await onConfirm(full);
			onClose();
		} catch (cause) {
			setError(errorText(cause));
			setBusy(false);
		}
	};

	const what =
		isFolder(entry) && entry.type === "symlink"
			? "link"
			: folder
				? "folder"
				: entry.type === "symlink"
					? "link"
					: "file";
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={`Delete this ${what}?`}
			subtitle={path}
			icon="alert-triangle"
			tone="bad"
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						type="submit"
						form="fb-delete-form"
						variant="danger"
						solid
						loading={busy || looking}
						disabled={looking}
						disabledReason={
							!looking && blocked
								? `Type ${entry.name} below to confirm`
								: undefined
						}
					>
						{`Delete ${what}`}
					</Button>
				</>
			}
		>
			<form id="fb-delete-form" onSubmit={submit}>
				<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
					{entry.type === "symlink"
						? `Only the link will be deleted; what it points at (${entry.link?.target ?? "?"}) stays.`
						: full
							? `“${entry.name}” and everything in it will be deleted for good.`
							: `“${entry.name}” will be deleted for good.`}
				</p>
				{full ? (
					<Field
						className="mt16"
						label={`Type ${entry.name} to confirm`}
						htmlFor="fb-delete-confirm"
					>
						<Input
							id="fb-delete-confirm"
							mono
							value={typed}
							placeholder={entry.name}
							onChange={(e) => setTyped(e.target.value)}
						/>
					</Field>
				) : null}
				{error ? <Banner kind="error">{error}</Banner> : null}
			</form>
		</Dialog>
	);
}

/** Unsaved changes are about to be dropped: the one question for it, here and on other screens. */
export function DiscardDialog({
	name,
	text = "Your changes to this file have not been saved.",
	onKeep,
	onDiscard,
}: {
	name?: string;
	text?: string;
	onKeep: () => void;
	onDiscard: () => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onKeep()}
			title="Discard unsaved changes?"
			subtitle={name}
			icon="alert-triangle"
			size="sm"
			footer={
				<>
					<Button onClick={onKeep}>Keep editing</Button>
					<Button variant="danger" solid onClick={onDiscard}>
						Discard changes
					</Button>
				</>
			}
		>
			<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
				{text}
			</p>
		</Dialog>
	);
}
