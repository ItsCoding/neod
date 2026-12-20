// Component gallery content (port of docs/design/click-dummy/js/pages/kit.js). Rendered by the /kit
// route and exercised by the accessibility smoke test, so every design-system component appears here.
import type { ReactNode } from "react";
import { Ring } from "@/components/charts/Ring";
import { Spark } from "@/components/charts/Spark";
import { Bars, StackedBar } from "@/components/charts/StackedBar";
import { TimeSeriesChart } from "@/components/charts/TimeSeriesChart";
import {
	Avatar,
	Badge,
	Chip,
	Chips,
	Divider,
	Kbd,
} from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CodeBlock } from "@/components/ui/code-block";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Empty, EmptyLine, Skeleton } from "@/components/ui/empty";
import {
	Checkbox,
	CopyField,
	Field,
	FieldGroup,
	Input,
	Radio,
	RadioCards,
	SecretField,
	Select,
	Slider,
	Stepper,
	Switch,
	Textarea,
} from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { Kv } from "@/components/ui/kv";
import { type LogLine, LogViewer } from "@/components/ui/log-viewer";
import { Menu, SplitButton } from "@/components/ui/menu";
import { PageHeader } from "@/components/ui/page-header";
import { Progress } from "@/components/ui/progress";
import { Refreshing } from "@/components/ui/refreshing";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { Status, StatusDot } from "@/components/ui/status-dot";
import { NameCell, ResponsiveTable, Tile } from "@/components/ui/table";
import { Tabs } from "@/components/ui/tabs";
import { type ToastKind, useToast } from "@/components/ui/toast";
import { Tip } from "@/components/ui/tooltip";
import { UsageBar } from "@/components/ui/usage-bar";
import { AppSidebar } from "@/features/native/AppSidebar";
import { HeroCard } from "@/features/native/HeroCard";

const wave = (n: number, base: number, amp: number) =>
	Array.from(
		{ length: n },
		(_, i) =>
			base + amp * Math.sin(i * 0.21) + amp * 0.4 * Math.sin(i * 0.55 + 2),
	);
const SAMPLE = wave(60, 40, 20);
const WITH_GAP = SAMPLE.map((v, i) => (i >= 24 && i < 32 ? null : v));

const LOG: LogLine[] = [
	{ t: "18:40:02", level: "INFO", msg: "listening on :8096" },
	{ t: "18:40:09", level: "INFO", msg: "library scan finished in 4.1 s" },
	{ t: "18:41:15", level: "WARN", msg: "transcoder queue is 3 deep" },
	{ t: "18:41:48", level: "ERROR", msg: "cannot reach metadata provider" },
	{ t: "18:42:00", level: "FATAL", msg: "out of memory, restarting" },
];
const COMPOSE = `services:
  app:
    image: jellyfin/jellyfin:10.10.3
    restart: unless-stopped
    ports:
      - "8096:8096"
    environment:
      TZ: \${TZ}
    volumes:
      - media:/media # read only`;

const MACHINES = [
	{
		id: "dev-debian-01",
		name: "dev-debian-01",
		os: "Debian 13",
		state: "running",
		ip: "192.168.1.41",
	},
	{ id: "win11", name: "win11", os: "Windows 11", state: "stopped", ip: "" },
	{
		id: "build-01",
		name: "build-01",
		os: "Ubuntu 24.04",
		state: "warn",
		ip: "192.168.1.43",
	},
] as const;
type Machine = (typeof MACHINES)[number];

const row = (...children: ReactNode[]) => (
	<div className="row g8 wrap-f">{children}</div>
);

function ToastButtons() {
	const toast = useToast();
	const messages: Record<ToastKind, string> = {
		success: "Backup finished",
		error: "Could not reach the NAS",
		warn: "Disk is 85% full",
		info: "Copied compose file",
		busy: "Pulling images",
	};
	return row(
		...(Object.keys(messages) as ToastKind[]).map((kind) => (
			<Button
				key={kind}
				size="sm"
				onClick={() =>
					toast(messages[kind], {
						kind,
						sub:
							kind === "error"
								? "nas.lan did not answer within 5 s"
								: undefined,
						action: kind === "error" ? { label: "Try again" } : undefined,
					})
				}
			>
				Toast {kind}
			</Button>
		)),
	);
}

