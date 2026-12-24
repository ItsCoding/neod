import { BOX_TEXT, type ComposeCheck } from "@neo/shared";
import { useQueries } from "@tanstack/react-query";
import { useEffect } from "react";
import { BoxNote } from "@/components/BoxNote";
import { Icon, type IconName } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { useImages } from "@/features/docker/queries";
import { errorsOf } from "@/features/docker/risk";
import { sourceOf, type WizardState } from "@/features/docker/wizard/state";
import {
	type StackVerdict,
	stackNeed,
	stackVerdict,
	suggested,
} from "@/features/docker/wizard/where";
import { useBoxCapacities } from "@/features/machines/BoxesFree";
import { formatBytes, formatMemoryMiB } from "@/features/machines/format";
import type { MachineBoxes } from "@/features/machines/useMachineBoxes";
import { WhereCard } from "@/features/machines/wizard/WhereCard";
import { figuresOf } from "@/features/machines/wizard/where";
import { trpcClient } from "@/lib/trpc";

const MIB = 1024 ** 2;

const ICON: Record<StackVerdict["state"], IconName> = {
	fits: "check-circle",
	tight: "alert-triangle",
	unknown: "info",
	refused: "x-circle",
	away: "power",
};

const SOURCE_WORDS = {
	inline: "compose file written here",
	dir: "compose file from a folder",
	git: "compose file from git",
} as const;

/**
 * Step "Where" (only with a second box): each box with what it has free and whether this stack can run there. `onBlock` is told
 * why the picked box cannot take it, or null.
 */
