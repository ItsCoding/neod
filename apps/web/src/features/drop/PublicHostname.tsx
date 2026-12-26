import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input } from "@/components/ui/fields";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { PUBLISHING_KEY, SETTINGS_KEY, usePublishing } from "./queries";

const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/** What the owner must know before a name for links is made. */
function PublicWarning() {
	return (
		<Banner kind="error" title="Public: anyone with a link can open it">
			A public address is reachable from the whole internet, without a login.
			Only the links you make lead anywhere: each has a long secret address, can
			have a password, and ends on its own. The panel and everything else of
			neod stay behind their own login.
		</Banner>
	);
}

/**
 * The public address of Drop's links (D2): `<label>.<your domain>` through the Cloudflare tunnel. Making it or removing it
 * needs a confirmation and a confirmation that says what "public" means.
 */
export function PublicHostname() {
	const status = usePublishing();
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [label, setLabel] = useState("drop");
	const [attempted, setAttempted] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [removing, setRemoving] = useState(false);
	const [error, setError] = useState<string>();

	const refresh = async () => {
		await queryClient.invalidateQueries({ queryKey: PUBLISHING_KEY });
		await queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
	};

	if (status.isPending) return <Skeleton kind="rows" lines={2} />;
	if (status.isLoadingError) {
		return (
			<Banner
				kind="error"
				title="Could not load the public address"
				action={
					<RetryButton
						loading={status.isFetching}
						onClick={() => void status.refetch()}
					/>
				}
			>
				{errorText(status.error)}
			</Banner>
		);
	}
	const { hostname, base, reason } = status.data;

	if (hostname) {
		return (
			<>
				<p>
					Links are at <b>{hostname}</b> <Badge kind="error">Public</Badge>
				</p>
				<PublicWarning />
				<div className="mt16">
					<Button variant="danger" onClick={() => setRemoving(true)}>
						Remove the public address…
					</Button>
				</div>
				{removing ? (
					<ConfirmDialog
						open
						danger
						title="Remove the public address?"
						message="Every link stops working at once, and the address is deleted from Cloudflare. The links stay in the list, but they are only useful again after you make an address again; their addresses will have changed."
						confirmLabel="Remove address"
						onConfirm={async () => {
							await retryAfterConfirm(() =>
								trpcClient.drop.publishing.unpublish.mutate(),
							);
							await refresh();
							toast("The public address was removed", { kind: "success" });
						}}
						onOpenChange={(open) => {
							if (!open) setRemoving(false);
						}}
					/>
				) : null}
			</>
		);
	}

	if (reason) {
		return (
			<Banner kind="info" title="No public address can be made yet">
				{reason}.
			</Banner>
		);
	}

	const labelError = !LABEL.test(label)
		? "Use lowercase letters, digits and dashes."
		: label.length > 63
			? "The address is at most 63 characters."
			: undefined;

	return (
		<>
			<p className="muted">
				Links need a public address to be opened from outside your network.
			</p>
			<PublicWarning />
			<form
				className="drp-form mt16"
				onSubmit={(event: FormEvent) => {
					event.preventDefault();
					setAttempted(true);
					if (!labelError) setConfirming(true);
				}}
			>
				<Field
					label="Subdomain"
					htmlFor="drop-label"
					help={`The address will be ${label || "…"}.${base ?? ""}`}
					error={attempted ? labelError : undefined}
				>
					<Input
						id="drop-label"
						value={label}
						onChange={(event) => setLabel(event.target.value.toLowerCase())}
					/>
				</Field>
				{error ? (
					<Banner kind="error" title="No public address was made">
						{error}
					</Banner>
				) : null}
				<div>
					<Button type="submit" variant="danger">
						Make it public…
					</Button>
				</div>
			</form>
			{confirming ? (
				<ConfirmDialog
					open
					danger
					title="Make Drop public?"
					message={`${label}.${base} will be reachable from the internet. Anyone who has a link you make can open what it shares, and nobody can open anything else through it.`}
					confirmLabel="Make it public"
					onConfirm={async () => {
						setError(undefined);
						try {
							await retryAfterConfirm(() =>
								trpcClient.drop.publishing.publish.mutate({ label }),
							);
						} catch (cause) {
							if (!(cause instanceof ConfirmCancelledError)) {
								setError(errorText(cause));
							}
							throw cause;
						}
						await refresh();
						toast("Drop has a public address", { kind: "success" });
					}}
					onOpenChange={(open) => {
						if (!open) setConfirming(false);
					}}
				/>
			) : null}
		</>
	);
}
