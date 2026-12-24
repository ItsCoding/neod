import type { RoomMember } from "@neo/shared";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { formatBytes } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { useKeepMounted } from "@/lib/window";
import { DirectEngine, type DirectEntry, FALLBACK_TEXT } from "./direct";

/**
 * The owner's end of direct mode for one room: an engine that lives as long as the room view, fed the room's signalling.
 * `labelOf` names a member; `upload` is "send through the host".
 */
export function useDirectEngine(
	roomId: string,
	enabled: boolean,
	labelOf: (id: string) => string,
	upload: (file: File) => void,
): DirectEngine | null {
	const [engine, setEngine] = useState<DirectEngine | null>(null);
	const label = useRef(labelOf);
	label.current = labelOf;
	const up = useRef(upload);
	up.current = upload;
	useEffect(() => {
		if (!enabled) return;
		const made = new DirectEngine({
			signal: (to, data) => {
				void trpcClient.drop.rooms.signal
					.mutate({ roomId, to, data })
					.catch(() => {});
			},
			announce: (to, name, size) => {
				void trpcClient.drop.rooms.direct
					.mutate({ roomId, to, name, size })
					.catch(() => {});
			},
			labelOf: (id) => label.current(id),
			upload: (file) => up.current(file),
		});
		setEngine(made);
		return () => {
			made.dispose();
			setEngine(null);
		};
	}, [roomId, enabled]);
	return engine;
}

function Entry({
	entry,
	engine,
}: {
	entry: DirectEntry;
	engine: DirectEngine;
}) {
	const sending = entry.role === "send";
	const who = `${sending ? "to" : "from"} ${entry.peerLabel}`;
	return (
		<li className="drp-direct" data-state={entry.state}>
			<div className="drp-transfer-head">
				<b>{entry.name}</b>
				<span className="muted">
					{formatBytes(entry.size)} · {who}
				</span>
				<Badge kind="neutral" sq>
					{
						{
							offered: "Waiting for you",
							waiting: "Waiting for an answer",
							connecting: "Connecting",
							transferring: "Sending",
							done: "Sent directly",
							failed: "Failed",
							declined: "Declined",
							fallback: "No direct connection",
						}[entry.state]
					}
				</Badge>
			</div>
			{entry.state === "transferring" ? (
				<Progress
					thin
					value={entry.bytes}
					max={Math.max(1, entry.size)}
					ariaLabel={`Direct transfer of ${entry.name}`}
				/>
			) : null}
			{entry.state === "failed" && entry.error ? (
				<p className="muted">{entry.error}</p>
			) : null}
			{entry.state === "fallback" ? (
				<Banner kind="warn" title={FALLBACK_TEXT}>
					<Button
						size="sm"
						variant="primary"
						onClick={() => engine.fallback(entry.id)}
					>
						Send through the host
					</Button>{" "}
					<Button
						size="sm"
						variant="ghost"
						onClick={() => engine.dismiss(entry.id)}
					>
						Cancel
					</Button>
				</Banner>
			) : null}
			<div className="drp-item-acts">
				{entry.state === "offered" ? (
					<>
						<Button
							size="sm"
							variant="primary"
							onClick={() => engine.accept(entry.id)}
						>
							Accept
						</Button>
						<Button
							size="sm"
							variant="ghost"
							onClick={() => engine.decline(entry.id)}
						>
							Decline
						</Button>
					</>
				) : null}
				{entry.state === "done" && entry.url ? (
					<Button size="sm" icon="download" asChild>
						<a
							href={entry.url}
							download={entry.name}
							onClick={() => engine.saved(entry.id)}
						>
							Save {entry.name}
						</a>
					</Button>
				) : null}
				{entry.state === "waiting" ||
				entry.state === "connecting" ||
				entry.state === "transferring" ? (
					<Button
						size="sm"
						variant="ghost"
						onClick={() => engine.decline(entry.id)}
					>
						Cancel
					</Button>
				) : null}
				{entry.state === "done" ||
				entry.state === "failed" ||
				entry.state === "declined" ? (
					<Button
						size="sm"
						variant="ghost"
						onClick={() => engine.dismiss(entry.id)}
					>
						Dismiss
					</Button>
				) : null}
			</div>
		</li>
	);
}

/** "Send directly": pick a guest and a file; and what comes in from guests (accept first), with progress. */
export function DirectPanel({
	engine,
	members,
}: {
	engine: DirectEngine;
	members: RoomMember[];
}) {
	const entries = useSyncExternalStore(engine.subscribe, engine.getSnapshot);
	// unmounting ends the engine: a transfer under way is declined and a received file that was not saved is gone
	useKeepMounted(
		entries.some((e) =>
			e.url ? !e.saved : !["done", "failed", "declined"].includes(e.state),
		),
	);
	const guests = members.filter((m) => m.id !== "owner");
	const [to, setTo] = useState("");
	const [error, setError] = useState<string>();
	const picker = useRef<HTMLInputElement>(null);
	const target = guests.some((g) => g.id === to) ? to : (guests[0]?.id ?? "");
	return (
		<section className="drp-direct-panel" aria-label="Direct transfers">
			<h3>Send straight to a guest</h3>
			<p className="muted">
				From your browser to theirs, without the host. It works only when both
				can reach each other; if not, you can send it through the host. The
				other person sees your internet address.
			</p>
			<div className="drp-direct-pick">
				<Select
					aria-label="Send to"
					value={target}
					disabled={guests.length === 0}
					onChange={(event) => setTo(event.target.value)}
					options={
						guests.length === 0
							? [{ value: "", label: "No guests here" }]
							: guests.map((g) => ({ value: g.id, label: g.label }))
					}
				/>
				<input
					ref={picker}
					type="file"
					aria-label="File to send directly"
					hidden
					onChange={(event) => {
						const file = event.target.files?.[0];
						event.target.value = "";
						if (file && target) setError(engine.send(target, file));
					}}
				/>
				<Button
					icon="send"
					disabled={!target}
					onClick={() => picker.current?.click()}
				>
					Send directly
				</Button>
			</div>
			{error ? <p className="error">{error}</p> : null}
			{entries.length > 0 ? (
				<ul className="drp-transfers" aria-label="Direct transfers in progress">
					{entries.map((e) => (
						<Entry key={e.id} entry={e} engine={engine} />
					))}
				</ul>
			) : null}
		</section>
	);
}
