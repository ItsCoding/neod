import type { PushDeviceView } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import type { MenuItem } from "@/components/ui/menu";
import { type Column, ResponsiveTable, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { trpcClient } from "@/lib/trpc";
import {
	currentPushSubscription,
	pushUnavailableReason,
	subscribeThisDevice,
	unsubscribeThisDevice,
} from "@/pwa-register";
import { errorText, timeAgo } from "../format";
import {
	guessDeviceName,
	rememberThisDevice,
	thisDeviceId,
	useRefreshNotifications,
} from "./queries";

const lastText = (d: PushDeviceView) =>
	d.lastOkAt === null ? "No message yet" : timeAgo(d.lastOkAt);

/** What this browser can do about push: why it cannot, and whether it already has a subscription. */
function useBrowserPush() {
	return useQuery({
		queryKey: ["notifications", "browser-push"],
		queryFn: async () => ({
			unavailable: await pushUnavailableReason(),
			subscribed: (await currentPushSubscription()) !== null,
		}),
		staleTime: 0,
	});
}

/** Settings › Notifications › Push: the devices that get messages, and turning push on for the one in your hand. */
export function PushCard({ devices }: { devices: PushDeviceView[] }) {
	const toast = useToast();
	const refresh = useRefreshNotifications();
	const browser = useBrowserPush();
	const [name, setName] = useState(() => guessDeviceName());
	const [busy, setBusy] = useState(false);
	const [testing, setTesting] = useState(false);
	const [problem, setProblem] = useState<string>();
	const [renaming, setRenaming] = useState<PushDeviceView>();
	const [removing, setRemoving] = useState<PushDeviceView>();
	const mine = thisDeviceId();
	const onHere =
		browser.data?.subscribed === true &&
		mine !== null &&
		devices.some((d) => d.id === mine);

	const turnOn = async () => {
		setBusy(true);
		setProblem(undefined);
		try {
			const { key } = await trpcClient.notifications.vapidPublicKey.query();
			const made = await subscribeThisDevice(key);
			if (!made.ok) {
				setProblem(made.message);
				return;
			}
			const device = await trpcClient.notifications.subscribe.mutate({
				...made.keys,
				name: name.trim() || guessDeviceName(),
			});
			rememberThisDevice(device.id);
			await refresh();
			await browser.refetch();
			toast("Push is on for this device", { kind: "success" });
		} catch (cause) {
			setProblem(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const turnOff = async () => {
		setBusy(true);
		setProblem(undefined);
		try {
			const endpoint = await unsubscribeThisDevice();
			await trpcClient.notifications.unsubscribe.mutate(
				mine ? { id: mine } : endpoint ? { endpoint } : {},
			);
			rememberThisDevice(null);
			await refresh();
			await browser.refetch();
			toast("Push is off for this device", { kind: "success" });
		} catch (cause) {
			setProblem(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const sendTest = async (id?: string) => {
		setTesting(true);
		try {
			const r = await trpcClient.notifications.testPush.mutate(
				id ? { id } : undefined,
			);
			toast(r.message, { kind: r.ok ? "success" : "error" });
			await refresh();
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
		} finally {
			setTesting(false);
		}
	};

	const columns: Column<PushDeviceView>[] = [
		{
			key: "name",
			label: "Device",
			render: (d) => (
				<div className="cell-name">
					<Tile icon="smartphone" />
					<div className="name-2">
						<b>
							{d.name}
							{d.id === mine ? (
								<Badge kind="info" sq>
									This device
								</Badge>
							) : null}
						</b>
						<span className="mono">{d.service}</span>
					</div>
				</div>
			),
		},
		{
			key: "last",
			label: "Last message",
			width: "190px",
			render: (d) =>
				d.lastError ? (
					<span className="t12" title={d.lastError}>
						<Badge kind="warn" sq>
							Failed
						</Badge>
					</span>
				) : (
					<span className="t12 muted">{lastText(d)}</span>
				),
		},
	];

	const menu = (d: PushDeviceView): MenuItem[] => [
		{ label: "Send a test", icon: "send", onSelect: () => void sendTest(d.id) },
		{ label: "Rename…", icon: "edit", onSelect: () => setRenaming(d) },
		{ divider: true },
		{
			label: "Remove…",
			icon: "trash",
			danger: true,
			onSelect: () => setRemoving(d),
		},
	];

	return (
		<section aria-label="Push">
			<Card
				title="Push"
				subtitle="To the devices where you turned it on, through neod's own app. On an iPhone this needs neod added to the Home Screen first."
				actions={
					<Button
						size="sm"
						icon="send"
						loading={testing}
						onClick={() => void sendTest()}
						{...(devices.length === 0
							? { disabledReason: "Turn on push on a device first." }
							: {})}
					>
						Send a test
					</Button>
				}
			>
				<div className="stack-16">
					{browser.data?.unavailable ? (
						<Banner
							kind="info"
							title="Push cannot be turned on in this browser"
						>
							{browser.data.unavailable}
						</Banner>
					) : onHere ? (
						<div className="row g8">
							<Badge kind="success">On for this device</Badge>
							<Button size="sm" loading={busy} onClick={() => void turnOff()}>
								Turn off on this device
							</Button>
						</div>
					) : (
						<div className="grid grid-2">
							<Field
								label="Name of this device"
								htmlFor="push-name"
								help="Shown in the list below, so you know which device gets messages."
							>
								<Input
									id="push-name"
									maxLength={80}
									value={name}
									onChange={(e) => setName(e.target.value)}
								/>
							</Field>
							<div className="row" style={{ alignItems: "flex-end" }}>
								<Button
									variant="primary"
									icon="check"
									loading={busy}
									disabled={browser.isPending}
									onClick={() => void turnOn()}
								>
									Turn on push on this device
								</Button>
							</div>
						</div>
					)}
					{problem ? (
						<Banner kind="error" title="Push was not turned on">
							{problem}
						</Banner>
					) : null}
					<ResponsiveTable
						columns={columns}
						rows={devices}
						rowKey={(d) => d.id}
						menu={menu}
						menuLabel={(d) => `More actions for ${d.name}`}
						lead={() => <Tile icon="smartphone" />}
						title={(d) => d.name}
						sub={(d) => (
							<span>
								{d.service} · {d.lastError ?? lastText(d)}
							</span>
						)}
						empty={
							<p className="t13 muted">No device gets push messages yet.</p>
						}
					/>
				</div>
			</Card>
			{renaming ? (
				<RenameDialog
					device={renaming}
					onClose={() => setRenaming(undefined)}
				/>
			) : null}
			{removing ? (
				<ConfirmDialog
					open
					title={`Remove ${removing.name}?`}
					message="This device stops getting messages from neod. Turn push on again on that device to get them back."
					confirmLabel="Remove device"
					danger
					onOpenChange={(open) => !open && setRemoving(undefined)}
					onConfirm={async () => {
						await trpcClient.notifications.unsubscribe.mutate({
							id: removing.id,
						});
						if (removing.id === mine) {
							await unsubscribeThisDevice();
							rememberThisDevice(null);
						}
						await refresh();
						await browser.refetch();
					}}
				/>
			) : null}
		</section>
	);
}

function RenameDialog({
	device,
	onClose,
}: {
	device: PushDeviceView;
	onClose: () => void;
}) {
	const toast = useToast();
	const refresh = useRefreshNotifications();
	const [name, setName] = useState(device.name);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const valid = name.trim().length > 0 && name.trim().length <= 80;
	const save = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.notifications.renameDevice.mutate({
				id: device.id,
				name: name.trim(),
			});
			await refresh();
			toast("Device renamed", { kind: "success" });
			onClose();
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Rename device"
			icon="smartphone"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						type="submit"
						form="rename-device-form"
						variant="primary"
						loading={busy}
						disabled={!valid}
					>
						Save
					</Button>
				</>
			}
		>
			<form
				id="rename-device-form"
				onSubmit={(event) => {
					event.preventDefault();
					if (valid) void save();
				}}
			>
				<Field label="Name" htmlFor="device-name" error={error}>
					<Input
						id="device-name"
						maxLength={80}
						value={name}
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
			</form>
		</Dialog>
	);
}
