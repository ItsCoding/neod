import type { MemorySortModel, MemorySortRun } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { formatUsd } from "@/features/assistant/money";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { factCount } from "./facts-model";
import { resetFactsView } from "./facts-store";
import { MemoryFrame } from "./MemoryFrame";
import { useLinkChange, useSort, useSortEstimate } from "./topics-api";
import "./topics.css";

/** "Sort in what is there": what it costs, how far it got, what it made, and taking it back. Nothing starts by itself. */

const MODELS: Record<MemorySortModel, { label: string; desc: string }> = {
	"claude-sonnet-5-6": {
		label: "Sonnet 5.6",
		desc: "Better topic names. Recommended.",
	},
	"claude-haiku-5-5": {
		label: "Haiku 5.5",
		desc: "Much cheaper. Names can be rougher.",
	},
};

const money = (micros: number) => {
	const usd = micros / 1_000_000;
	return usd < 0.01 ? "less than $0.01" : formatUsd(usd);
};
/** A price still to come. Under a cent there is nothing to say "about" to. */
const about = (micros: number) =>
	micros < 10_000 ? money(micros) : `about ${money(micros)}`;
const atMost = (micros: number) => `at most ${money(Math.max(micros, 10_000))}`;
const staying = (count: number) =>
	count === 1
		? " 1 fact stays on this server: its computer says No, or its project is blocked."
		: ` ${factCount(count)} stay on this server: their computer says No, or their project is blocked.`;

const Card = ({
	title,
	children,
}: {
	title: string;
	children: React.ReactNode;
}) => (
	<section className="card mm-gap" aria-label={title}>
		<div className="card-h">
			<h2 className="card-title">{title}</h2>
		</div>
		<div className="card-b">{children}</div>
	</section>
);

/** The price for each model, and the button that starts. */
function Offer({ ready }: { ready: boolean }) {
	const query = useSortEstimate(true);
	const { busy, run } = useLinkChange();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [model, setModel] = useState<MemorySortModel>("claude-sonnet-5-6");
	const estimate = query.data;
	const price = estimate?.prices.find((p) => p.model === model);
	return (
		<>
			<Card title="What happens">
				<ol className="mt-steps">
					<li>Find facts that look alike, on this server. Free.</li>
					<li>
						Claude gives each fact its topics and marks what was only true for a
						while.
					</li>
					<li>
						Claude decides which alike facts say the same. Alike is not the
						same: “run at 02:00” and “run at 04:00” look alike too.
					</li>
				</ol>
			</Card>
			<Card title="Price">
				{!estimate || !price ? (
					query.error ? (
						<Banner kind="error" title="The price cannot be worked out">
							{errorText(query.error)}
						</Banner>
					) : (
						<Skeleton kind="rows" />
					)
				) : estimate.facts === 0 ? (
					<p className="mm-p">
						There is nothing to send.
						{estimate.stays > 0 ? staying(estimate.stays) : ""}
					</p>
				) : (
					<>
						<fieldset>
							<legend className="sr-only">Model</legend>
							{estimate.prices.map((p) => (
								<label className="mt-price" key={p.model}>
									<input
										type="radio"
										name="model"
										checked={model === p.model}
										onChange={() => setModel(p.model)}
									/>
									<span>
										<b>{MODELS[p.model].label}</b>
										<small className="dim">{MODELS[p.model].desc}</small>
									</span>
									<span>
										<b>{about(p.estimateMicros)}</b>
										<small className="dim">{atMost(p.capMicros)}</small>
									</span>
								</label>
							))}
						</fieldset>
						<p className="mm-p">
							{factCount(estimate.facts)} will be sorted.
							{estimate.stays > 0 ? staying(estimate.stays) : ""}
						</p>
						<p className="mm-p">
							Sent to Anthropic: the text of each fact, its kind and month, the
							topic names in use, and sorted facts that look alike, to compare
							with. No conversations and no quotes.
						</p>
						<p className="mm-p">
							It stops before the “at most” price. Usually done within an hour;
							you can close this window.
						</p>
						<div className="row g8 wrap-f mt16">
							<Button
								variant="primary"
								disabled={!ready || busy}
								onClick={() =>
									void run(() =>
										retryAfterConfirm(() =>
											trpcClient.memory.sort.start.mutate({
												model,
												capMicros: price.capMicros,
											}),
										),
									)
								}
							>
								Sort in for {about(price.estimateMicros)}
							</Button>
							<a className="btn" href="/memory/facts">
								Not now
							</a>
						</div>
					</>
				)}
			</Card>
		</>
	);
}

