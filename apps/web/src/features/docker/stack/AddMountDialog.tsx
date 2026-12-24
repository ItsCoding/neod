import type { AddMountInput, StackDetail } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import {
	Field,
	Input,
	RadioCards,
	Select,
	Switch,
} from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import {
	stackFolderSuggestion,
	useDockerShares,
	useStorageLayout,
} from "@/features/docker/nas";
import { refreshVolumes, useDockerFeatures } from "@/features/docker/queries";
import { NasPathPicker } from "@/features/docker/stack/NasPathPicker";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

type Kind = AddMountInput["kind"];
const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

/** Add a bind mount, a NAS folder, a named volume or an NFS volume to one service. Stored by neo, applied on redeploy. */
export function AddMountDialog({
	stack,
	onClose,
	onAdded,
}: {
	stack: StackDetail;
	onClose: () => void;
	onAdded: () => void;
}) {
	const features = useDockerFeatures();
	const retryAfterConfirm = useRetryAfterConfirm();
	const queryClient = useQueryClient();
	const services = stack.services.map((s) => s.name);
	const [kind, setKind] = useState<Kind>("bind");
	const [service, setService] = useState(services[0] ?? "");
	const [host, setHost] = useState("");
	const [volume, setVolume] = useState(`${stack.name}_data`);
	const [nas, setNas] = useState({ share: "", rel: "" });
	const [target, setTarget] = useState("");
	const [readOnly, setReadOnly] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	// the share the picker shows (its first one until the owner chooses another)
	const dockerShares = useDockerShares(features.nas);
	const layout = useStorageLayout(features.nas);
	const suggestion = stackFolderSuggestion(layout.data, stack.name);
	const chosenShare =
		dockerShares.data?.find((s) => s.spec.name === nas.share) ??
		dockerShares.data?.[0];
	const shareName = nas.share || chosenShare?.spec.name || "";
	const shareReadOnly = chosenShare?.spec.readOnly === true;

	const options = [
		{
			value: "bind",
			title: "Bind mount",
			desc: "A folder on the host.",
			icon: "folder" as const,
		},
		{
			value: "volume",
			title: "Named volume",
			desc: "Managed by Docker, best for databases.",
			icon: "database" as const,
		},
		...(features.nas
			? [
					{
						value: "nas",
						title: "NAS folder",
						desc: "A subfolder of a NAS share.",
						icon: "hard-drive" as const,
					},
					{
						value: "nfs-volume",
						title: "NFS volume",
						desc: "A volume stored on the NAS.",
						icon: "cloud" as const,
					},
				]
			: []),
	];

	const problem = (): string | undefined => {
		if (!target.startsWith("/"))
			return "Use an absolute path inside the container, e.g. /data.";
		if (kind === "bind" && !host.startsWith("/")) return "Choose a host path.";
		if (kind === "volume" && !VOLUME_NAME.test(volume))
			return "Use letters, digits and _ . - for the volume name.";
		if (kind === "nfs-volume" && nas.rel === "")
			return "Choose a subfolder of the share, not the share itself.";
		if (kind === "nas" && nas.rel === "") {
			// NG: the whole share is allowed only when it is read-only in neo and the mount is read-only too
			if (!shareName || !shareReadOnly)
				return "Choose a subfolder of the share, not the share itself.";
			if (!readOnly)
				return "The whole share is read-only: turn on Read-only to mount it.";
		}
		if (kind === "nfs-volume" && !VOLUME_NAME.test(volume))
			return "Use letters, digits and _ . - for the volume name.";
		return undefined;
	};
	const source =
		kind === "bind"
			? host
			: kind === "volume"
				? volume
				: kind === "nas"
					? nas.rel === ""
						? `/mnt/neo/${shareName}`
						: `/mnt/neo/${shareName}/${nas.rel}`
					: volume;

	const submit = async () => {
		const found = problem();
		if (found) {
			setError(found);
			return;
		}
		setBusy(true);
		setError(undefined);
		try {
			// An NFS volume exists first (a volume of the NFS driver on the share's subfolder), then the stack mounts it.
			if (kind === "nfs-volume") {
				await retryAfterConfirm(() =>
					trpcClient.docker.volumes.create.mutate({
						name: volume,
						driver: "nfs",
						nfs: { mount: nas.share, subdir: nas.rel },
					}),
				);
				refreshVolumes(queryClient);
			}
			await retryAfterConfirm(() =>
				trpcClient.stacks.storage.addMount.mutate({
					name: stack.name,
					service,
					kind,
					source,
					target,
					readOnly,
				}),
			);
			onAdded();
			onClose();
		} catch (cause) {
			setError(messageOf(cause, "The mount could not be added."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Add mount"
			subtitle="Stored in neod's override file, applied on the next redeploy"
			icon="database"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={busy || services.length === 0}
						onClick={() => void submit()}
					>
						Add mount
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<RadioCards
					name="mount-kind"
					value={kind}
					onValueChange={(v) => setKind(v as Kind)}
					options={options}
				/>
				<Field label="Service" htmlFor="mount-service">
					<Select
						id="mount-service"
						value={service}
						options={services.length ? services : [""]}
						onChange={(e) => setService(e.target.value)}
					/>
				</Field>
				{kind === "bind" ? (
					<Field
						label="Host path"
						htmlFor="mount-host"
						help="A folder under /srv/stacks. It must exist: Docker would create a missing one owned by root."
					>
						<Input
							id="mount-host"
							mono
							value={host}
							placeholder="/srv/stacks/media"
							onChange={(e) => setHost(e.target.value)}
						/>
					</Field>
				) : null}
				{kind === "volume" || kind === "nfs-volume" ? (
					<Field
						label="Volume name"
						htmlFor="mount-volume"
						help="Created automatically on the first deploy."
					>
						<Input
							id="mount-volume"
							mono
							value={volume}
							onChange={(e) => setVolume(e.target.value)}
						/>
					</Field>
				) : null}
				{kind === "nas" || kind === "nfs-volume" ? (
					<NasPathPicker
						value={nas}
						onChange={setNas}
						wholeShare={kind === "nas" ? { readOnly } : undefined}
						suggestion={suggestion}
					/>
				) : null}
				<Field label="Path in the container" htmlFor="mount-target">
					<Input
						id="mount-target"
						mono
						value={target}
						placeholder="/data"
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
					<Banner kind="error" title="Cannot add this mount">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