function Buttons() {
	return (
		<>
			{row(
				<Button variant="primary" icon="plus">
					Primary
				</Button>,
				<Button>Secondary</Button>,
				<Button variant="ghost">Ghost</Button>,
				<Button variant="danger" icon="trash">
					Danger
				</Button>,
				<Button variant="danger" solid>
					Danger solid
				</Button>,
				<Button variant="link">Link</Button>,
				<Button disabled>Disabled</Button>,
				<Button variant="primary" loading>
					Loading
				</Button>,
			)}
			<div className="mt12">
				{row(
					<Button size="sm">Small</Button>,
					<Button>Medium</Button>,
					<Button size="lg" variant="primary">
						Large
					</Button>,
					<Button iconOnly icon="settings" aria-label="Settings" />,
					<Button
						iconOnly
						variant="ghost"
						icon="more-vertical"
						aria-label="More"
					/>,
					<SplitButton
						icon="plus"
						items={[
							{ label: "New machine", icon: "monitor" },
							{ label: "New stack", icon: "layers" },
						]}
					>
						New stack
					</SplitButton>,
					<SplitButton
						variant="secondary"
						items={[{ label: "Deploy and pull" }, { label: "Redeploy" }]}
					>
						Deploy
					</SplitButton>,
				)}
			</div>
		</>
	);
}

function Badges() {
	return (
		<>
			{row(
				<Badge kind="running" dot>
					Running
				</Badge>,
				<Badge kind="stopped" dot>
					Stopped
				</Badge>,
				<Badge kind="warn" dot>
					Paused
				</Badge>,
				<Badge kind="error" dot>
					Restarting
				</Badge>,
				<Badge kind="info" dot>
					Updating
				</Badge>,
				<Badge kind="outline" sq>
					git
				</Badge>,
				<Badge kind="warn" icon="download">
					1 update
				</Badge>,
			)}
			<div className="mt12">
				{row(
					<Status kind="running">Running</Status>,
					<Status kind="stopped">Stopped</Status>,
					<Status kind="warn">Paused</Status>,
					<Status kind="error">Restarting</Status>,
					<Status kind="info">Starting</Status>,
					<StatusDot kind="neutral" large />,
				)}
			</div>
			<div className="mt12">
				<Chips
					label="Kind"
					defaultValue="all"
					options={[
						{ value: "all", label: "All", count: 8 },
						{ value: "m", label: "Machines", count: 3 },
						{ value: "s", label: "Stacks", count: 5 },
					]}
				/>
			</div>
			<div className="mt12">
				{row(
					<Chip onRemove={() => {}}>dev</Chip>,
					<Chip onRemove={() => {}}>media</Chip>,
					<Chip icon="plus">Add tag</Chip>,
					<Kbd keys={["G", "S"]} />,
					<Avatar name="Sam" />,
				)}
			</div>
			<Divider label="Divider" />
		</>
	);
}

function TabsAndSegmented() {
	return (
		<>
			<Tabs
				defaultValue="a"
				items={[
					{ id: "a", label: "Overview" },
					{ id: "b", label: "Containers", count: 3 },
					{ id: "c", label: "Env" },
					{ id: "d", label: "Logs", dot: true },
					{ id: "e", label: "Disabled", disabled: true },
				]}
			/>
			{row(
				<Segmented
					label="Range"
					defaultValue="1h"
					options={["1h", "6h", "24h", "7d"].map((v) => ({
						value: v,
						label: v,
					}))}
				/>,
				<Segmented
					label="View"
					size="md"
					defaultValue="a"
					options={[
						{ value: "a", label: "Grid", icon: "grid" },
						{ value: "b", label: "List", icon: "list" },
					]}
				/>,
			)}
		</>
	);
}

function Cards() {
	return (
		<div className="grid grid-3">
			<Card title="Plain card" subtitle="Header and body">
				Body content goes here.
			</Card>
			<Card
				title="With footer"
				footer={
					<>
						<span>Updated 3 min ago</span>
						<Button size="sm">Open</Button>
					</>
				}
			>
				Uses the footer slot.
			</Card>
			<Card interactive href="#/docker/tracker">
				<b>Interactive card</b>
				<div className="dim mt4">
					Hover and focus states, whole card is a link.
				</div>
			</Card>
		</div>
	);
}