const STOPPED: Record<string, string> = {
	cap: "It stopped before the most it may cost.",
	"no-key": "The API key was refused.",
	refused: "Anthropic refused the requests.",
	restored: "A backup was restored. Nothing goes on by itself.",
};

/** Of what a run is through: what it did not judge, so that "sorted" means sorted. */
function leftOut(run: MemorySortRun): string {
	const stayed =
		run.stayed > 0
			? ` ${factCount(run.stayed)} stayed on this server: ${run.stayed === 1 ? "its" : "their"} computer says No, or ${run.stayed === 1 ? "its" : "their"} project is blocked.`
			: "";
	const unanswered =
		run.unanswered > 0
			? ` ${factCount(run.unanswered)} got no answer that could be used.`
			: "";
	return stayed + unanswered;
}

function Progress({ run }: { run: MemorySortRun }) {
	const stopped = run.state === "stopped" || run.state === "failed";
	const estimate = useSortEstimate(stopped).data;
	const price = estimate?.prices.find((p) => p.model === run.model);
	const change = useLinkChange();
	const retryAfterConfirm = useRetryAfterConfirm();
	return (
		<>
			{stopped ? (
				<div className="mm-gap">
					<Banner
						title={`Stopped at ${run.through} of ${factCount(run.total)}`}
						kind={run.state === "failed" ? "warn" : undefined}
					>
						{run.reason ? `${STOPPED[run.reason] ?? ""} ` : ""}What was sorted
						stays. Spent {money(run.costMicros)}.{leftOut(run)}
					</Banner>
				</div>
			) : null}
			<Card title={stopped ? "How far it got" : "Sorting in"}>
				<div aria-live="polite">
					<p className="mm-p">
						{run.through} of {factCount(run.total)} are through.
					</p>
					<progress
						value={run.through}
						max={Math.max(1, run.total)}
						aria-label="Facts sorted in"
					/>
					<p className="t12 dim">
						{money(run.costMicros)} spent, at most {money(run.capMicros)}
					</p>
				</div>
				{stopped && price && (estimate?.facts ?? 0) > 0 ? (
					<p className="mm-p">
						at most {money(price.capMicros)} more,{" "}
						{money(run.costMicros + price.capMicros)} in all
					</p>
				) : null}
				<div className="row g8 wrap-f mt16">
					{stopped ? (
						price && (estimate?.facts ?? 0) > 0 ? (
							<Button
								variant="primary"
								disabled={change.busy}
								onClick={() =>
									void change.run(() =>
										retryAfterConfirm(() =>
											trpcClient.memory.sort.goOn.mutate({
												capMicros: price.capMicros,
											}),
										),
									)
								}
							>
								Go on for about {money(price.estimateMicros)}
							</Button>
						) : null
					) : (
						<Button
							disabled={change.busy || run.state === "stopping"}
							onClick={() =>
								void change.run(() => trpcClient.memory.sort.stop.mutate())
							}
						>
							{run.state === "stopping" ? "Stopping…" : "Stop"}
						</Button>
					)}
				</div>
				{stopped ? null : <p className="mm-p">You can close this window.</p>}
			</Card>
		</>
	);
}

