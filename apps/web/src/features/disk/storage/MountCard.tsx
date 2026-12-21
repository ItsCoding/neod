import {
	type MountPurpose,
	type NasMount,
	type StorageLayout,
	shareLabel,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { Status } from "@/components/ui/status-dot";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatBytes } from "@/features/machines/format";
import { errorText, timeAgo } from "@/features/settings/format";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { FolderPicker } from "./FolderPicker";
import { roleOf } from "./layout-edit";
import { MOUNTS_KEY, sourceOf, stateLabel, versionLabel } from "./queries";
import { RoleDialog } from "./RoleDialog";

const ROLE_LABEL = { neod: "neod's share", home: "Home share" } as const;

export const PURPOSE_LABEL: Record<MountPurpose, string> = {
	iso: "ISO images",
	backups: "Backups",
	docker: "Docker",
};

/** Which purposes the owner may pick: `docker` only once the phase 3 feature `docker.nas` is on. */
export const offeredPurposes = (features: readonly string[] | undefined) =>
	(["iso", "backups", "docker"] as const).filter(
		(p) => p !== "docker" || features?.includes("docker.nas"),
	);

const FORCE_HELP =
	"Programs still in the share keep the old view until they leave it.";

/** What a share is for and whether it is read-only. A change of access remounts the share, which a busy share refuses. */
function EditDialog({
	mount,
	offered,
	onClose,
}: {
	mount: NasMount;
	offered: readonly MountPurpose[];
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [chosen, setChosen] = useState<MountPurpose[]>(mount.purposes);
	const [readOnly, setReadOnly] = useState(mount.spec.readOnly);
	const [error, setError] = useState<string>();
	const [conflict, setConflict] = useState(false);
	const [busy, setBusy] = useState(false);
	const save = async (force: boolean) => {
		setBusy(true);
		setError(undefined);
		setConflict(false);
		try {
			await retryAfterConfirm(() =>
				trpcClient.storage.mounts.update.mutate({
					name: mount.spec.name,
					patch: {
						purposes: chosen,
						...(readOnly === mount.spec.readOnly ? {} : { readOnly }),
					},
					...(force ? { force: true } : {}),
				}),
			);
			await queryClient.invalidateQueries({ queryKey: MOUNTS_KEY });
			onClose();
		} catch (cause) {
			setError(errorText(cause));
			setConflict(neoCode(cause) === "CONFLICT");
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Edit ${mount.spec.name}`}
			subtitle={sourceOf(mount)}
			icon="hard-drive"
			size="sm"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					{conflict ? (
						<Button
							variant="danger"
							loading={busy}
							onClick={() => void save(true)}
						>
							Save anyway (unsafe)
						</Button>
					) : null}
					<Button
						variant="primary"
						loading={busy}
						onClick={() => void save(false)}
					>
						Save
					</Button>
				</>
			}
		>
			<div className="stack-8">
				{/* Purposes already set stay visible even when the feature that offers them is off. */}
				{[...new Set([...offered, ...mount.purposes])].map((p) => (
					<Checkbox
						key={p}
						label={PURPOSE_LABEL[p]}
						checked={chosen.includes(p)}
						onChange={(event) =>
							setChosen((now) =>
								event.target.checked ? [...now, p] : now.filter((x) => x !== p),
							)
						}
					/>
				))}
				<Checkbox
					label="Read-only"
					checked={readOnly}
					onChange={(event) => setReadOnly(event.target.checked)}
				/>
			</div>
			{error ? (
				<Banner kind="error" title="Not saved">
					{error}
					{conflict ? <p className="dim t12">{FORCE_HELP}</p> : null}
				</Banner>
			) : null}
		</Dialog>
	);
}

/** Looks into a mounted share, one folder at a time. */
function BrowseDialog({
	mount,
	onClose,
}: {
	mount: NasMount;
	onClose: () => void;
}) {
	const [rel, setRel] = useState("");
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Browse ${mount.spec.name}`}
			subtitle={sourceOf(mount)}
			icon="folder"
			size="md"
			phone="full"
			footer={<Button onClick={onClose}>Close</Button>}
		>
			<FolderPicker mount={mount.spec.name} rel={rel} onRel={setRel} />
		</Dialog>
	);
}

/** One share: where it comes from, whether it answers, how full it is, and what can be done with it. */
export function MountCard({
	mount,
	features,
	layout,
}: {
	mount: NasMount;
	features?: readonly string[];
	/** The storage rule's layout: the share's role and display name. Without it the card shows no role and no name. */
	layout?: StorageLayout;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [dialog, setDialog] = useState<
		"remove" | "purposes" | "browse" | "role"
	>();
	const role = layout ? roleOf(layout, mount.spec.name) : null;
	const displayName = layout
		? shareLabel(layout, mount.spec.name)
		: mount.spec.name;
	const [busy, setBusy] = useState(false);
	/** Which button started the running call: that one shows the spinner, the others are only off. */
	const [which, setWhich] = useState<"mount" | "unmount" | "force">();
	const [error, setError] = useState<string>();
	const [conflict, setConflict] = useState(false);
	const { spec, status } = mount;
	const label = stateLabel(mount);
	const used =
		status.sizeBytes !== null && status.freeBytes !== null
			? status.sizeBytes - status.freeBytes
			: null;

	const run = async (what: "mount" | "unmount", force = false) => {
		setBusy(true);
		setWhich(force ? "force" : what);
		setError(undefined);
		setConflict(false);
		try {
			await retryAfterConfirm(() =>
				what === "mount"
					? trpcClient.storage.mounts.mount.mutate({ name: spec.name })
					: trpcClient.storage.mounts.unmount.mutate(
							force ? { name: spec.name, force: true } : { name: spec.name },
						),
			);
			await queryClient.invalidateQueries({ queryKey: MOUNTS_KEY });
			toast(
				what === "mount" ? `Mounted ${spec.name}` : `Unmounted ${spec.name}`,
				{ kind: "success", duration: 2000 },
			);
		} catch (cause) {
			setError(errorText(cause));
			setConflict(what === "unmount" && neoCode(cause) === "CONFLICT");
		} finally {
			setBusy(false);
			setWhich(undefined);
		}
	};

	return (
		<Card
			title={
				<span className="row g8 wrap-f">
					<b className="mono">{sourceOf(mount)}</b>
					<Badge kind="outline" sq>
						{versionLabel(spec.version)}
					</Badge>
					{role ? (
						<Badge kind="outline" sq>
							{ROLE_LABEL[role]}
						</Badge>
					) : null}
					{spec.readOnly ? (
						<Badge kind="outline" sq>
							Read-only
						</Badge>
					) : null}
					{mount.foreign ? (
						<Badge kind="outline" sq>
							Not set up by neod
						</Badge>
					) : null}
				</span>
			}
			subtitle={`${displayName === spec.name ? "" : `${displayName} · `}${spec.name} · mounted at /mnt/neo/${spec.name}`}
			actions={<Status kind={label.kind}>{label.text}</Status>}
		>
			{status.state === "mounted" && used !== null && status.sizeBytes ? (
				<Progress
					value={used}
					max={status.sizeBytes}
					label={`${formatBytes(status.sizeBytes)} share`}
					right={`${formatBytes(status.freeBytes ?? 0)} free`}
					kind={used / status.sizeBytes > 0.9 ? "bad" : undefined}
				/>
			) : null}
			{status.state === "mounted" && status.since !== null ? (
				<p className="dim t12">Mounted {timeAgo(status.since)}</p>
			) : null}
			{status.state !== "mounted" && status.message ? (
				<p className="dim t12">{status.message}</p>
			) : null}
			{status.state === "stalled" ? (
				<Banner kind="warn" title="This share is not answering">
					Images on it are unavailable and backups to it fail until it answers
					again. neod keeps waiting instead of freezing.
				</Banner>
			) : null}
			{mount.foreign ? null : (
				<p className="t12">
					{mount.purposes.length > 0 ? (
						<>
							Used for{" "}
							{mount.purposes
								.map((p) => PURPOSE_LABEL[p].toLowerCase())
								.join(", ")}
						</>
					) : (
						<span className="dim">Not used for anything yet</span>
					)}
				</p>
			)}
			{error ? (
				<Banner kind="error" title="Not done">
					{error}
					{conflict ? <p className="dim t12">{FORCE_HELP}</p> : null}
				</Banner>
			) : null}
			{mount.foreign ? (
				<p className="dim t12">
					This mount unit was written by another neod install. neod leaves it as
					it is.
				</p>
			) : (
				<div className="row g8 wrap-f mt12">
					{status.state === "mounted" || status.state === "stalled" ? (
						<Button
							loading={busy && which === "unmount"}
							disabled={busy}
							onClick={() => void run("unmount")}
						>
							Unmount
						</Button>
					) : (
						<Button
							variant="primary"
							loading={busy && which === "mount"}
							disabled={busy}
							onClick={() => void run("mount")}
						>
							Mount
						</Button>
					)}
					{conflict ? (
						<Button
							variant="danger"
							loading={busy && which === "force"}
							disabled={busy}
							onClick={() => void run("unmount", true)}
						>
							Unmount anyway (unsafe)
						</Button>
					) : null}
					{status.state === "mounted" ? (
						<Button icon="folder" onClick={() => setDialog("browse")}>
							Browse
						</Button>
					) : null}
					{layout ? (
						<Button icon="settings" onClick={() => setDialog("role")}>
							Name and role
						</Button>
					) : null}
					<Button icon="settings" onClick={() => setDialog("purposes")}>
						Edit
					</Button>
					<Button
						variant="danger"
						icon="trash"
						onClick={() => setDialog("remove")}
					>
						Remove
					</Button>
				</div>
			)}
			{dialog === "remove" ? (
				<ConfirmDialog
					open
					danger
					title={`Remove ${spec.name}?`}
					message="The share is unmounted and its mount units are deleted. Nothing is deleted on the NAS. neod refuses while images, backups or exports still use it."
					confirmLabel="Remove share"
					onConfirm={async () => {
						await retryAfterConfirm(() =>
							trpcClient.storage.mounts.remove.mutate({ name: spec.name }),
						);
						await queryClient.invalidateQueries({ queryKey: MOUNTS_KEY });
						toast(`Removed ${spec.name}`, { kind: "success" });
					}}
					onOpenChange={(open) => {
						if (!open) setDialog(undefined);
					}}
				/>
			) : null}
			{dialog === "browse" ? (
				<BrowseDialog mount={mount} onClose={() => setDialog(undefined)} />
			) : null}
			{dialog === "role" && layout ? (
				<RoleDialog
					mount={mount}
					layout={layout}
					onClose={() => setDialog(undefined)}
				/>
			) : null}
			{dialog === "purposes" ? (
				<EditDialog
					mount={mount}
					offered={offeredPurposes(features)}
					onClose={() => setDialog(undefined)}
				/>
			) : null}
		</Card>
	);
}
