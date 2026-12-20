import { VolumeName } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { useDockerFeatures, volumesKey } from "@/features/docker/queries";
import { NasPathPicker } from "@/features/docker/stack/NasPathPicker";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

/** A local volume, or (with `docker.nas`) a volume stored in a subfolder of a NAS share over NFS. */
export function CreateVolumeDialog({
	existing,
	onClose,
}: {
	existing: string[];
	onClose: () => void;
}) {
	const features = useDockerFeatures();
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [name, setName] = useState("");
	const [driver, setDriver] = useState<"local" | "nfs">("local");
	const [nas, setNas] = useState({ share: "", rel: "" });
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const nameProblem =
		name === ""
			? undefined
			: !VolumeName.safeParse(name).success
				? "Use letters, digits, _ . - (starting with a letter or digit)."
				: existing.includes(name)
					? `${name} already exists.`
					: undefined;
	const nasProblem =
		driver === "nfs" && nas.rel === ""
			? "Choose a subfolder of the share."
			: undefined;
	const ready = name !== "" && !nameProblem && !nasProblem;

	const save = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.docker.volumes.create.mutate(
					driver === "nfs"
						? { name, driver, nfs: { mount: nas.share, subdir: nas.rel } }
						: { name, driver },
				),
			);
			void queryClient.invalidateQueries({ queryKey: volumesKey });
			toast(`Volume ${name} created`, { kind: "success" });
			onClose();
		} catch (cause) {
			setError(messageOf(cause, "The volume could not be created."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Create volume"
			subtitle="A named volume managed by Docker"
			icon="database"
			size="sm"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={!ready || busy}
						onClick={() => void save()}
					>
						Create volume
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<Field label="Name" htmlFor="vol-name" error={nameProblem}>
					<Input
						id="vol-name"
						mono
						value={name}
						placeholder="paperless_media"
						invalid={Boolean(nameProblem)}
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				{features.nas ? (
					<Field label="Driver" htmlFor="vol-driver">
						<Select
							id="vol-driver"
							value={driver}
							options={[
								{ value: "local", label: "local (on this host)" },
								{ value: "nfs", label: "nfs (NAS share)" },
							]}
							onChange={(e) => setDriver(e.target.value as "local" | "nfs")}
						/>
					</Field>
				) : null}
				{driver === "nfs" && features.nas ? (
					<NasPathPicker value={nas} onChange={setNas} />
				) : null}
				{error ? (
					<Banner kind="error" title="Could not create">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
