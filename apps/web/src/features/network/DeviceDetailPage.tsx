import { type LanDevice, LanDeviceKind, normalizeMac } from "@neo/shared";
import { useState } from "react";
import { DONE, NavLink, useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Field, Input, Select, Textarea } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { Kv, type KvItem } from "@/components/ui/kv";
import { PageHeader } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { Status } from "@/components/ui/status-dot";
import { useToast } from "@/components/ui/toast";
import { ViewOnlyBanner } from "@/features/access/ViewOnlyBanner";
import { errorText, neoCode } from "@/lib/errors";
import { formatDateTime } from "@/lib/format";
import { AddCheckButton } from "./AddCheckButton";
import { DeviceTraffic } from "./DeviceTraffic";
import { KIND_LABEL, SEGMENT_LABEL } from "./devices-model";
import { NetworkPage } from "./NetworkPage";
import { PresenceStrip } from "./PresenceStrip";
import {
	useCanChange,
	useLanDevice,
	useMarkKnown,
	usePinDevice,
	usePresence,
	useRemoveDevice,
	useSaveBasics,
} from "./queries";
import { WakeButton } from "./WakeButton";

const KIND_OPTIONS = [
	{ value: "", label: "Automatic" },
	...LanDeviceKind.options.map((value) => ({
		value,
		label: KIND_LABEL[value],
	})),
];

const when = (ts: number | null) => (ts === null ? "—" : formatDateTime(ts));

function Basics({ device }: { device: LanDevice }) {
	const update = useSaveBasics(device.mac);
	const canChange = useCanChange();
	const toast = useToast();
	const saved = {
		name: device.name ?? "",
		kind: device.kind ?? "",
		note: device.note ?? "",
	};
	const [draft, setDraft] = useState(saved);
	const [problem, setProblem] = useState<string | null>(null);
	const dirtyCount =
		Number(draft.name.trim() !== saved.name) +
		Number(draft.kind !== saved.kind) +
		Number(draft.note.trim() !== saved.note);
	const changed = dirtyCount > 0;
	const edit = (patch: Partial<typeof draft>) => {
		setProblem(null);
		setDraft({ ...draft, ...patch });
	};
	const save = () => {
		setProblem(null);
		const name = draft.name.trim();
		const note = draft.note.trim();
		update.mutate(
			{
				...(name !== saved.name ? { name: name === "" ? null : name } : {}),
				...(draft.kind !== saved.kind
					? {
							kind: draft.kind === "" ? null : LanDeviceKind.parse(draft.kind),
						}
					: {}),
				...(note !== saved.note ? { note: note === "" ? null : note } : {}),
			},
			{
				onSuccess: (next) => {
					setDraft({
						name: next.name ?? "",
						kind: next.kind ?? "",
						note: next.note ?? "",
					});
					toast("Saved", { kind: "success" });
				},
				onError: (error) => setProblem(error.message),
			},
		);
	};
	return (
		<Card title="Basics">
			<form
				className="stack-16"
				onSubmit={(e) => {
					e.preventDefault();
					if (changed) save();
				}}
			>
				{problem ? (
					<Banner kind="error" title="That was not saved">
						{problem}
					</Banner>
				) : null}
				<Field
					label="Name"
					htmlFor="net-dev-name"
					help={
						device.autoName
							? `Without a name of your own: ${device.autoName}`
							: undefined
					}
				>
					<Input
						id="net-dev-name"
						value={draft.name}
						maxLength={63}
						placeholder={device.autoName ?? device.displayName}
						disabled={!canChange}
						onChange={(e) => edit({ name: e.currentTarget.value })}
					/>
				</Field>
				<Field label="Kind" htmlFor="net-dev-kind">
					<Select
						id="net-dev-kind"
						value={draft.kind}
						options={KIND_OPTIONS}
						disabled={!canChange}
						onChange={(e) => edit({ kind: e.currentTarget.value })}
					/>
				</Field>
				<Field label="Note" htmlFor="net-dev-note" optional>
					<Textarea
						id="net-dev-note"
						rows={3}
						maxLength={500}
						value={draft.note}
						disabled={!canChange}
						onChange={(e) => edit({ note: e.currentTarget.value })}
					/>
				</Field>
				<FormFooter
					dirtyCount={canChange ? dirtyCount : 0}
					saving={update.isPending}
					onSave={save}
					onDiscard={() => {
						setProblem(null);
						setDraft(saved);
					}}
				/>
			</form>
		</Card>
	);
}

