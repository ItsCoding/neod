import { type DeviceView, NETWORK_LABELS, NO_POWER_BUTTON } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { meQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { HOST_NOUN } from "@/lib/words";
import { errorText, timeAgo } from "./format";

export const DEVICES_QUERY_KEY = ["devices", "list"] as const;

/** How the device was approved at the host, as it is recorded: the one who approved stood there. */
const VIA: Record<"button" | "cli", string> = {
	button: "by pressing the power button",
	cli: "by its code, with sudo neo device approve",
};

/** Who let the device in: a device of the owner, or the owner at the host. */
const approval = (device: DeviceView): string =>
	device.approvedVia === "device"
		? `approved by ${device.approvedBy ?? "another device"}`
		: `approved at the ${HOST_NOUN} ${VIA[device.approvedVia]}`;

/** One line under the name: when it was first approved, when it was last seen and from where, and how it was approved. */
function details(device: DeviceView): string {
	const seen =
		device.lastSeenAt === null
			? "never seen since"
			: `last seen ${timeAgo(device.lastSeenAt)}${device.lastNetwork ? ` on ${NETWORK_LABELS[device.lastNetwork]}` : ""}`;
	return `First seen ${timeAgo(device.createdAt)} · ${seen} · ${approval(device)}`;
}

/** The name of a device, with a pencil that turns it into a field (Enter saves, Escape leaves it). */
function DeviceName({
	device,
	onRenamed,
}: {
	device: DeviceView;
	onRenamed: (name: string) => void;
}) {
	const [editing, setEditing] = useState(false);
	const [name, setName] = useState(device.name);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const next = name.trim();
		if (next === "" || next === device.name) {
			setEditing(false);
			return;
		}
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.devices.rename.mutate({ id: device.id, name: next });
			setEditing(false);
			onRenamed(next);
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	if (!editing)
		return (
			<span className="flex items-center gap-1.5">
				<b>{device.name}</b>
				{device.revokedAt === null ? (
					<Button
						size="sm"
						variant="ghost"
						icon="edit"
						aria-label={`Rename ${device.name}`}
						onClick={() => {
							setName(device.name);
							setError(undefined);
							setEditing(true);
						}}
					/>
				) : null}
			</span>
		);
	return (
		<form
			className="flex flex-col gap-1.5"
			onSubmit={(event) => void submit(event)}
		>
			<div className="flex items-center gap-1.5">
				<Input
					aria-label={`Name of ${device.name}`}
					value={name}
					maxLength={200}
					// biome-ignore lint/a11y/noAutofocus: the field replaces the name the owner just chose to edit
					autoFocus
					onChange={(event) => setName(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Escape") setEditing(false);
					}}
				/>
				<Button
					type="submit"
					size="sm"
					variant="primary"
					disabled={busy || name.trim() === ""}
				>
					Save name
				</Button>
				<Button size="sm" onClick={() => setEditing(false)}>
					Cancel
				</Button>
			</div>
			{error ? (
				<span role="alert" className="t12 text-bad">
					{error}
				</span>
			) : null}
		</form>
	);
}

/**
 * Settings > Security & keys > Devices: the browsers the host has approved, with the name the owner gave them, when and where they
 * were last seen and how they were approved. Revoking one signs it out and makes it ask for an approval again; revoking the one in
 * use ends this session too. A host without a readable power button says so: new devices are then approved with the CLI.
 */
export function DevicesCard() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [revoking, setRevoking] = useState<DeviceView>();
	const devices = useQuery({
		queryKey: DEVICES_QUERY_KEY,
		queryFn: () => trpcClient.devices.list.query(),
	});
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: DEVICES_QUERY_KEY });

	let body: ReactNode;
	if (devices.isPending) body = <Skeleton kind="rows" lines={2} />;
	else if (devices.isError)
		body = (
			<Banner kind="error" title="Could not load the devices">
				{errorText(devices.error)}
			</Banner>
		);
	else {
		const { devices: list, thisDevice, powerButton } = devices.data;
		body = (
			<>
				{list.length === 0 ? (
					<Empty
						icon="monitor"
						title="No known devices"
						text="A browser appears here once it has signed in."
					/>
				) : (
					<ul className="flex flex-col gap-2" aria-label="Known devices">
						{list.map((device) => (
							<li
								key={device.id}
								className="card card-b flex items-center justify-between gap-4"
							>
								<div className="min0">
									<DeviceName
										device={device}
										onRenamed={(name) => {
											toast(`Renamed to “${name}”`, { kind: "success" });
											void refresh();
										}}
									/>
									{device.id === thisDevice ? (
										<>
											{" "}
											<Badge kind="info" sq>
												This device
											</Badge>
										</>
									) : null}
									{device.revokedAt !== null ? (
										<>
											{" "}
											<Badge kind="outline" sq>
												Revoked
											</Badge>
										</>
									) : null}
									<p className="muted t13">{details(device)}</p>
								</div>
								{device.revokedAt === null ? (
									<Button
										variant="danger"
										aria-label={`Revoke ${device.name}`}
										onClick={() => setRevoking(device)}
									>
										Revoke…
									</Button>
								) : null}
							</li>
						))}
					</ul>
				)}
				{powerButton ? null : (
					<p className="muted t13" role="note">
						{NO_POWER_BUTTON}
					</p>
				)}
				{revoking ? (
					<ConfirmDialog
						open
						danger
						title={`Revoke ${revoking.name}?`}
						message={
							revoking.id === thisDevice
								? `This is the device you are using. It signs you out here, and it needs the ${HOST_NOUN}'s approval again before it can sign in.`
								: `It is signed out at once and needs the ${HOST_NOUN}'s approval again before it can sign in.`
						}
						confirmLabel="Revoke device"
						onConfirm={async () => {
							await trpcClient.devices.revoke.mutate({ id: revoking.id });
							await refresh();
							// Revoking the device in use ends this session: the page finds out now, not on the next call.
							if (revoking.id === thisDevice)
								void queryClient.invalidateQueries({ queryKey: meQueryKey });
						}}
						onOpenChange={(open) => {
							if (!open) setRevoking(undefined);
						}}
					/>
				) : null}
			</>
		);
	}

	return (
		<section>
			<SectionHead
				title="Devices"
				desc={`Browsers this ${HOST_NOUN} has approved. A new one waits for one of them, for the ${HOST_NOUN}'s power button or for sudo neo device approve with the code its page shows, depending on the network.`}
			/>
			{body}
		</section>
	);
}
