import type { MountView, StackDetail } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Switch } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

interface Props {
	stack: StackDetail;
	mount: MountView;
	onClose(): void;
	onSaved(): void;
}

/**
 * Edit on a bind mount: a folder added in neo is changed here. A mount written in the compose file of a git or folder
 * stack can only be changed at its source, so the dialog says where. (Inline stacks link to the Compose tab instead.)
 */
export function EditMountDialog(props: Props) {
	return props.mount.origin === "neo" ? (
		<NeoMountForm {...props} />
	) : (
		<WhereToChange {...props} />
	);
}

function WhereToChange({ stack, mount, onClose }: Props) {
	const spec = stack.sourceSpec;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Edit mount"
			icon="file-text"
			size="sm"
			footer={<Button onClick={onClose}>Close</Button>}
		>
			<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
				The mount at <span className="mono">{mount.target}</span> is written in{" "}
				{spec.kind === "git" ? (
					<>
						the repository's compose file{" "}
						<b className="mono">{spec.composePath}</b>. Change it there and
						push.
					</>
				) : (
					<>
						<b className="mono">{stack.composeFile}</b> on the host. Change it
						there, then deploy.
					</>
				)}
			</p>
		</Dialog>
	);
}

function NeoMountForm({ stack, mount, onClose, onSaved }: Props) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const [source, setSource] = useState(mount.source ?? "");
	const [target, setTarget] = useState(mount.target);
	const [readOnly, setReadOnly] = useState(mount.readOnly);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const submit = async () => {
		if (!source.startsWith("/")) {
			setError("Choose a host path.");
			return;
		}
		if (!target.startsWith("/")) {
			setError("Use an absolute path inside the container, e.g. /data.");
			return;
		}
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.stacks.storage.updateMount.mutate({
					name: stack.name,
					service: mount.service,
					target: mount.target,
					source,
					newTarget: target,
					readOnly,
				}),
			);
			onSaved();
			onClose();
		} catch (cause) {
			setError(messageOf(cause, "The mount could not be saved."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Edit mount"
			subtitle="Stored in neod's override file, applied on the next redeploy"
			icon="folder"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={busy}
						onClick={() => void submit()}
					>
						Save
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<p className="muted" style={{ fontSize: 13 }}>
					Service <b className="mono">{mount.service}</b>
				</p>
				<Field label="Host path" htmlFor="edit-mount-host">
					<Input
						id="edit-mount-host"
						mono
						value={source}
						onChange={(e) => setSource(e.target.value)}
					/>
				</Field>
				<Field label="Path in the container" htmlFor="edit-mount-target">
					<Input
						id="edit-mount-target"
						mono
						value={target}
						onChange={(e) => setTarget(e.target.value)}
					/>
				</Field>
				<Switch
					label="Read-only"
					desc="The container can read but not change the files."
					checked={readOnly}
					onChange={(e) => setReadOnly(e.target.checked)}
				/>
				{error ? (
					<Banner kind="error" title="Cannot save this mount">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
