import type { Stack } from "@neo/shared";
import { type ReactNode, useCallback, useState } from "react";
import { DONE, useGo } from "@/components/shell/nav";
import type { MenuItem } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import { stackHref } from "@/features/docker/format";
import { DeleteStackDialog } from "@/features/docker/stack/DeleteStackDialog";
import { DeployDialog } from "@/features/docker/stack/DeployDialog";
import { DuplicateDialog } from "@/features/docker/stack/DuplicateDialog";
import { stackBox } from "@/features/docker/stack-box";
import { useStackAction } from "@/features/docker/useStacks";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { trpcClient } from "@/lib/trpc";

/** The address a stack opens: its first public name, else the internal one. */
export function openUrlOf(
	stack: Pick<Stack, "publicHostnames" | "internalUrl">,
): string | null {
	const host = stack.publicHostnames[0];
	if (host) return `https://${host}`;
	return stack.internalUrl;
}

/** Saves text as a file in the browser. */
export function downloadText(
	filename: string,
	text: string,
	type = "text/plain",
) {
	const url = URL.createObjectURL(new Blob([text], { type }));
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/**
 * The kebab menu of a stack (list rows, cards and the detail header) with the dialogs it opens. Render `dialogs`
 * once next to the list; call `items(stack)` for each row.
 */
export function useStackMenu(): {
	items: (stack: Stack) => MenuItem[];
	redeploy: (name: string) => void;
	dialogs: ReactNode;
} {
	const act = useStackAction();
	const toast = useToast();
	const go = useGo();
	const boxes = useMachineBoxes();
	// exporting and duplicating read the compose file, which takes full access
	const withheld = useViewLevel("docker");
	const [redeploy, setRedeploy] = useState<string | null>(null);
	const [removing, setRemoving] = useState<Stack | null>(null);
	const [copying, setCopying] = useState<Stack | null>(null);

	const exportCompose = useCallback(
		async (name: string) => {
			try {
				const compose = await trpcClient.stacks.compose.get.query({ name });
				downloadText(`${name}-compose.yaml`, compose.text, "text/yaml");
				toast(`Downloaded ${name}-compose.yaml`, { kind: "success" });
			} catch (error) {
				toast.error(`Could not export ${name}`, error);
			}
		},
		[toast],
	);

	const items = useCallback(
		(stack: Stack): MenuItem[] => {
			// an away stack reads as stopped, which says nothing: Stop is shown (off), not Start
			const up = stack.state !== "stopped" || stack.offlineSince !== undefined;
			const url = openUrlOf(stack);
			const far = stackBox(stack, boxes);
			const away = far?.away !== undefined;
			return [
				...(far?.away ? [{ heading: far.away }] : []),
				{
					label: "Open stack",
					icon: "arrow-up-right",
					href: stackHref(stack.name),
				},
				{
					label: "View logs",
					icon: "file-text",
					href: stackHref(stack.name, "logs"),
				},
				url
					? {
							label: `Open ${url.replace(/^https?:\/\//, "")}`,
							icon: "external-link",
							onSelect: () => window.open(url, "_blank", "noopener"),
						}
					: {
							label: "Not reachable by name",
							icon: "network",
							disabled: true,
						},
				{ divider: true },
				{
					label: stack.busy?.op === "restart" ? "Restarting…" : "Restart",
					icon: "restart",
					disabled: away || !up || stack.busy !== null,
					onSelect: () => void act(stack.name, "restart"),
				},
				{
					label: "Redeploy…",
					icon: "rocket",
					disabled: away || stack.busy !== null,
					onSelect: () => setRedeploy(stack.name),
				},
				up
					? {
							label: "Stop stack",
							icon: "stop",
							disabled: away || stack.busy !== null,
							onSelect: () => void act(stack.name, "down"),
						}
					: {
							label: "Start stack",
							icon: "play",
							disabled: away || stack.busy !== null,
							onSelect: () => void act(stack.name, "up"),
						},
				{ divider: true },
				...(stack.source === "inline"
					? [
							{
								label: "Duplicate…",
								icon: "copy" as const,
								disabled: withheld || away,
								onSelect: () => setCopying(stack),
							},
						]
					: []),
				{
					label: "Export compose file",
					icon: "download",
					disabled: withheld,
					onSelect: () => void exportCompose(stack.name),
				},
				{
					label: "Delete…",
					icon: "trash",
					danger: true,
					// a removed computer can be asked nothing: the delete only forgets what neod keeps
					disabled: away && !far?.removed,
					onSelect: () => setRemoving(stack),
				},
			];
		},
		[act, exportCompose, boxes, withheld],
	);

	const dialogs = (
		<>
			{redeploy ? (
				<DeployDialog
					name={redeploy}
					open
					onOpenChange={(open) => !open && setRedeploy(null)}
				/>
			) : null}
			{removing ? (
				<DeleteStackDialog
					name={removing.name}
					source={removing.source}
					far={stackBox(removing, boxes)}
					ownFolder={removing.ownFolder}
					open
					onOpenChange={(open) => !open && setRemoving(null)}
					onDeleted={() => {
						setRemoving(null);
						if (location.pathname.startsWith(`/docker/${removing.name}`))
							go("/docker", DONE);
					}}
				/>
			) : null}
			{copying ? (
				<DuplicateDialog
					stack={copying}
					onBox={stackBox(copying, boxes)?.name}
					open
					onOpenChange={(open) => !open && setCopying(null)}
				/>
			) : null}
		</>
	);

	return { items, redeploy: setRedeploy, dialogs };
}
