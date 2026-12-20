import {
	type QuickAction,
	QuickActionsTileConfig,
	readTileConfig,
	type TileSize,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useItems } from "@/features/backups/queries";
import { RunAllDialog } from "@/features/backups/shell/dialogs";
import { maintenanceRefreshKeys } from "@/features/maintenance/keys";
import { useLanTopology } from "@/features/network/queries";
import { aptStatusKey } from "@/features/settings/updates/queries";
import { useRunNow } from "@/features/speedtest/queries";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { TileHead, TileNote } from "./parts";
import {
	actionFeature,
	actionIcon,
	actionKey,
	actionLabel,
	runAction,
} from "./quick-actions";
import type { TileDef } from "./registry";
import { QuickActionsConfig } from "./sheets/QuickActionsConfig";
import { WakeAction } from "./WakeAction";

/** The Backups app's own "Back up everything now" dialog, on the items it would run (read when the dialog opens). */
function BackupAllDialog({ onClose }: { onClose: () => void }) {
	const toast = useToast();
	const items = useItems();
	// an answer that cannot be read closes the dialog with a reason; a dialog on an empty list would say "nothing is switched on"
	useEffect(() => {
		if (items.isError) {
			toast("Could not read the backups", { kind: "error" });
			onClose();
		}
	}, [items.isError, toast, onClose]);
	if (!items.data) return null;
	return <RunAllDialog items={items.data} onClose={onClose} />;
}

/** One of the three actions that start something: asks first, then does what the app's own button does. */
function RunButton({ action }: { action: QuickAction }) {
	const def = runAction(action.type);
	const [asking, setAsking] = useState(false);
	const toast = useToast();
	const queryClient = useQueryClient();
	const speed = useRunNow();
	if (!def) return null;
	const run = async () => {
		if (def.type === "check-updates") {
			const result = await trpcClient.maintenance.checkAll.mutate();
			// what the Maintenance page's own "Check now" refreshes: its keys and the host's package status
			for (const queryKey of [...maintenanceRefreshKeys, aptStatusKey])
				void queryClient.invalidateQueries({ queryKey });
			toast(
				result.started
					? "Checking for updates"
					: "A check started a moment ago",
				{ kind: "success" },
			);
		} else {
			await speed.mutateAsync();
			toast("Speed test started", { kind: "success" });
		}
	};
	return (
		<>
			<Button
				size="sm"
				variant="secondary"
				icon={def.icon}
				onClick={() => setAsking(true)}
			>
				{def.label}
			</Button>
			{def.type === "backup-all" ? (
				asking ? (
					<BackupAllDialog onClose={() => setAsking(false)} />
				) : null
			) : def.ask ? (
				<ConfirmDialog
					open={asking}
					onOpenChange={setAsking}
					title={def.ask.title}
					message={def.ask.message}
					confirmLabel={def.ask.confirm}
					onConfirm={run}
				/>
			) : null}
		</>
	);
}

function ActionButton({ action }: { action: QuickAction }) {
	const features = useFeatures();
	const needed = actionFeature(action);
	// the host does not have what the action needs: the button is left out (the tile says so when none is left)
	if (needed && features && !features.includes(needed)) return null;
	if (action.type === "open")
		return (
			<Button size="sm" variant="secondary" icon={actionIcon(action)} asChild>
				<NavLink href={action.href}>{action.label}</NavLink>
			</Button>
		);
	if (action.type === "wake") return <WakeButton action={action} />;
	return <RunButton action={action} />;
}

/** The map of the network is read only for a Wake action (and only on a host that has the Network app: the caller checked). */
function WakeButton({
	action,
}: {
	action: Extract<QuickAction, { type: "wake" }>;
}) {
	const topology = useLanTopology();
	const device = topology.data?.devices.find((d) => d.mac === action.mac);
	if (!device)
		return (
			<Button
				size="sm"
				variant="secondary"
				icon="power"
				disabled
				title="neod has not seen this device"
			>
				{actionLabel(action)}
			</Button>
		);
	return device.online ? (
		<Button
			size="sm"
			variant="secondary"
			icon="power"
			disabled
			title={`${device.displayName} is online`}
		>
			{actionLabel(action, device.displayName)}
		</Button>
	) : (
		<WakeAction device={device} />
	);
}

function QuickActionsBody({
	size,
	config,
}: {
	size: TileSize;
	config: unknown;
}) {
	const actions = readTileConfig(QuickActionsTileConfig, config)?.actions;
	if (!actions)
		return (
			<TileNote
				icon="zap"
				title="Quick actions"
				text="No actions are chosen. Use Change in edit mode to pick up to six."
			/>
		);
	return (
		<div className="hm-body">
			<TileHead icon="zap" title="Quick actions" />
			<div className={`hm-actions is-${size}`}>
				{actions.map((a) => (
					<ActionButton key={actionKey(a)} action={a} />
				))}
			</div>
		</div>
	);
}

export const quickActionsTile: TileDef = {
	kind: "quick-actions",
	title: "Quick actions",
	blurb:
		"Up to six buttons: open a page, back up, check for updates, run a speed test, wake a device.",
	icon: "zap",
	sizes: ["2x1", "1x2", "2x2"],
	defaultSize: "2x1",
	previewConfig: {
		actions: [
			{ type: "backup-all" },
			{ type: "check-updates" },
			{ type: "speed-test" },
		],
	},
	component: ({ size, config }) => (
		<QuickActionsBody size={size} config={config} />
	),
	// a tile of buttons has no page of its own: each button goes where it says
	open: () => null,
	configure: QuickActionsConfig,
};
