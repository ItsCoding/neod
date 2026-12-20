import { NetworkCreateInput } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Switch } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { networksKey } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

/** A Docker network of your own. Checked with the shared schema before it is sent (private range, no overlap with neo's). */
export function CreateNetworkDialog({
	existing,
	onClose,
}: {
	existing: string[];
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [name, setName] = useState("");
	const [subnet, setSubnet] = useState("");
	const [internal, setInternal] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const parsed = NetworkCreateInput.safeParse({
		name,
		internal,
		...(subnet.trim() ? { subnet: subnet.trim() } : {}),
	});
	const issue = (path: string) =>
		parsed.success
			? undefined
			: parsed.error.issues.find((i) => i.path[0] === path)?.message;
	const nameProblem =
		name === ""
			? undefined
			: existing.includes(name)
				? `${name} already exists.`
				: issue("name") &&
					"Use letters, digits, _ . - (starting with a letter or digit).";
	const subnetProblem = subnet.trim() === "" ? undefined : issue("subnet");
	const ready = parsed.success && name !== "" && !existing.includes(name);

	const save = async () => {
		if (!parsed.success) return;
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.docker.networks.create.mutate(parsed.data);
			void queryClient.invalidateQueries({ queryKey: networksKey });
			toast(`Network ${name} created`, { kind: "success" });
			onClose();
		} catch (cause) {
			setError(messageOf(cause, "The network could not be created."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Create network"
			subtitle="A bridge network containers can join"
			icon="network"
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
						Create network
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<Field label="Name" htmlFor="net-name" error={nameProblem}>
					<Input
						id="net-name"
						mono
						value={name}
						placeholder="shared-db"
						invalid={Boolean(nameProblem)}
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				<Field
					label="Subnet"
					htmlFor="net-subnet"
					optional
					error={subnetProblem}
					help="Leave empty to let Docker choose. A private IPv4 range from /16 to /29."
				>
					<Input
						id="net-subnet"
						mono
						value={subnet}
						placeholder="192.168.50.0/24"
						invalid={Boolean(subnetProblem)}
						onChange={(e) => setSubnet(e.target.value)}
					/>
				</Field>
				<Switch
					label="Internal"
					desc="Containers on this network cannot reach the outside world."
					checked={internal}
					onChange={(e) => setInternal(e.target.checked)}
				/>
				{error ? (
					<Banner kind="error" title="Could not create">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