function Forms() {
	return (
		<div className="form-grid">
			<Field
				label="Hostname"
				htmlFor="f-host"
				help="Used for mDNS and the browser tab."
			>
				<Input id="f-host" defaultValue="neo-host" suffix=".lan" />
			</Field>
			<Field label="Port" htmlFor="f-port">
				<Input
					id="f-port"
					type="number"
					defaultValue="8096"
					prefix="tcp/"
					mono
				/>
			</Field>
			<Field
				label="Name (invalid)"
				htmlFor="f-name"
				error="Use lowercase letters, digits and dashes."
			>
				<Input id="f-name" defaultValue="Bad Name!" invalid />
			</Field>
			<Field label="Timezone" htmlFor="f-tz">
				<Select
					id="f-tz"
					defaultValue="Europe/Berlin"
					options={[
						"Europe/Berlin",
						"Europe/London",
						"UTC",
						"America/New_York",
					]}
				/>
			</Field>
			<Field label="Memory">
				<Slider
					label="Memory"
					min={1}
					max={32}
					defaultValue={8}
					unit=" GB"
					marks={["1 GB", "16 GB", "32 GB"]}
				/>
			</Field>
			<Field label="vCPUs">
				<Stepper label="vCPUs" min={1} max={12} defaultValue={4} />
			</Field>
			<Field label="Webhook URL">
				<CopyField
					label="Webhook URL"
					value="https://neo-host.lan/hooks/deploy/tracker"
				/>
			</Field>
			<Field label="API token">
				<SecretField
					label="API token"
					defaultValue="sk-live-9fJ2xQ0wLmN41dE7aVb"
				/>
			</Field>
			<Field label="Notes" htmlFor="f-notes" optional>
				<Textarea id="f-notes" placeholder="Optional notes" />
			</Field>
			<div className="col g12">
				<Switch label="Start on boot" defaultChecked />
				<Checkbox
					label="Take a snapshot first"
					desc="Recommended before upgrades"
					defaultChecked
				/>
				<Radio name="stop" label="Shut down (ACPI)" defaultChecked />
				<Radio name="stop" label="Force off" />
			</div>
			<div>
				<Switch
					label="Backup notifications"
					desc="Email when a nightly backup fails"
					defaultChecked
				/>
				<Switch label="Login alerts" desc="Notify on new sessions" />
			</div>
			<div className="span-2">
				<RadioCards
					name="src"
					defaultValue="inline"
					options={[
						{
							value: "inline",
							title: "Inline compose",
							desc: "Paste a compose file",
							icon: "file-text",
						},
						{
							value: "dir",
							title: "Directory",
							desc: "Existing folder on the host",
							icon: "folder",
						},
						{
							value: "git",
							title: "Git repository",
							desc: "Clone and rebuild on push",
							icon: "git",
						},
					]}
				/>
			</div>
			<div className="span-2">
				<FieldGroup
					title="Field group"
					desc="Bordered settings block"
					footer="Saved automatically"
				>
					<Switch label="Auto update" desc="Pull new images nightly" />
				</FieldGroup>
			</div>
		</div>
	);
}

