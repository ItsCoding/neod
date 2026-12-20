import type { LanDevice } from "@neo/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { targetsKey, useTargets } from "@/features/connectivity/queries";
import { trpcClient } from "@/lib/trpc";
import { useCanChange } from "./queries";

/** Why the button is off, or null when it can be used. */
export function addCheckProblem(
	device: LanDevice,
	hosts: readonly (string | null)[] | undefined,
): string | null {
	if (device.ipv4 === null) return "This device has no IPv4 address to check.";
	if (hosts?.includes(device.ipv4))
		return "A check for this address already exists.";
	return null;
}

/**
 * "Add as check": a Connectivity ping check (group network) for the device's IPv4 address, named after the device. Off, with the
 * reason on hover, for a device without an IPv4 address and for an address that a check already covers.
 */
export function AddCheckButton({ device }: { device: LanDevice }) {
	const targets = useTargets();
	const queryClient = useQueryClient();
	const toast = useToast();
	const canChange = useCanChange();
	const create = useMutation({
		mutationFn: (ip: string) =>
			trpcClient.connectivity.targets.create.mutate({
				name: device.displayName.slice(0, 60),
				kind: "icmp",
				group: "network",
				host: ip,
			}),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: targetsKey });
			toast(`Checking ${device.displayName} now`, { kind: "success" });
		},
		onError: (error) =>
			toast.error(`Could not add a check for ${device.displayName}`, error),
	});
	const problem = addCheckProblem(
		device,
		targets.data?.map((t) => t.host),
	);
	return (
		<Button
			icon="activity"
			disabled={!canChange || targets.isPending}
			disabledReason={problem ?? undefined}
			loading={create.isPending}
			onClick={() => device.ipv4 && create.mutate(device.ipv4)}
		>
			Add as check
		</Button>
	);
}