/** What the run made, and the way to take it back. */
function Made({ run }: { run: MemorySortRun }) {
	const change = useLinkChange();
	const [asking, setAsking] = useState(false);
	const stats: [number, string, string][] = [
		[run.made.topics, "topics", "on the map now"],
		[run.made.joined, "facts joined", "shown as one with another"],
		[run.made.replaced, "replaced", "by a newer one"],
		[run.made.faded, "only true for a while", "they fade after 14 days"],
		[run.made.asked, "ask you", "they say the opposite"],
	];
	return (
		<>
			{run.state === "done" ? (
				<div className="mm-gap">
					<Banner kind="success" title={`Sorted in ${factCount(run.sorted)}`}>
						Cost {money(run.costMicros)}.{leftOut(run)}
					</Banner>
				</div>
			) : null}
			<div className="mt-stats">
				{stats.map(([n, what, how]) => (
					<div className="card card-b" key={what}>
						<b className="num">{n}</b>
						<span>{what}</span>
						<p className="t12 dim">{how}</p>
					</div>
				))}
			</div>
			<div className="row g8 wrap-f mt16">
				<a className="btn btn-primary" href="/memory/map">
					See the map
				</a>
				{/* the questions stand on top of the list only while nothing filters it */}
				{run.made.asked > 0 ? (
					<a className="btn" href="/memory/facts" onClick={resetFactsView}>
						Look at the {run.made.asked}
					</a>
				) : null}
				<Button variant="ghost" onClick={() => setAsking(true)}>
					Undo sorting…
				</Button>
			</div>
			{asking ? (
				<Dialog
					open
					onOpenChange={(open) => !open && !change.busy && setAsking(false)}
					title="Undo sorting?"
					size="sm"
					footer={
						<>
							<Button onClick={() => setAsking(false)} disabled={change.busy}>
								Cancel
							</Button>
							<Button
								variant="danger"
								loading={change.busy}
								onClick={() =>
									void change
										.run(
											() => trpcClient.memory.sort.undo.mutate(),
											"Sorting taken back",
										)
										.then((ok) => ok && setAsking(false))
								}
							>
								Undo sorting
							</Button>
						</>
					}
				>
					<p className="mm-p">
						The topics, joins, replacements and faded marks that sorting made
						are removed. What you changed yourself since then stays.
					</p>
					<p className="mm-p">
						The money spent is not returned, and sorting again costs again.
					</p>
				</Dialog>
			) : null}
		</>
	);
}

export function SortPage() {
	const query = useSort();
	const view = query.data;
	const run = view?.run;
	const running = run?.state === "running" || run?.state === "stopping";
	const undoing = run?.state === "undoing";
	return (
		<MemoryFrame
			section="facts"
			title="Sort in what is there"
			subtitle="Give old facts their topics, join doubles and fade what was only true for a day."
			back={{ label: "Facts", href: "/memory/facts" }}
			narrow
		>
			{view === undefined ? (
				query.error ? (
					<Banner kind="error" title="It cannot be read">
						{errorText(query.error)}
					</Banner>
				) : (
					<Skeleton kind="rows" />
				)
			) : view === null ? (
				<Banner title="Sorting in cannot be done here">
					This server cannot send to Claude.
				</Banner>
			) : (
				<>
					{view.key ? null : (
						<div className="mm-gap">
							<Banner kind="warn" title="Claude is not set up">
								Sorting needs an Anthropic API key, the same one Draw facts
								uses.
								<span className="row g8 wrap-f mt8">
									<a className="btn btn-sm" href="/assistant/settings">
										Open Assistant settings
									</a>
								</span>
							</Banner>
						</div>
					)}
					{undoing ? (
						<Banner title="Taking back what sorting made">
							You can close this window.
						</Banner>
					) : null}
					{run && !undoing && (running || run.state !== "done") ? (
						<Progress run={run} />
					) : null}
					{run && !running && !undoing ? <Made run={run} /> : null}
					{!run || (run.state === "done" && view.unsorted > 0) ? (
						<Offer ready={view.key} />
					) : null}
				</>
			)}
		</MemoryFrame>
	);
}