function Facts({ device }: { device: LanDevice }) {
	const items: KvItem[] = [
		{ k: "Maker", value: device.maker ?? "—" },
		{ k: "IPv4", value: device.ipv4 ?? "—", mono: true },
		...device.ipv6.map((ip, i) => ({
			k: i === 0 ? "IPv6" : `IPv6 (${i + 1})`,
			value: ip,
			mono: true,
		})),
		{
			k: "MAC",
			mono: true,
			copy: device.mac,
			value: (
				<>
					{device.mac}
					{device.privateMac ? (
						<>
							{" "}
							<Badge kind="outline" sq>
								private address
							</Badge>
						</>
					) : null}
				</>
			),
		},
		{
			k: "Segment",
			value: SEGMENT_LABEL[device.vm ? "neo" : "lan"],
		},
		{ k: "First seen", value: when(device.firstSeen) },
		{
			k: "Last seen",
			value: device.online ? "Online now" : when(device.lastSeen),
		},
	];
	if (device.vm)
		items.push({
			k: "Machine",
			value: (
				<NavLink href={`/machines/${encodeURIComponent(device.vm.name)}`}>
					{device.vm.name}
				</NavLink>
			),
		});
	return (
		<Card title="Details">
			<Kv items={items} />
		</Card>
	);
}

function Timeline({ mac }: { mac: string }) {
	const presence = usePresence(mac);
	return (
		<Card title="Online timeline" subtitle="One column per day, last 30 days">
			{presence.isError ? (
				<p className="muted t13">The timeline could not be read.</p>
			) : presence.data ? (
				<PresenceStrip presence={presence.data} now={Date.now()} />
			) : (
				<Skeleton lines={2} />
			)}
		</Card>
	);
}

function Actions({ device }: { device: LanDevice }) {
	const pin = usePinDevice(device.mac, device.displayName);
	const known = useMarkKnown(device.mac, device.displayName);
	const remove = useRemoveDevice();
	const canChange = useCanChange();
	const toast = useToast();
	const go = useGo();
	const [confirming, setConfirming] = useState(false);
	// a device that is on and was found by neo comes back at the next look: the server refuses to forget it
	const removable = device.manual || !device.online;
	return (
		<div className="net-actions">
			<WakeButton device={device} />
			<Button
				icon="pin"
				aria-pressed={device.pinned}
				disabled={!canChange}
				aria-busy={pin.isPending || undefined}
				onClick={() => !pin.isPending && pin.mutate(!device.pinned)}
			>
				{device.pinned ? "Pinned" : "Pin"}
			</Button>
			{device.known ? null : (
				<Button
					icon="check"
					disabled={!canChange}
					aria-busy={known.isPending || undefined}
					onClick={() => !known.isPending && known.mutate(true)}
				>
					Mark as known
				</Button>
			)}
			<AddCheckButton device={device} />
			{removable ? (
				<>
					<Button
						variant="danger"
						icon="trash"
						disabled={!canChange}
						onClick={() => setConfirming(true)}
					>
						Remove
					</Button>
					<ConfirmDialog
						open={confirming}
						onOpenChange={setConfirming}
						title={`Remove ${device.displayName}?`}
						message="neod will forget the name, the note and the history of this device. A device that is on the network will come back as a new one."
						confirmLabel="Remove device"
						danger
						onConfirm={async () => {
							await remove.mutateAsync(device.mac);
							toast(`${device.displayName} removed`, { kind: "success" });
							go("/network/devices", DONE);
						}}
					/>
				</>
			) : null}
		</div>
	);
}

/** The MAC of the address segment: the router hands it over decoded, a link built by hand may still carry `%3A`. */
export function macOfParam(raw: string): string {
	let text = raw;
	try {
		text = decodeURIComponent(raw);
	} catch {
		// not percent-encoded text after all: use it as it is
	}
	return normalizeMac(text) ?? text.toLowerCase();
}

/** Network › Devices › one device: basics (editable), Wake or Start, pin, remove, the 30 day timeline, its traffic and "Add as check". */
export function DeviceDetailPage({ mac: raw }: { mac: string }) {
	const mac = macOfParam(raw);
	const device = useLanDevice(mac);
	const data = device.data;
	return (
		<NetworkPage
			current="devices"
			header={
				<PageHeader
					back={{ label: "Devices", href: "/network/devices" }}
					title={data?.displayName ?? "Device"}
					status={
						data ? (
							<Status kind={data.online ? "running" : "stopped"}>
								{data.online ? "Online" : "Offline"}
							</Status>
						) : undefined
					}
				/>
			}
		>
			<ViewOnlyBanner app="network" />
			{device.isError ? (
				neoCode(device.error) === "NOT_FOUND" ? (
					<Empty
						icon="search"
						title="That device is not in the list"
						text="It may have been removed, or the address is not right."
					/>
				) : (
					<Banner
						kind="error"
						title="The device could not be read"
						action={
							<RetryButton
								loading={device.isFetching}
								onClick={() => void device.refetch()}
							/>
						}
					>
						{errorText(device.error, "")}
					</Banner>
				)
			) : !device.data ? (
				<Skeleton kind="rows" lines={3} />
			) : (
				<div className="stack-16">
					<Actions device={device.data} />
					<Basics key={device.data.mac} device={device.data} />
					<Facts device={device.data} />
					<Timeline mac={device.data.mac} />
					<DeviceTraffic device={device.data} />
				</div>
			)}
		</NetworkPage>
	);
}
