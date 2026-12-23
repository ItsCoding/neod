import { type BoxView, HW_COPY, type HwPart } from "@neo/shared";
import { useEffect, useMemo, useState } from "react";
import { colourMark } from "@/components/colour";
import { NavLink, useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { errorText } from "../../format";
import "../../settings.css";
import "../boxes.css";
import { formatBytes } from "@/lib/format";
import { whyNot } from "../labels";
import { addedBoxes, useBoxes } from "../queries";
import { HwConfirm } from "./HwConfirm";
import { HwHead } from "./HwHead";
import { HwRunning } from "./HwRunning";
import { checkHref, resultHref } from "./hrefs";
import {
	availableParts,
	machinesText,
	memoryTestBytes,
	minutesFor,
	minutesText,
	packagesFor,
	partFacts,
	peerOf,
	sortParts,
} from "./model";
import { PartCards } from "./PartCards";
import { useHwHistory, useHwPlan, useHwStatus } from "./queries";
import { RunRow, whenOf } from "./RunRow";
import "./hardware.css";

/**
 * Settings > Boxes > Check hardware: choose the parts, read what the check will do, start it; while it runs the same page shows its
 * progress, and when it ends it moves on to the result. With one box it checks this box; with two, a switch picks the box.
 */
export function HardwareCheckPage({ boxId }: { boxId: string }) {
	const go = useGo();
	const boxes = useBoxes({ watch: true });
	const list = boxes.data;
	const local = list?.find((b) => b.id === "local");
	// only the address "local" means this server: a box that is not in the list (removed, or a link that is out of date) is not it
	const box = list?.find((b) => b.id === boxId);
	const status = useHwStatus(boxId, box !== undefined);

	// a check that was running and is not any more: its result is the next thing to see
	// (kept in the session, not in the page: the page can be built again while the check runs, a change of theme does it on a phone;
	// the mark carries the time, so an old one, from a check that ended while the owner was elsewhere, does not send them back)
	const seenKey = `neo.hwcheck.running.${boxId}`;
	useEffect(() => {
		if (status.data)
			sessionStorage.setItem(seenKey, `${status.data.id}:${Date.now()}`);
		else if (status.isSuccess) {
			const mark = sessionStorage.getItem(seenKey);
			if (!mark) return;
			sessionStorage.removeItem(seenKey);
			const [id, at] = mark.split(":");
			if (id && Date.now() - Number(at) < SEEN_MS) go(resultHref(id));
		}
	}, [status.data, status.isSuccess, go, seenKey]);

	if (boxes.isPending)
		return (
			<div className="set">
				<HwHead
					title="Check hardware"
					back={{ label: "Boxes", href: "/settings/boxes" }}
				/>
				<Skeleton kind="rows" lines={3} />
			</div>
		);
	if (boxes.isError || !list || !local)
		return (
			<div className="set">
				<HwHead
					title="Check hardware"
					back={{ label: "Boxes", href: "/settings/boxes" }}
				/>
				<Banner kind="error" title="Could not load the boxes">
					{errorText(boxes.error, "The list of boxes did not come back.")}
				</Banner>
			</div>
		);
	if (!box)
		return (
			<div className="set">
				<HwHead
					title="Check hardware"
					back={{ label: "Boxes", href: "/settings/boxes" }}
				/>
				<Banner kind="error" title="There is no box with this address any more">
					The box may have been removed. Nothing was started.{" "}
					<NavLink href="/settings/boxes">Go to Boxes</NavLink> to pick a box
					that is there.
				</Banner>
			</div>
		);
	if (status.data)
		return (
			<div className="set">
				<HwRunning box={box} progress={status.data} />
			</div>
		);
	return (
		<div className="set">
			<ChooseParts key={box.id} box={box} local={local} list={list} />
		</div>
	);
}

/** A mark of "it was running" older than this is not a reason to open its result (the check ended while the owner was elsewhere). */
const SEEN_MS = 3_600_000;

function ChooseParts({
	box,
	local,
	list,
}: {
	box: BoxView;
	local: BoxView;
	list: BoxView[];
}) {
	const go = useGo();
	const added = addedBoxes(list);
	const solo = added.length === 0;
	const peer = peerOf(box, list);
	const offered = availableParts(peer !== undefined);
	const unreachable = whyNot(box, local.name);
	const plan = useHwPlan(box.id, offered, unreachable === undefined);
	const history = useHwHistory(box.id, 10);
	const [picked, setPicked] = useState<HwPart[] | null>(null);
	const [asking, setAsking] = useState(false);

	const off = useMemo(
		() =>
			new Set(
				offered.filter(
					(part) =>
						partFacts(part, { plan: plan.data, box, peer }).off !== undefined,
				),
			),
		[offered, plan.data, box, peer],
	);
	const chosen = sortParts(
		(picked ?? offered).filter(
			(part) => offered.includes(part) && !off.has(part),
		),
	);
	const refusal = unreachable ?? plan.data?.refusal ?? null;
	const planError = plan.isError && !unreachable ? errorText(plan.error) : null;
	const minutes = minutesFor(chosen, plan.data, box);
	// what the check writes is known only from a plan: with none (loading, failed, refused, the box away) nothing is said about it
	const planKnown = plan.data !== undefined && !plan.isPlaceholderData;
	const writes = chosen.includes("disk") ? (plan.data?.diskWriteBytes ?? 0) : 0;
	const packages = packagesFor(chosen, plan.data);
	const running = plan.data?.runningMachines ?? 0;
	const memoryFree = box.memoryFreeBytes;
	const startWhy =
		chosen.length === 0
			? "Choose at least one part."
			: (refusal ??
				planError ??
				(plan.data || unreachable ? undefined : "Reading what the box has…"));
	const last = history.data?.[0];

	return (
		<>
			<HwHead
				title="Check hardware"
				subtitle="Test a box before you trust it with machines and apps."
				back={{ label: "Boxes", href: "/settings/boxes" }}
				actions={
					solo ? undefined : (
						<BoxSwitch
							boxes={[local, ...added]}
							current={box.id}
							onPick={(id) => go(checkHref(id))}
						/>
					)
				}
			/>
			<div className="set-sections">
				<section aria-label="What to check">
					<div className="bx-hw-banners">
						{refusal ? (
							<Banner kind="warn" title={`${box.name} cannot be checked now`}>
								{refusal}
							</Banner>
						) : null}
						{planError ? (
							<Banner kind="error" title="Could not read what the check needs">
								{planError}
							</Banner>
						) : null}
						{refusal ? null : (
							<Banner
								kind="warn"
								title={`The check puts ${box.name} under heavy load`}
							>
								Memory, disk and processor are pushed hard.{" "}
								{running > 0
									? `The ${machinesText(running)} running on ${box.name}`
									: `The machines and apps on ${box.name}`}{" "}
								may be slow while it runs. Pick a quiet time. You can cancel at
								any time.
							</Banner>
						)}
						{running > 0 && chosen.includes("memory") ? (
							<Banner
								kind="warn"
								title={`${machinesText(running)} running on ${box.name} hold memory the check cannot test`}
							>
								{memoryFree !== null
									? `Only ${formatBytes(memoryFree)} of ${formatBytes(box.memoryBytes)} is free, so the memory test covers about ${formatBytes(memoryTestBytes(plan.data, box))} of it. `
									: "Only the memory that is free can be tested. "}
								Shut the machines down first to test all of the memory.
							</Banner>
						) : null}
					</div>
					<div className="sh">
						<h2>What to check</h2>
					</div>
					<PartCards
						box={box}
						peer={peer}
						plan={plan.data}
						chosen={chosen}
						onToggle={(part, on) =>
							setPicked((current) => {
								const base = current ?? chosen;
								return on
									? sortParts([...base, part])
									: base.filter((p) => p !== part);
							})
						}
					/>
					<div className="bx-sum">
						<p className="grow" aria-live="polite">
							{chosen.length === 0 ? (
								"Choose at least one part."
							) : refusal ? null : planError ? (
								"What the check needs is not known."
							) : !planKnown ? (
								"Reading what the box has…"
							) : (
								<>
									Takes about <b>{minutesText(minutes)}</b>.{" "}
									{writes > 0 ? (
										<>
											Writes about <b>{formatBytes(writes)}</b> to the disk,
											then removes it.
										</>
									) : (
										"Writes nothing to the disk."
									)}
									{packages.length > 0
										? ` Before it starts it installs ${packages.length} small Debian ${packages.length === 1 ? "package" : "packages"} (${packages.join(", ")}).`
										: ""}
								</>
							)}
						</p>
						<Button
							variant="primary"
							icon="play"
							disabledReason={startWhy}
							onClick={() => setAsking(true)}
						>
							Start check…
						</Button>
					</div>
					<div className="bx-hw-note">
						<Banner kind="info" title="A brand new box?">
							{HW_COPY.memory}
						</Banner>
					</div>
					<p className="help" style={{ marginTop: 12 }}>
						Results are saved, so you can compare a box with itself later
						{solo ? "" : " and with the other box"}.{" "}
						{last
							? `Last saved result for ${box.name}: ${whenOf(last.startedAt)}.`
							: `There is no saved result for ${box.name} yet.`}
					</p>
				</section>
				{history.data && history.data.length > 0 ? (
					<section aria-label="Earlier checks" className="bx-hist">
						<div className="sh">
							<h2>Earlier checks</h2>
						</div>
						<div className="card">
							<div className="list">
								{history.data.map((run) => (
									<RunRow key={run.id} run={run} />
								))}
							</div>
						</div>
					</section>
				) : null}
			</div>
			{asking ? (
				<HwConfirm
					box={box}
					parts={chosen}
					plan={plan.data}
					onClose={() => setAsking(false)}
				/>
			) : null}
		</>
	);
}

/** Which box to check, when there are two: a switch with each box's colour. */
function BoxSwitch({
	boxes,
	current,
	onPick,
}: {
	boxes: BoxView[];
	current: string;
	onPick: (id: string) => void;
}) {
	return (
		// biome-ignore lint/a11y/useSemanticElements: a div group avoids fieldset's default styling
		<div className="seg" role="group" aria-label="Box to check">
			{boxes.map((b) => (
				<button
					key={b.id}
					type="button"
					aria-pressed={b.id === current}
					onClick={() => onPick(b.id)}
				>
					<span className="bx-dot" {...colourMark(b.color)} />
					{b.name}
				</button>
			))}
		</div>
	);
}