export function StepWhere({
	s,
	check,
	boxes,
	picked,
	onPick,
	onBlock,
}: {
	s: WizardState;
	check: ComposeCheck | null;
	boxes: MachineBoxes;
	picked: string;
	onPick: (id: string) => void;
	onBlock: (why: string | null) => void;
}) {
	const capacities = useBoxCapacities(boxes);
	const images = useImages({ everywhere: true }).data ?? [];
	const source = sourceOf(s);
	const text = s.src === "inline" ? s.text : "";
	const localName = boxes.byId.get("local")?.name ?? "this server";
	// the file checked as each box would take it; this server's answer is what the others are compared with
	const ids = boxes.boxes
		.filter((b) => b.link === "online")
		.map((b) => b.id as string);
	const checks = useQueries({
		queries: ids.map((id) => ({
			queryKey: ["docker", "where-check", id, JSON.stringify(source), text],
			queryFn: (): Promise<ComposeCheck> =>
				trpcClient.stacks.compose.validate.mutate({
					text,
					source: source ?? { kind: "inline" },
					...(id === "local" ? {} : { box: id }),
				}),
			enabled: s.src === "inline" && source !== null,
		})),
	});
	const errorsAt = (id: string) =>
		errorsOf(checks[ids.indexOf(id)]?.data?.issues ?? []).map((i) => i.message);
	const refusalOf = (id: string, name: string): string | undefined => {
		if (id === "local") return undefined;
		if (s.src !== "inline") return BOX_TEXT.source(localName, name);
		const here = errorsAt("local");
		return errorsAt(id).find((message) => !here.includes(message));
	};
	/** Whether a box has answered; its answer is read against this server's, so both are needed. */
	const answerOf = (id: string): "checking" | "failed" | undefined => {
		// a file of a folder or a repository is refused without asking
		if (id === "local" || s.src !== "inline") return undefined;
		const asked = [checks[ids.indexOf(id)], checks[ids.indexOf("local")]];
		if (asked.some((q) => q?.isError)) return "failed";
		return asked.some((q) => q?.isPending) ? "checking" : undefined;
	};

	// this server's answer, not `check`: that one is of the picked box and is asked again with every pick
	const services =
		checks[ids.indexOf("local")]?.data?.services ?? check?.services ?? [];
	const need = stackNeed(
		text,
		services.flatMap((svc) => (svc.image ? [svc.image] : [])),
		images,
	);
	const cards = boxes.boxes.map((box) => {
		const capacity = capacities.get(box.id)?.capacity;
		const figures = capacity ? figuresOf(capacity) : undefined;
		return {
			id: box.id as string,
			box,
			figures,
			verdict: stackVerdict({
				box,
				localName,
				refusal: refusalOf(box.id, box.name),
				checking: answerOf(box.id),
				figures,
				need,
			}),
		};
	});
	const best = suggested(cards);
	const chosen = cards.find((c) => c.id === picked);
	const blocked =
		chosen &&
		(chosen.verdict.state === "refused" || chosen.verdict.state === "away");
	const why = blocked
		? `${chosen.verdict.title} ${chosen.verdict.text} Pick another box first.`
		: null;
	useEffect(() => onBlock(why), [why, onBlock]);
	const memory = (bytes: number) => formatMemoryMiB(Math.round(bytes / MIB));

	return (
		<div className="stack-16">
			<div className="dkr-sec">
				<h2>Where should it run?</h2>
				<p className="dkr-sec-d">
					Each box shows what it has free. Pick the box this stack will run on.
				</p>
			</div>
			<div className="bx-plan">
				<span>This stack needs about</span>
				<span>
					<b>{memory(need.memoryBytes)}</b> memory
				</span>
				{need.diskBytes === null ? null : (
					<span>
						<b>{formatBytes(need.diskBytes)}</b> disk
					</span>
				)}
				<span className="dim">
					From the file: memory limits (512 MB for a service without one) and
					the images already here · {SOURCE_WORDS[s.src]}
				</span>
			</div>
			<div className="bx-where" role="radiogroup" aria-label="Box">
				{cards.map(({ id, box, figures, verdict }) => {
					const small = verdict.title === "Too small.";
					// a box that is away, or does not take the file, cannot be picked; a too small one can, and says why
					const takes =
						verdict.state !== "away" && (verdict.state !== "refused" || small);
					const free = figures ? figures.memoryFreeMiB * MIB : 0;
					const total = figures ? figures.memoryTotalMiB * MIB : 0;
					return (
						<WhereCard
							key={id}
							box={box}
							checked={picked === id && takes}
							disabled={!takes}
							onPick={() => onPick(id)}
							badge={
								best === id ? (
									<span title="The box with the most free room">
										<Badge kind="info">Suggested</Badge>
									</span>
								) : null
							}
							bars={[
								{
									label: "Free memory",
									right: figures ? `${memory(free)} of ${memory(total)}` : "—",
									value: total
										? ((total - free + (takes ? need.memoryBytes : 0)) /
												total) *
											100
										: 0,
									kind: small && need.limits > free ? "bad" : undefined,
									ariaLabel: `Memory of ${box.name} after this stack`,
								},
								{
									label: "Free disk",
									right: figures
										? `${formatBytes(figures.diskFreeBytes)} of ${formatBytes(figures.diskTotalBytes)}`
										: "—",
									value: figures?.diskTotalBytes
										? ((figures.diskTotalBytes -
												figures.diskFreeBytes +
												(takes ? (need.diskBytes ?? 0) : 0)) /
												figures.diskTotalBytes) *
											100
										: 0,
									kind:
										small &&
										(need.diskBytes ?? 0) > (figures?.diskFreeBytes ?? 0)
											? "bad"
											: undefined,
									ariaLabel: `Disk of ${box.name} after this stack`,
								},
							]}
							verdict={{
								ok: verdict.state === "fits",
								icon: ICON[verdict.state],
								title: verdict.title,
								text: verdict.text,
							}}
						>
							{id === "local" ? null : (
								<div className="bx-nbline">
									<Icon name="archive" />
									{BOX_TEXT.backups(box.name)}
								</div>
							)}
						</WhereCard>
					);
				})}
			</div>
			{chosen && chosen.id !== "local" && !blocked ? (
				<BoxNote>
					<b>Not backed up.</b>{" "}
					{BOX_TEXT.notBackedUp(chosen.box.name, localName)}
				</BoxNote>
			) : null}
		</div>
	);
}
