import type { BoxView } from "@neo/shared";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { SettingsHead } from "../SettingsHead";
import "../settings.css";
import { AddBoxDialog } from "./AddBoxDialog";
import { BoxCard } from "./BoxCard";
import { BoxPowerDialog, type PowerAction } from "./BoxPowerDialog";
import { BoxTerminalDialog } from "./BoxTerminalDialog";
import { addedBoxes, useBoxes } from "./queries";
import { RemoveBoxDialog } from "./RemoveBoxDialog";
import "./boxes.css";

/** The card that offers the first added box: what it is for, what the new computer needs, and the button. */
function AddCard({ onAdd }: { onAdd: () => void }) {
	return (
		<div className="card card-b">
			<div className="bx-add">
				<Tile icon="plus" lg />
				<div className="t">
					<h3>Add a second box</h3>
					<p>
						Add another computer and the panel can run machines and apps on it
						too. You choose where each one goes, and both boxes show up in the
						same panel, with a name and a colour you pick.
					</p>
					<ul className="bx-needs">
						<li>
							<Icon name="server" />A computer with Debian 13
						</li>
						<li>
							<Icon name="network" />
							On the same network as this box, with a fixed address
						</li>
						<li>
							<Icon name="clock" />
							About 5 minutes
						</li>
					</ul>
				</div>
				<Button variant="primary" icon="plus" onClick={onAdd}>
					Add a box
				</Button>
			</div>
		</div>
	);
}

/**
 * Settings > Boxes: this box, and the second computer the panel can run things on. Adding one shows a command to run on it;
 * removing, rebooting and switching off take the password. The list follows the server live (`boxes.watch`).
 */
export function BoxesPage() {
	const toast = useToast();
	const boxes = useBoxes({ watch: true });
	const [adding, setAdding] = useState(false);
	const [removing, setRemoving] = useState<BoxView>();
	const [power, setPower] = useState<{ box: BoxView; action: PowerAction }>();
	const [terminal, setTerminal] = useState<{ box: BoxView; enable: boolean }>();
	const wake = useMutation({
		mutationFn: (box: BoxView) => trpcClient.boxes.wake.mutate({ id: box.id }),
		onSuccess: (_data, box) =>
			toast(`Sent a wake signal to ${box.name}. It can take a minute.`, {
				kind: "info",
			}),
		onError: (error, box) =>
			toast(`Could not wake ${box.name}`, {
				kind: "error",
				sub: errorText(error),
			}),
	});

	const retryUpdate = useMutation({
		mutationFn: (box: BoxView) =>
			trpcClient.boxes.updateRetry.mutate({ id: box.id }),
		onError: (error, box) =>
			toast(`Could not start the update of ${box.name}`, {
				kind: "error",
				sub: errorText(error),
			}),
	});

	const list = boxes.data;
	const local = list?.find((b) => b.id === "local");
	const added = addedBoxes(list);

	let body: ReactNode;
	if (boxes.isPending) body = <Skeleton kind="rows" lines={2} />;
	else if (boxes.isError || !list || !local)
		body = (
			<Banner kind="error" title="Could not load the boxes">
				{errorText(boxes.error, "The list of boxes did not come back.")}
			</Banner>
		);
	else if (added.length === 0)
		body = (
			<>
				<section aria-label="This box">
					<SectionHead title="This box" />
					<BoxCard
						box={local}
						local={local}
						boxes={list}
						lastCheck
						onWake={() => {}}
						onReboot={() => {}}
						onShutdown={() => {}}
						onRemove={() => {}}
					/>
				</section>
				<section aria-label="A second box">
					<SectionHead title="A second box" />
					<AddCard onAdd={() => setAdding(true)} />
				</section>
			</>
		);
	else
		body = (
			<section aria-label="Your boxes">
				{[local, ...added].map((box) => (
					<BoxCard
						key={box.id}
						box={box}
						local={local}
						boxes={list}
						waking={wake.isPending && wake.variables?.id === box.id}
						retrying={
							retryUpdate.isPending && retryUpdate.variables?.id === box.id
						}
						onRetryUpdate={(b) => retryUpdate.mutate(b)}
						onTerminal={(b, enable) => setTerminal({ box: b, enable })}
						onWake={(b) => wake.mutate(b)}
						onReboot={(b) => setPower({ box: b, action: "reboot" })}
						onShutdown={(b) => setPower({ box: b, action: "shutdown" })}
						onRemove={setRemoving}
					/>
				))}
			</section>
		);

	return (
		<div className="set">
			<SettingsHead
				current="boxes"
				subtitle={
					added.length > 0 && local
						? `${local.name} runs the panel. ${added.map((b) => b.name).join(", ")} works for it.`
						: "This box, and where your machines and apps can run."
				}
			/>
			<div className="set-sections">{body}</div>
			{adding ? (
				<AddBoxDialog boxes={list ?? []} onClose={() => setAdding(false)} />
			) : null}
			{removing ? (
				<RemoveBoxDialog
					box={removing}
					onClose={() => setRemoving(undefined)}
				/>
			) : null}
			{terminal ? (
				<BoxTerminalDialog
					box={terminal.box}
					enable={terminal.enable}
					onClose={() => setTerminal(undefined)}
				/>
			) : null}
			{power ? (
				<BoxPowerDialog
					box={power.box}
					action={power.action}
					onClose={() => setPower(undefined)}
				/>
			) : null}
		</div>
	);
}