function Feedback() {
	return (
		<>
			<div className="grid grid-2">
				<Banner title="Heads up">
					Snapshots are stored next to the disk image.
				</Banner>
				<Banner
					kind="warn"
					title="Disk is 85% full"
					action={<Button size="sm">Prune</Button>}
				>
					Expand the volume or prune images.
				</Banner>
				<Banner
					kind="error"
					title="Backup failed"
					action={<Button size="sm">Try again</Button>}
				>
					The NAS did not answer.
				</Banner>
				<Banner kind="success" title="All good">
					Everything is up to date.
				</Banner>
			</div>
			<div className="grid grid-2 mt16">
				<Card>
					<Empty
						icon="layers"
						title="No stacks yet"
						text="Deploy your first compose stack from YAML, a folder or a git repository."
						actions={
							<Button variant="primary" icon="plus">
								New stack
							</Button>
						}
					/>
				</Card>
				<Card>
					<Skeleton lines={4} />
				</Card>
			</div>
			<div className="grid grid-2 mt16">
				<Card>
					<Progress label="Pulling images" right="62%" value={62} />
					<div className="mt12">
						<Progress kind="warn" label="Disk" right="88%" value={88} />
					</div>
					<div className="mt12">
						<Progress label="Working" indeterminate />
					</div>
				</Card>
				<Card>
					<UsageBar
						size="lg"
						total={32}
						format={(v) => `${v} GB`}
						segments={[
							{ label: "Machines", value: 7.1 },
							{ label: "Docker", value: 4.5 },
							{ label: "Host", value: 2.6 },
							{ label: "Cache", value: 6.1, kind: "hatched" },
						]}
					/>
				</Card>
			</div>
		</>
	);
}

/** The states every screen has (design rules 2, 5, 7 and 9): refreshing, empty line, error with Try again, a reason for a disabled button, the save bar. */
function States() {
	return (
		<>
			<PageHeader
				title="dev-debian-01"
				back={{ label: "Machines", href: "#" }}
				status={<Status kind="running">Running</Status>}
				subtitle="Debian 13, 2 threads, 4 GB"
			/>
			<div className="grid grid-2 mt16">
				<Card
					title="Refreshing"
					subtitle="Old data stays, a thin bar says it is loading"
				>
					<Refreshing active>
						<Kv
							items={[
								{ k: "Free", value: "212 GB" },
								{ k: "Used", value: "788 GB" },
							]}
						/>
					</Refreshing>
				</Card>
				<Card title="Empty line" subtitle="One line inside a card">
					<EmptyLine action={<Button size="sm">Add device</Button>}>
						No devices yet.
					</EmptyLine>
				</Card>
			</div>
			<div className="grid grid-2 mt16">
				<Card title="Error with Try again">
					<Banner
						kind="error"
						title="Could not load the keys"
						action={<RetryButton />}
					>
						The host did not answer.
					</Banner>
				</Card>
				<Card title="A button that says why it waits">
					<Button variant="primary" disabledReason="Choose a disk first.">
						Create machine
					</Button>
				</Card>
			</div>
			<div className="mt16">
				<FormFooter dirtyCount={2} onSave={() => {}} onDiscard={() => {}} />
			</div>
		</>
	);
}

function CodeAndLogs() {
	return (
		<div className="grid grid-2">
			<CodeBlock code={COMPOSE} lang="yaml" title="compose.yaml" lines />
			<div className="stack-12">
				<CodeBlock
					code={
						"$ docker compose up -d --build\nsudo systemctl restart cloudflared  # tunnel"
					}
					lang="sh"
				/>
				<CodeBlock
					code={"TZ=Europe/Berlin\nDB_PASSWORD=change-me\n# comment"}
					lang="env"
				/>
				<LogViewer title="tracker-app-1" sub="live" lines={LOG} height={120} />
			</div>
		</div>
	);
}

function Charts() {
	const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
	return (
		<>
			<div className="grid grid-3">
				<Card title="Area">
					<TimeSeriesChart
						ariaLabel="Value over the last hour"
						series={[{ data: SAMPLE, label: "Value", unit: " %", dec: 0 }]}
						max={100}
						ticks={[50, 100]}
						xlabels={["−60m", "−30m", "now"]}
						height={110}
					/>
				</Card>
				<Card title="Area with a gap">
					<TimeSeriesChart
						ariaLabel="Value with missing samples"
						series={[{ data: WITH_GAP, label: "Value", unit: " %", dec: 0 }]}
						max={100}
						ticks={[50, 100]}
						xlabels={["−60m", "−30m", "now"]}
						height={110}
					/>
				</Card>
				<Card title="Bars">
					<Bars
						ariaLabel="Disk written per day"
						data={days.map((label, i) => ({
							label,
							value: 20 + ((i * 37) % 50),
						}))}
						height={110}
						unit=" GB"
					/>
				</Card>
				<Card title="Stacked">
					<StackedBar
						ariaLabel="Disk by workload per day"
						data={days.slice(0, 5).map((label, i) => ({
							label,
							parts: [
								{ label: "Machines", value: 20 + i * 5 },
								{ label: "Docker", value: 10 + i * 3 },
							],
						}))}
						height={110}
						unit=" GB"
					/>
				</Card>
			</div>
			<div className="row g24 mt16">
				<Ring value={23} size={80} label="23%" sub="CPU" />
				<Ring value={78} size={80} label="78%" sub="disk" />
				<Ring value={94} size={80} label="94%" sub="full" />
				<div style={{ width: 140 }}>
					<Spark
						data={SAMPLE.slice(-30)}
						height={36}
						max={100}
						ariaLabel="CPU trend"
					/>
				</div>
			</div>
		</>
	);
}

