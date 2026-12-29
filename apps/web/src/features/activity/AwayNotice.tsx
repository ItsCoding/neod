import type { BoxView } from "@neo/shared";
import { useMutation } from "@tanstack/react-query";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { mayOpen } from "@/features/access/model";
import { useAccess } from "@/features/access/useAccess";
import { momentText } from "@/features/diskuse/format";
import { useBoxes } from "@/features/settings/boxes/queries";
import { errorText } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { isUpdating } from "./BoxSwitch";
import type { ShownBox } from "./box-context";
import "./boxes.css";

/** A text from elsewhere (the server, a box's installer), ended as a sentence, so that the next can follow it. */
const ended = (text: string): string =>
	/[.!?]$/.test(text) ? text : `${text}.`;

/** What the page cannot do while the box is not there, in its own words. */
const WORDS = {
	activity: {
		not: "its live numbers cannot be read",
		updating: "Live numbers start again by themselves in a few minutes.",
		away: "There are no live numbers until it answers again. What was saved before stays below.",
	},
	disk: {
		not: "its disks cannot be scanned",
		updating: "Its disks can be scanned again in a few minutes.",
		away: "Its disks can be scanned again once it is on. What is below is what was known before.",
	},
} as const;

/**
 * Why a box has no live numbers, and what can be done about it: it is away (since when, and a way to wake it), neod is
 * updating it, its neod is older (where to see to it), or it is this server that is behind.
 */
export function AwayNotice({
	box,
	about = "activity",
}: {
	box: ShownBox;
	about?: keyof typeof WORDS;
}) {
	const words = WORDS[about];
	const toast = useToast();
	const timeZone = useHostInfo().data?.timeZone;
	const feature = useFeatures()?.includes("settings") === true;
	const levels = useAccess()?.levels;
	const settings = feature && mayOpen(levels, "settings");
	// whether it can be woken is in the list of Settings > Boxes
	const known = useBoxes({ enabled: settings && box.state === "away" }).data;
	const wake = useMutation({
		mutationFn: (to: BoxView) => trpcClient.boxes.wake.mutate({ id: to.id }),
		onSuccess: (_data, to) =>
			toast(`Sent a wake signal to ${to.name}. It can take a minute.`, {
				kind: "info",
			}),
		onError: (error, to) =>
			toast(`Could not wake ${to.name}`, {
				kind: "error",
				sub: errorText(error),
			}),
	});
	const { name } = box;
	const open = (href: string, text: string) =>
		settings ? (
			<NavLink className="btn btn-secondary btn-sm" href={href}>
				{text}
			</NavLink>
		) : undefined;

	let notice: React.ReactNode;
	if (box.state === "old" && box.newer)
		notice = (
			<Banner
				kind="warn"
				title="Update this server first"
				action={open("/settings/updates", "Open Settings › Updates")}
			>
				{`${name} runs a newer neod, so ${words.not}.`}
			</Banner>
		);
	else if (isUpdating(box))
		notice = (
			<Banner kind="info" title={`${name} is being updated`}>
				neod is installing its own release there. {words.updating}
			</Banner>
		);
	else if (box.state === "old") {
		// why it failed is the box's own words, which only who may see Settings is told
		const failed = box.update?.step === "failed";
		const why = failed ? box.update?.message : null;
		notice = (
			<Banner
				kind="warn"
				title={`Update ${name} first`}
				action={open("/settings/boxes", "Open Settings › Boxes")}
			>
				{`It runs an older neod, so ${words.not}.${why ? ` The update did not work: ${ended(why)}` : failed ? " The update did not work." : ""}`}
			</Banner>
		);
	} else {
		const view = known?.find((b) => b.id === box.box);
		notice = (
			<Banner
				kind="warn"
				title={
					box.since === null
						? `${name} is offline`
						: `${name} has been offline since ${momentText(box.since, timeZone)}`
				}
				action={
					view?.link === "offline" && view.canWake ? (
						<Button
							variant="primary"
							size="sm"
							icon="zap"
							loading={wake.isPending}
							onClick={() => wake.mutate(view)}
						>
							Wake {name}
						</Button>
					) : undefined
				}
			>
				{words.away}
			</Banner>
		);
	}
	return <div className="act-away">{notice}</div>;
}
