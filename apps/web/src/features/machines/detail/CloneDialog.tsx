import type {
	CreateMachineInput,
	DiskBus,
	Machine,
	MachineDetail,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { messageOf } from "@/features/machines/detail/queries";
import { IdentityChoice } from "@/features/machines/IdentityChoice";
import { hasChoice, usePlaces } from "@/features/machines/places";
import { refreshCapacity } from "@/features/machines/queries";
import { useMachines } from "@/features/machines/useMachines";
import { ownIdentityByDefault } from "@/features/machines/wizard/first-start";
import { nameError } from "@/features/machines/wizard/validate";
import { trpcClient } from "@/lib/trpc";

const GIB = 1024 ** 3;

/** The clone input of a detail: same guest OS, vCPUs, memory and disk size; the network of its first NIC. */
export function cloneInput(
	machine: MachineDetail,
	name: string,
	opId: string,
	ownIdentity: boolean,
): CreateMachineInput {
	const bus = machine.disks[0]?.bus;
	const nic = machine.nics[0];
	const largest = Math.max(0, ...machine.disks.map((d) => d.capacityBytes));
	return {
		opId,
		name,
		preset: machine.preset ?? "other",
		source: { kind: "clone", from: machine.name },
		vcpus: machine.vcpus,
		memoryMiB: machine.memoryMiB,
		diskGiB: Math.min(4096, Math.max(1, Math.ceil(largest / GIB))),
		diskBus: (bus === "sata" ? bus : "virtio") as DiskBus,
		network:
			nic?.source.kind === "bridge" && nic.source.bridge === "br0"
				? { kind: "bridge", bridge: "br0" }
				: { kind: "nat" },
		startAfter: false,
		ownIdentity,
	};
}

/** Clones the machine with `machines.create` (source `clone`). The copy appears in the list when its job is done. */
export function CloneDialog({
	machine,
	onClose,
}: {
	machine: MachineDetail;
	onClose: () => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { machines } = useMachines();
	const [name, setName] = useState(`${machine.name}-clone`);
	const [ownIdentity, setOwnIdentity] = useState(
		ownIdentityByDefault(machine.os.family),
	);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const places = usePlaces(machine.box === "local").data;
	const problem = name
		? nameError(
				name,
				machines.map((m: Machine) => m.name),
			)
		: null;

	async function clone() {
		setBusy(true);
		setError(null);
		try {
			await trpcClient.machines.create.mutate(
				cloneInput(machine, name, crypto.randomUUID(), ownIdentity),
			);
			void refreshCapacity(queryClient);
			toast(`Cloning ${machine.name} to ${name}…`, { kind: "busy" });
			onClose();
		} catch (failure) {
			setError(messageOf(failure));
			setBusy(false);
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={`Clone ${machine.name}`}
			subtitle="A full copy with the same guest OS, vCPUs, memory and disk size."
			icon="copy"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={Boolean(problem)}
						onClick={() => void clone()}
					>
						Clone machine
					</Button>
				</>
			}
		>
			{error ? <Banner kind="error">{error}</Banner> : null}
			<Field
				label="Name"
				htmlFor="clone-name"
				error={problem ?? undefined}
				help="Lowercase letters, digits and dashes."
			>
				<Input
					id="clone-name"
					name="name"
					mono
					value={name}
					invalid={Boolean(problem)}
					onChange={(event) => setName(event.target.value)}
				/>
			</Field>
			<div className="mt16">
				<IdentityChoice
					source={machine.name}
					family={machine.os.family}
					checked={ownIdentity}
					onChange={setOwnIdentity}
				/>
			</div>
			{hasChoice(places) ? (
				<p className="help mt8">
					The disks of the copy lie on the system disk. Move disk, on its
					Hardware tab, takes them to a data disk.
				</p>
			) : null}
		</Dialog>
	);
}