function Overlays() {
	return (
		<>
			{row(
				<Dialog
					trigger={<Button>Dialog</Button>}
					title="Edit machine"
					subtitle="dev-debian-01"
					icon="monitor"
					footer={
						<>
							<Button variant="ghost">Cancel</Button>
							<Button variant="primary">Save</Button>
						</>
					}
				>
					<Field label="Name" htmlFor="d-name">
						<Input id="d-name" defaultValue="dev-debian-01" />
					</Field>
				</Dialog>,
				<ConfirmDialog
					trigger={<Button>Confirm (danger)</Button>}
					title="Delete snapshot?"
					message="pre-upgrade will be removed from dev-debian-01. This cannot be undone."
					confirmLabel="Delete item"
					danger
					onConfirm={() => {}}
				/>,
				<ConfirmDialog
					trigger={<Button>Type to confirm</Button>}
					title="Delete stack tracker?"
					message="Containers and networks are removed. Volumes are kept unless you delete them too."
					confirmLabel="Delete stack"
					confirmText="tracker"
					danger
					onConfirm={() => {}}
				/>,
				<Dialog
					drawer
					trigger={<Button>Drawer</Button>}
					title="Details"
					subtitle="Right panel on desktop, sheet on phone"
					footer={<Button>Close</Button>}
				>
					<Kv
						items={[
							{
								k: "Image",
								value: "jellyfin/jellyfin:10.10.3",
								mono: true,
								copy: "jellyfin/jellyfin:10.10.3",
							},
						]}
					/>
				</Dialog>,
				<Menu
					trigger={<Button icon="more-horizontal">Menu</Button>}
					items={[
						{ heading: "Actions" },
						{ label: "Restart", icon: "restart" },
						{ label: "Snapshot", icon: "camera", kbd: "S" },
						{ divider: true },
						{ label: "Delete", icon: "trash", danger: true },
						{ label: "Disabled", disabled: true },
					]}
				/>,
				<Tip text="This is a tooltip">
					<Button>Tooltip</Button>
				</Tip>,
			)}
			<div className="mt12">
				<ToastButtons />
			</div>
		</>
	);
}

function Tables() {
	return (
		<ResponsiveTable<Machine>
			columns={[
				{
					key: "name",
					label: "Name",
					render: (r) => <NameCell icon="monitor" title={r.name} sub={r.os} />,
				},
				{
					key: "state",
					label: "Status",
					render: (r) => <Status kind={r.state}>{r.state}</Status>,
				},
				{
					key: "ip",
					label: "IP",
					render: (r) => <span className="mono">{r.ip || "—"}</span>,
				},
			]}
			rows={[...MACHINES]}
			rowKey={(r) => r.id}
			rowHref={(r) => `#/machines/${r.id}`}
			onNavigate={() => {}}
			menu={(r) => [
				{ label: "Open", icon: "arrow-up-right", href: `#/machines/${r.id}` },
				{ label: "Delete", icon: "trash", danger: true },
			]}
			lead={() => <Tile icon="monitor" />}
			title={(r) => r.name}
			sub={(r) => r.os}
			trail={(r) => <Status kind={r.state}>{r.state}</Status>}
		/>
	);
}

function KeyValue() {
	return (
		<Card flush>
			<Kv
				items={[
					{
						k: "Image",
						value: "jellyfin/jellyfin:10.10.3",
						mono: true,
						copy: "jellyfin/jellyfin:10.10.3",
					},
					{ k: "Status", value: <Status kind="running">Running</Status> },
					{ k: "Restart policy", value: "unless-stopped" },
				]}
			/>
		</Card>
	);
}

