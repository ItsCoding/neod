import type { BoxView } from "@neo/shared";
import type { ReactNode } from "react";
import { BoxTile } from "@/components/BoxChip";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { formatBytes } from "@/lib/format";
import { EditBoxDialog } from "./EditBoxDialog";
import { HwLastLine } from "./hardware/HwLastLine";
import { checkHref } from "./hardware/hrefs";
import { awayText, boxSub, sinceClock, whyNot } from "./labels";

/** The state of a box in a word: online, connecting, offline since a time, a version that does not match, or refused. */
function StatusBadge({ box }: { box: BoxView }) {
	switch (box.link) {
		case "online":
			return (
				<Badge kind="success" dot>
					Online
				</Badge>
			);
		case "connecting":
			return <Badge icon="loader">Connecting</Badge>;
		case "offline":
			return <Badge icon="power">Offline since {sinceClock(box)}</Badge>;
		case "mismatch":
			return box.update && box.update.step !== "failed" ? (
				<Badge icon="loader">Updating</Badge>
			) : (
				<Badge kind="warn" icon="alert-triangle">
					Version mismatch
				</Badge>
			);
		case "refused":
			return (
				<Badge kind="error" icon="x-circle">
					Refused
				</Badge>
			);
	}
}

function Fact({
	label,
	children,
	small,
	bar,
}: {
	label: string;
	children: ReactNode;
	small?: string;
	bar?: ReactNode;
}) {
	return (
		<div className="bx-fact">
			<dt>{label}</dt>
			<dd>
				{children}
				{small ? <small>{small}</small> : null}
			</dd>
			{bar}
		</div>
	);
}

const usedPercent = (total: number | null, free: number | null) =>
	total && free !== null ? Math.max(0, (1 - free / total) * 100) : null;

function Banners({
	box,
	local,
	onRetryUpdate,
	retrying,
}: {
	box: BoxView;
	local: BoxView;
	onRetryUpdate?: (box: BoxView) => void;
	retrying?: boolean;
}) {
	if (box.link === "offline")
		return (
			<Banner
				kind="warn"
				title={`${box.name} has been offline since ${sinceClock(box)}`}
			>
				That is {awayText(box)}. Its machines and apps stay in the lists, greyed
				out, until it is back.
				{box.reason ? ` ${box.reason}.` : ""}{" "}
				{box.canWake
					? "If it is switched off, wake it from here."
					: "If it is switched off, press its power button."}
			</Banner>
		);
	if (box.link === "mismatch" && box.update?.step === "failed")
		return (
			<Banner
				kind="error"
				title={`${box.name} could not be updated`}
				action={
					<Button loading={retrying} onClick={() => onRetryUpdate?.(box)}>
						Try again
					</Button>
				}
			>
				{box.update.message ?? "The update did not finish."} {box.name} runs{" "}
				{box.release ?? "another version"}, {local.name} runs{" "}
				{local.release ?? "another one"}. Machines and apps on {box.name} keep
				running.
			</Banner>
		);
	if (box.link === "mismatch" && box.update)
		return (
			<Banner kind="info" title={`${box.name} is being updated`}>
				{box.update.message ??
					`${box.name} is getting the version of ${local.name}.`}{" "}
				Machines and apps on it keep running; you can only look at {box.name}{" "}
				until it is done.
			</Banner>
		);
	if (box.link === "mismatch")
		return (
			<Banner
				kind="warn"
				title={`${box.name} runs ${box.release ?? "another version"}, but ${local.name} runs ${local.release ?? "another one"}`}
			>
				Until they match, you can only look at {box.name}. Machines and apps on
				it keep running.
			</Banner>
		);
	if (box.link === "refused")
		return (
			<Banner kind="error" title={`${box.name} was refused`}>
				{box.reason ??
					`${local.name} does not trust the answer of ${box.name}.`}{" "}
				Remove {box.name} and add it again.
			</Banner>
		);
	return null;
}

/** "Check hardware": opens the page of the check for this box; off, with the reason, while the box cannot be checked. */
function CheckButton({ box, why }: { box: BoxView; why?: string }) {
	if (why)
		return (
			<Button icon="cpu" disabledReason={why}>
				Check hardware
			</Button>
		);
	return (
		<Button icon="cpu" asChild>
			<NavLink
				href={checkHref(box.id)}
				aria-label={`Check hardware of ${box.name}`}
			>
				Check hardware
			</NavLink>
		</Button>
	);
}

/**
 * One box on Settings > Boxes: its name, colour and state, what it has, and what the owner can do to it. This box (`local`) has no
 * such actions: a link leads to Power & services. A button that cannot be used says why.
 */
