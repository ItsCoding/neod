import type { DropLinkCreated, DropLinkView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { EmptyLine, Skeleton } from "@/components/ui/empty";
import { Field, Input } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText, timeAgo } from "@/features/settings/format";
import { formatBytes } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { DropPage } from "./DropPage";
import {
	checkChoices,
	initialChoices,
	LinkCreatedPanel,
	LinkOptionsFields,
	NoHostnameNote,
	noAddressReason,
} from "./link-options";
import { LINKS_KEY, useDropSettings, useLinks } from "./queries";

const GB = 1_000_000_000;

function LinkRow({
	link,
	onRevoke,
}: {
	link: DropLinkView;
	onRevoke: () => void;
}) {
	const what =
		link.kind === "download" ? (link.itemName ?? link.title) : link.title;
	return (
		<li className="drp-token" data-state={link.state}>
			<div className="drp-token-main">
				<b>{what}</b>
				<span className="muted">
					{link.kind === "download" ? "Download link" : "Upload-only link"}
					{link.hasPassword ? ", with a password" : ""}
				</span>
			</div>
			<span className="muted">
				{link.state === "revoked"
					? "Revoked"
					: link.state === "expired"
						? `Expired ${timeAgo(link.expiresAt)}`
						: `Expires ${timeAgo(link.expiresAt)}`}
			</span>
			<span className="muted">
				{link.uses === 0
					? "Never opened"
					: `Opened ${link.uses} ${link.uses === 1 ? "time" : "times"}${link.lastUsedAt === null ? "" : `, last ${timeAgo(link.lastUsedAt)}`}`}
			</span>
			{link.kind === "upload" && link.capBytes !== null ? (
				<div className="drp-link-cap">
					<Progress
						thin
						value={link.usedBytes}
						max={Math.max(1, link.capBytes)}
						ariaLabel={`Received through ${what}`}
						right={`${formatBytes(link.usedBytes)} of ${formatBytes(link.capBytes)}`}
					/>
				</div>
			) : null}
			{link.state === "active" ? (
				<Button size="sm" variant="danger" onClick={onRevoke}>
					Revoke…
				</Button>
			) : (
				<Badge kind={link.state === "expired" ? "warn" : "neutral"} sq>
					{link.state === "expired" ? "Expired" : "Revoked"}
				</Badge>
			)}
		</li>
	);
}

/** Makes an upload-only link. The address is shown once, in this dialog's state only (never in the query cache). */
function NewUploadLinkDialog({ onClose }: { onClose: () => void }) {
	const settings = useDropSettings();
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [title, setTitle] = useState("");
	const [choices, setChoices] = useState(() => initialChoices(undefined));
	const [touched, setTouched] = useState(false);
	const [capGB, setCapGB] = useState("");
	const [attempted, setAttempted] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [created, setCreated] = useState<DropLinkCreated>();
	const shownChoices =
		touched || !settings.data ? choices : initialChoices(settings.data);
	const noHostname =
		settings.data !== undefined && !settings.data.publicHostname;

	const titleError =
		title.trim() === ""
			? "Say what the link is for, guests see it."
			: title.trim().length > 80
				? "A title is at most 80 characters."
				: undefined;
	const checked = checkChoices(shownChoices);
	const capNumber = capGB.trim() === "" ? undefined : Number(capGB);
	const capError =
		capNumber !== undefined && !(capNumber > 0 && Number.isFinite(capNumber))
			? "A size limit is a number above 0."
			: undefined;

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setAttempted(true);
		if (titleError || capError || !checked.ok) return;
		setBusy(true);
		setError(undefined);
		try {
			const made = await retryAfterConfirm(() =>
				trpcClient.drop.links.create.mutate({
					kind: "upload",
					title: title.trim(),
					...checked.options,
					...(capNumber === undefined
						? {}
						: { capBytes: Math.round(capNumber * GB) }),
				}),
			);
			setCreated(made);
			await queryClient.invalidateQueries({ queryKey: LINKS_KEY });
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={created ? "Link made" : "New upload-only link"}
			subtitle={created ? created.link.title : "Guests can send you files"}
			icon="link"
			size="md"
			phone="sheet"
			footer={
				created ? (
					<Button variant="primary" onClick={onClose}>
						Done
					</Button>
				) : (
					<>
						<Button variant="ghost" onClick={onClose}>
							Cancel
						</Button>
						<Button
							variant="primary"
							type="submit"
							form="new-upload-link"
							loading={busy}
							disabled={busy}
							disabledReason={noHostname ? noAddressReason("links") : undefined}
						>
							Make link
						</Button>
					</>
				)
			}
		>
			{created ? (
				<LinkCreatedPanel
					created={created}
					note="Guests see only a place to drop files, nothing of yours."
				/>
			) : (
				<form
					id="new-upload-link"
					className="drp-form"
					onSubmit={(event) => void submit(event)}
				>
					{noHostname ? <NoHostnameNote what="links" /> : null}
					<Field
						label="Name"
						help="Guests see it."
						htmlFor="link-title"
						error={attempted ? titleError : undefined}
					>
						<Input
							id="link-title"
							value={title}
							placeholder="Photos from the trip"
							onChange={(event) => setTitle(event.target.value)}
						/>
					</Field>
					<LinkOptionsFields
						idPrefix="upload"
						choices={shownChoices}
						error={attempted && !checked.ok ? checked.error : undefined}
						onChange={(next) => {
							setTouched(true);
							setChoices(next);
						}}
					/>
					<Field
						label="Size limit (GB)"
						htmlFor="link-cap"
						optional
						help={`All guests together. Left empty: ${
							settings.data
								? formatBytes(settings.data.defaultCapBytes)
								: "the default"
						}.`}
						error={attempted ? capError : undefined}
					>
						<Input
							id="link-cap"
							inputMode="decimal"
							value={capGB}
							onChange={(event) => setCapGB(event.target.value)}
						/>
					</Field>
					{error ? (
						<Banner kind="error" title="No link was made">
							{error}
						</Banner>
					) : null}
				</form>
			)}
		</Dialog>
	);
}

