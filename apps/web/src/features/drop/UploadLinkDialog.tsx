import type { DropLinkCreated } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { formatBytes } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import {
	checkChoices,
	initialChoices,
	LinkCreatedPanel,
	LinkOptionsFields,
	NoHostnameNote,
	noAddressReason,
} from "./link-options";
import { LINKS_KEY, useDropSettings } from "./queries";

const GB = 1_000_000_000;

/** Makes an upload-only link. The address is shown in this dialog's state only (never in the query cache). */
export function UploadLinkDialog({ onClose }: { onClose: () => void }) {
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
			title={created ? "Link made" : "Let someone send me files"}
			subtitle={
				created
					? created.link.title
					: "They get a link that only takes files. They see nothing of yours."
			}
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