export function BoxCard({
	box,
	local,
	onWake,
	onReboot,
	onShutdown,
	onRemove,
	onRetryUpdate,
	onTerminal,
	waking,
	retrying,
	lastCheck,
	boxes,
}: {
	box: BoxView;
	/** This server and every box: the names "Edit…" may not take. */
	boxes: readonly BoxView[];
	/** The line with the last hardware check (shown while this is the only box, as in the approved mock). */
	lastCheck?: boolean;
	local: BoxView;
	onWake: (box: BoxView) => void;
	onReboot: (box: BoxView) => void;
	onShutdown: (box: BoxView) => void;
	onRemove: (box: BoxView) => void;
	onRetryUpdate?: (box: BoxView) => void;
	/** The terminal switch was used: ask whether to switch it on (`enable`) or off. */
	onTerminal?: (box: BoxView, enable: boolean) => void;
	waking?: boolean;
	retrying?: boolean;
}) {
	const self = box.id === "local";
	const off = box.link === "offline";
	const why = whyNot(box, local.name);
	const memUsed = usedPercent(box.memoryBytes, box.memoryFreeBytes);
	const diskUsed = usedPercent(box.diskBytes, box.diskFreeBytes);
	const versionNote = self
		? undefined
		: box.release && local.release && box.release === local.release
			? `Same as ${local.name}`
			: box.release && local.release
				? `${local.name} has ${local.release}`
				: undefined;
	return (
		<article
			className={`card bx-box${off ? " is-off" : ""}`}
			aria-label={box.name}
		>
			<div className="bx-box-h">
				<BoxTile color={box.color} local={self} dashed={off} />
				<div className="name-2">
					<b>{box.name}</b>
					<span>{boxSub(box)}</span>
				</div>
				<div className="bx-box-t">
					{self ? <Badge kind="outline">This box</Badge> : null}
					<StatusBadge box={box} />
				</div>
				<EditBoxDialog box={box} boxes={boxes} />
			</div>
			<Banners
				box={box}
				local={local}
				onRetryUpdate={onRetryUpdate}
				retrying={retrying}
			/>
			{box.link === "online" && box.docker === null ? (
				<Banner
					kind="info"
					title={`Docker on ${box.name} is not answering yet.`}
				/>
			) : null}
			<dl className="bx-facts">
				<Fact
					label="Address"
					small={off ? `Last seen ${sinceClock(box)}` : undefined}
				>
					<span className="mono">{box.address || "—"}</span>
				</Fact>
				<Fact label="Version" small={versionNote}>
					<span className="mono">
						{box.release ? `neod ${box.release}` : "—"}
					</span>
				</Fact>
				<Fact
					label="Memory"
					small={
						box.memoryFreeBytes === null
							? undefined
							: `${formatBytes(box.memoryFreeBytes)} free`
					}
					bar={
						memUsed === null ? undefined : (
							<Progress
								value={memUsed}
								kind={memUsed > 90 ? "warn" : undefined}
								ariaLabel={`Memory of ${box.name} in use`}
							/>
						)
					}
				>
					{formatBytes(box.memoryBytes)}
				</Fact>
				<Fact
					label="Disk"
					small={
						box.diskFreeBytes === null
							? undefined
							: `${formatBytes(box.diskFreeBytes)} free`
					}
					bar={
						diskUsed === null ? undefined : (
							<Progress
								value={diskUsed}
								ariaLabel={`Disk of ${box.name} in use`}
							/>
						)
					}
				>
					{box.diskBytes === null ? "—" : formatBytes(box.diskBytes)}
				</Fact>
			</dl>
			{self || !onTerminal ? null : (
				<div className="bx-term">
					<Switch
						label="Terminal"
						desc={
							box.terminalEnabled
								? `The Terminal app can open a shell on ${box.name}, as the account that was set up there.`
								: `Off: nothing can open a shell on ${box.name} from here. Everything else keeps working.`
						}
						checked={box.terminalEnabled}
						// off can always be asked for; on puts a key back on the box, so the box has to answer
						disabled={!box.terminalEnabled && box.link !== "online"}
						onChange={() => onTerminal(box, !box.terminalEnabled)}
					/>
					{!box.terminalEnabled && box.link !== "online" ? (
						<span className="bx-acts-why">
							{box.name} has to answer to switch the terminal on.
						</span>
					) : null}
				</div>
			)}
			{lastCheck ? <HwLastLine box={box} /> : null}
			{self ? (
				<div className="bx-acts">
					<CheckButton box={box} />
					<span className="sp" />
					<Button icon="power" asChild>
						<NavLink href="/settings/power">Restart or shut down</NavLink>
					</Button>
				</div>
			) : (
				<div className="bx-acts">
					{off && box.canWake ? (
						<Button
							variant="primary"
							icon="zap"
							loading={waking}
							onClick={() => onWake(box)}
						>
							Wake {box.name}
						</Button>
					) : null}
					<CheckButton box={box} why={why} />
					<Button
						icon="restart"
						disabledReason={why}
						onClick={() => onReboot(box)}
					>
						Restart…
					</Button>
					<Button
						icon="power"
						disabledReason={why}
						onClick={() => onShutdown(box)}
					>
						Shut down…
					</Button>
					<span className="sp" />
					<Button variant="danger" icon="trash" onClick={() => onRemove(box)}>
						Remove
					</Button>
					{why ? (
						<span className="bx-acts-why">
							{why} Those buttons are off until then.
						</span>
					) : null}
				</div>
			)}
		</article>
	);
}