function HeroCards() {
	return (
		<HeroCard
			back={{ label: "Machines", href: "/machines" }}
			tile={<Tile icon="terminal" lg />}
			title="dev-debian-01"
			badges={
				<Badge kind="running" dot>
					Running
				</Badge>
			}
			sub="Debian 13 · 4 vCPU · 8 GB · 150 GB"
			facts={[
				{ label: "IP", value: "10.0.0.41" },
				{ label: "Uptime", value: "6 d 2 h" },
				{ label: "Autostart", value: "On" },
			]}
			actions={
				<>
					<Button variant="primary" icon="terminal">
						Console
					</Button>
					<Button icon="restart">Restart</Button>
				</>
			}
			more={[
				{ label: "Clone", icon: "copy" },
				{ divider: true },
				{ label: "Delete", icon: "trash", danger: true },
			]}
		/>
	);
}

function AppSidebars() {
	return (
		<div
			style={{ width: 232, border: "1px solid var(--line)", borderRadius: 8 }}
		>
			<AppSidebar
				app="docker"
				pathname="/docker/immich/logs"
				onNavigate={() => {}}
				sections={[
					{
						id: "roots",
						items: [
							{
								id: "stacks",
								label: "Stacks",
								href: "/docker",
								icon: "layers",
								count: 7,
							},
							{
								id: "containers",
								label: "Containers",
								href: "/docker/containers",
								icon: "container",
								count: 23,
							},
						],
					},
					{
						id: "stack-list",
						title: "Stacks",
						action: { label: "New stack", icon: "plus", href: "/docker/new" },
						items: [
							{
								id: "immich",
								label: "immich",
								href: "/docker/immich",
								dot: "running",
							},
							{
								id: "tracker",
								label: "tracker",
								href: "/docker/tracker",
								dot: "error",
							},
						],
					},
				]}
			/>
		</div>
	);
}

export type KitSection = {
	id: string;
	title: string;
	desc: string;
	Body: () => ReactNode;
};

export const KIT_SECTIONS: KitSection[] = [
	{
		id: "buttons",
		title: "Buttons",
		desc: "primary, secondary, ghost, danger, link; sm / md / lg; icon only; loading; disabled; split.",
		Body: Buttons,
	},
	{ id: "badges", title: "Badges, status, chips", desc: "", Body: Badges },
	{ id: "tabs", title: "Tabs and segmented", desc: "", Body: TabsAndSegmented },
	{ id: "cards", title: "Cards", desc: "", Body: Cards },
	{
		id: "forms",
		title: "Forms",
		desc: "Native controls, styled. Phones get 44px targets and 16px text.",
		Body: Forms,
	},
	{
		id: "feedback",
		title: "Banners, empty, loading, progress",
		desc: "",
		Body: Feedback,
	},
	{
		id: "states",
		title: "States, page header, save bar",
		desc: "Refreshing, EmptyLine, RetryButton, a disabled button with its reason, PageHeader with back and status, FormFooter.",
		Body: States,
	},
	{ id: "code", title: "Code and logs", desc: "", Body: CodeAndLogs },
	{
		id: "charts",
		title: "Charts",
		desc: "Area/line with gaps, sparkline, bars, stacked bars, ring.",
		Body: Charts,
	},
	{
		id: "overlays",
		title: "Overlays",
		desc: "Dialogs are bottom sheets on phones; menus are action sheets.",
		Body: Overlays,
	},
	{
		id: "tables",
		title: "Tables",
		desc: "ResponsiveTable: table on desktop, list rows on phones.",
		Body: Tables,
	},
	{ id: "kv", title: "Key / value", desc: "", Body: KeyValue },
	{
		id: "hero",
		title: "Hero card",
		desc: "The top of a detail screen: back link, tile, name, badges, actions with a More menu, key facts.",
		Body: HeroCards,
	},
	{
		id: "sidebar",
		title: "App sidebar",
		desc: "The sidebar of an app window: sections, counts, state dots, an active item.",
		Body: AppSidebars,
	},
];