/** The Links section: every public link with its use, and a button for a new upload-only link. */
export function Links() {
	const links = useLinks();
	const settings = useDropSettings();
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [creating, setCreating] = useState(false);
	const [revoking, setRevoking] = useState<DropLinkView>();
	const noHostname =
		settings.data !== undefined && !settings.data.publicHostname;
	return (
		<>
			<div className="drp-actions">
				<Button
					size="sm"
					variant="primary"
					icon="plus"
					disabledReason={noHostname ? noAddressReason("links") : undefined}
					onClick={() => setCreating(true)}
				>
					New upload-only link
				</Button>
			</div>
			{noHostname ? <NoHostnameNote what="links" link /> : null}
			{links.isPending ? (
				<Skeleton kind="rows" lines={2} />
			) : links.isError ? (
				<Banner
					kind="error"
					title="Could not load the links"
					action={
						<RetryButton
							loading={links.isFetching}
							onClick={() => void links.refetch()}
						/>
					}
				>
					{errorText(links.error)}
				</Banner>
			) : links.data.length === 0 ? (
				<EmptyLine>
					No links yet. Share a file from the Files app, or make an upload-only
					link here.
				</EmptyLine>
			) : (
				<ul className="drp-tokens">
					{links.data.map((link) => (
						<LinkRow
							key={link.id}
							link={link}
							onRevoke={() => setRevoking(link)}
						/>
					))}
				</ul>
			)}
			{creating ? (
				<NewUploadLinkDialog onClose={() => setCreating(false)} />
			) : null}
			{revoking ? (
				<ConfirmDialog
					open
					danger
					title={`Revoke the link to ${revoking.itemName ?? revoking.title}?`}
					message={
						revoking.kind === "download"
							? "The link stops working at once. If it was made from the Files app, the copy that Drop made for it is deleted. This cannot be undone."
							: "The link stops working at once. Files guests already sent stay in your history for 7 days unless you keep them."
					}
					confirmLabel="Revoke link"
					onConfirm={async () => {
						await retryAfterConfirm(() =>
							trpcClient.drop.links.revoke.mutate({ id: revoking.id }),
						);
						await queryClient.invalidateQueries({ queryKey: LINKS_KEY });
						toast("Link revoked", { kind: "success" });
					}}
					onOpenChange={(open) => {
						if (!open) setRevoking(undefined);
					}}
				/>
			) : null}
		</>
	);
}

export function LinksPage() {
	return (
		<DropPage current="links">
			<Links />
		</DropPage>
	);
}
