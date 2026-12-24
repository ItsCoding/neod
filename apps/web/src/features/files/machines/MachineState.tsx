import { type FilesMachineView, refusalMessage } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useRef } from "react";
import type { IconName } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { useAccess } from "@/features/access/useAccess";
import { detailKey } from "@/features/machines/detail/queries";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { disksAwayText } from "./MachinesNav";
import { type MachineRow, useUnfoldedDisks } from "./queries";

interface Said {
	icon: IconName;
	title: string;
	text?: string;
}

/** What is said for each state of a machine whose files cannot be shown (`files.machine`). */
export function stateText(view: FilesMachineView, box: string): Said {
	const { name, text } = view;
	switch (view.state) {
		case "away":
			return {
				icon: "monitor",
				title: text ?? `${box} is away`,
				text: `Its machines are shown as they were last known. ${disksAwayText(box)}`,
			};
		case "off":
			return {
				icon: "monitor",
				title: text ?? `${name} is off`,
				text: "Files of a machine can be seen only while it runs.",
			};
		case "setup":
			return {
				icon: "lock",
				title: "Set up access once",
				text: `neod cannot sign in to ${name} yet. Do it once on the machine's page; the terminal uses the same access.`,
			};
		case "starting":
			return {
				icon: "monitor",
				title: text ?? `${name} has no address yet`,
				text: "neod goes on as soon as the machine has an address.",
			};
		case "notstarted":
			return {
				icon: "alert-triangle",
				title: "neod could not open the connection",
				...(text ? { text } : {}),
			};
		case "node":
			return text
				? {
						icon: "alert-circle",
						title: `Node.js in ${name} cannot be used`,
						text,
					}
				: {
						icon: "alert-circle",
						title: `Node.js is not installed in ${name}`,
						text: "neod needs it inside the machine to show files. The terminal works without it.",
					};
		case "hostkey":
			return {
				icon: "alert-triangle",
				title: `${name} is not the machine neod knows`,
				...(text ? { text } : {}),
			};
		case "keyrefused":
			return {
				icon: "lock",
				title: `${name} refuses neod's key`,
				text: `neod reached ${name}, but it does not let ${view.user ?? "the account"} in with neod's key. Remove the terminal access on the machine's page, then set it up again.`,
			};
		case "unreachable":
			return {
				icon: "alert-triangle",
				title: `${name} does not answer`,
				// what kind of failure it was, where neod can tell
				text:
					view.text ??
					"The machine runs, but it cannot be reached over the network.",
			};
		case "ready":
			return { icon: "folder", title: name };
	}
}

/**
 * What stands where a machine's files would be while they cannot be shown: why, and the one thing that helps. The banner
 * and the sidebar stay around it; there is no path bar and no tree.
 */
export function MachineState({
	view,
	row,
	box,
	machines,
	checking,
	starting,
	refusal,
	onRetry,
	onStart,
	onDisk,
}: {
	view: FilesMachineView;
	/** The machine's entry in neod's list, where the list may be read. */
	row: MachineRow | undefined;
	/** What the owner calls the server it is on. */
	box: string;
	/** Whether the Machines app is offered here: without it there is no start, no disks and no machine page. */
	machines: boolean;
	/** The machine is being asked right now. */
	checking: boolean;
	/** "Start machine" is on its way. */
	starting: boolean;
	/** Why neod refused the latest question; it stands in place of what the answer before it said. */
	refusal?: string | undefined;
	onRetry: () => void;
	onStart: () => void;
	onDisk: (disk: string) => void;
}) {
	const go = useGo();
	const toast = useToast();
	const access = useAccess();
	const queryClient = useQueryClient();
	const unfolded = useUnfoldedDisks();
	// A button that was used goes away or waits: the focus stays on the page of the state instead of falling to the start
	const page = useRef<HTMLDivElement>(null);
	const keepFocus = (action: () => void) => () => {
		page.current?.focus();
		action();
	};
	const said: Said = refusal
		? {
				icon: "alert-circle",
				title: `Cannot open the files of ${view.name}`,
				text: refusal,
			}
		: stateText(view, box);
	const viewOnly =
		access?.levels?.machines === "view" && access.network
			? refusalMessage("machines", access.network, "view")
			: undefined;
	const terminal = access?.levels?.shells !== "hidden";

	const openDisks = async () => {
		unfolded.set(view.id, true);
		if (view.state === "away") {
			toast(disksAwayText(box), { kind: "info" });
			return;
		}
		try {
			const detail = await queryClient.fetchQuery({
				queryKey: detailKey(view.name),
				queryFn: () => trpcClient.machines.get.query({ name: view.name }),
				staleTime: 60_000,
			});
			const first = detail.disks[0];
			if (first) onDisk(first.target);
			else toast("This machine has no disk.", { kind: "info" });
		} catch (error) {
			toast(errorText(error), { kind: "error" });
		}
	};

	const disks = machines ? (
		<Button key="disks" size="sm" icon="hard-drive" onClick={openDisks}>
			Its disks
		</Button>
	) : null;
	const machine = machines ? (
		<Button
			key="machine"
			size="sm"
			icon="external-link"
			onClick={() => go(`/machines/${view.name}`)}
		>
			Open the machine
		</Button>
	) : null;
	const again = (label: string) => (
		<Button
			key="again"
			size="sm"
			icon="refresh"
			loading={checking}
			onClick={keepFocus(onRetry)}
		>
			{label}
		</Button>
	);

	let actions: ReactNode = null;
	if (view.state === "away") actions = disks;
	else if (view.state === "off")
		actions = (
			<>
				{machines && row?.state === "stopped" && !row.moving ? (
					<Button
						size="sm"
						icon="play"
						loading={starting}
						disabled={viewOnly !== undefined}
						disabledReason={viewOnly}
						onClick={keepFocus(onStart)}
					>
						Start machine
					</Button>
				) : null}
				{disks}
			</>
		);
	else if (view.state === "setup")
		actions = (
			<>
				{machine}
				{again("Look again")}
				{disks}
			</>
		);
	else if (view.state === "notstarted")
		actions = (
			<>
				{again("Try again")}
				{machine}
				{disks}
			</>
		);
	else if (view.state === "node")
		actions = (
			<>
				{terminal ? (
					<Button
						size="sm"
						icon="terminal"
						onClick={() => go(`/terminal/new?target=${view.name}`)}
					>
						Open terminal
					</Button>
				) : null}
				{again("Look again")}
				{disks}
			</>
		);
	else if (view.state === "hostkey" || view.state === "keyrefused")
		actions = (
			<>
				{machine}
				{again("Look again")}
			</>
		);
	else if (view.state === "unreachable")
		actions = (
			<>
				{again("Try again")}
				{disks}
			</>
		);

	return (
		<div ref={page} className="fb-state fg-state" tabIndex={-1}>
			<p className="sr-only" role="status">
				{said.title}
			</p>
			<Empty
				icon={said.icon}
				title={said.title}
				{...(said.text ? { text: said.text } : {})}
				actions={actions}
			/>
		</div>
	);
}
