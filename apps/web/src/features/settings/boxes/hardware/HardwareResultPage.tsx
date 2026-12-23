import { useEffect } from "react";
import { NavLink, useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { errorText } from "../../format";
import "../../settings.css";
import "../boxes.css";
import { HwHead } from "./HwHead";
import { checkHref, compareHref } from "./hrefs";
import { compareWith, outcomeOf, PART_ORDER, runMinutes } from "./model";
import { PartVerdict } from "./PartVerdict";
import { useHwHistory, useHwRun, useHwStatus } from "./queries";
import { whenOf } from "./RunRow";
import "./hardware.css";

/**
 * The result of one saved check: how it went, then each part with its verdict, what the box said and the figures. Check again goes
 * back to the choice of parts; Compare puts it next to another result.
 */
export function HardwareResultPage({ id }: { id: string }) {
	const go = useGo();
	const run = useHwRun(id);
	const history = useHwHistory(undefined, 30);
	const data = run.data;
	// a check that has not ended yet has no result: the page of the box shows it while the box says it runs. Just after the end the
	// box says nothing runs while the result is still being saved: the page waits for it (the read repeats), it does not go back.
	const going = data?.state === "running";
	const status = useHwStatus(data?.box ?? "local", going);
	useEffect(() => {
		if (going && data && status.data) go(checkHref(data.box));
	}, [going, data, status.data, go]);
	const back = { label: "Boxes", href: "/settings/boxes" };
	if (run.isPending || going)
		return (
			<div className="set">
				<HwHead title="Result" back={back} />
				<p className="help" role="status">
					{going
						? "Waiting for the result to be saved…"
						: "Loading the result…"}
				</p>
				<Skeleton kind="rows" lines={3} />
			</div>
		);
	if (run.isError || !data)
		return (
			<div className="set">
				<HwHead title="Result" back={back} />
				<Banner kind="error" title="Could not load the result">
					{errorText(run.error, "This result is not saved any more.")}
				</Banner>
			</div>
		);
	const outcome = outcomeOf(data);
	const other = compareWith(data, history.data ?? []);
	const minutes = runMinutes(data);
	const actions = (
		<>
			<Button icon="refresh" asChild>
				<NavLink href={checkHref(data.box)}>Check again</NavLink>
			</Button>
			{other ? (
				<Button icon="layers" asChild>
					<NavLink href={compareHref(data.id, other.id)}>Compare…</NavLink>
				</Button>
			) : (
				<Button
					icon="layers"
					disabledReason={
						history.isPending
							? "Looking for another result…"
							: "There is no other result to compare with yet."
					}
				>
					Compare…
				</Button>
			)}
		</>
	);
	return (
		<div className="set">
			<HwHead
				title={`Result for ${data.boxName}`}
				subtitle={`Checked ${whenOf(data.startedAt)}${minutes > 0 ? ` · ${minutes} ${minutes === 1 ? "minute" : "minutes"}` : ""}. Saved.`}
				back={back}
				actions={actions}
			/>
			<div className="set-sections">
				<section aria-label="Result">
					<Banner kind={outcome.kind} title={outcome.title}>
						{outcome.text}
					</Banner>
					<div className="bx-verdicts mt16">
						{PART_ORDER.map((part) =>
							data.result ? (
								<PartVerdict key={part} part={part} result={data.result} />
							) : null,
						)}
					</div>
				</section>
			</div>
		</div>
	);
}
