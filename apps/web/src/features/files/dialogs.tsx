import type { FileEntry, FilesHome } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { errorText } from "@/features/settings/format";
import type { FilesApi } from "./client";
import { type ChangeVerb, localQuestion, questionFor } from "./outside";
import { isFolder, nameProblem } from "./paths";

/**
 * The question before a rename or a delete outside the owner's own folders: `files.placeInfo` says who uses the path (a
 * machine's disks included, which the home answer does not look for). Nothing is submitted while it is being asked.
 */
export function useQuestion(
	api: FilesApi,
	home: FilesHome | undefined,
	verb: ChangeVerb | undefined,
	path: string | undefined,
): { warning?: string; checking: boolean } {
	const asked =
		verb !== undefined && path !== undefined && home?.areas !== undefined;
	const info = useQuery({
		queryKey: api.key("place-info", path ?? ""),
		queryFn: () => api.placeInfo(path as string),
		enabled: asked,
		gcTime: 0,
		retry: false,
	});
	if (!asked) return { checking: false };
	if (info.data)
		return {
			checking: false,
			warning: questionFor([path], verb, {
				uses: info.data.users,
				kinds: [info.data.kind],
				managed: home.managed,
			}),
		};
	if (info.isPending) return { checking: true };
	// the server did not say: what the home answer knows
	return { checking: false, warning: localQuestion([path], verb, home) };
}

/** What the question says, above a dialog's own words. */
export function Question({ text }: { text: string | undefined }) {
	return text ? (
		<div className="fg-question">
			<Banner kind="warn">{text}</Banner>
		</div>
	) : null;
}

/** Asks for a file or folder name: a new item, or the new name of an existing one. */
export function NameDialog({
	title,
	subtitle,
	label,
	initial = "",
	submitLabel,
	taken,
	warning,
	checking = false,
	onSubmit,
	onClose,
}: {
	title: string;
	/** What is being renamed, by path. */
	subtitle?: string;
	label: string;
	initial?: string;
	submitLabel: string;
	/** Names in the folder: a taken one is said so before the host has to. */
	taken: ReadonlySet<string>;
	/** What the change could break; the button then says "anyway". */
	warning?: string;
	/** That is still being asked. */
	checking?: boolean;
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
		if (problem || busy || checking) return;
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
			subtitle={subtitle}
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
						loading={busy || checking}
						disabled={
							checking ||
							Boolean(problem) ||
							(initial !== "" && name === initial)
						}
					>
						{warning ? `${submitLabel} anyway` : submitLabel}
					</Button>
				</>
			}
		>
			<form id="fb-name-form" onSubmit={submit} noValidate>
				<Question text={warning} />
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
	warning,
	checking = false,
	onConfirm,
	onClose,
}: {
	entry: FileEntry;
	path: string;
	api: FilesApi;
	/** What deleting could break. */
	warning?: string;
	/** That is still being asked. */
	checking?: boolean;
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
	const looking = checking || (folder && content.isPending);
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
				<Question text={warning} />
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

/** Unsaved changes are about to be dropped. */
export function DiscardDialog({
	name,
	onKeep,
	onDiscard,
}: {
	name: string;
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
				Your changes to this file have not been saved.
			</p>
		</Dialog>
	);
}
