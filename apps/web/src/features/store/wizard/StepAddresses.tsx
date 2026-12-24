import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/fields";
import { AddressCard } from "./AddressCard";
import { DesktopWord } from "./DesktopWord";
import {
	type AddressDraft,
	type AddressType,
	addAddress,
	hostOf,
	newLabel,
	removeAddress,
} from "./state";
import type { StepProps } from "./Wizard";

export function StepAddresses({ ctx, state, update }: StepProps) {
	const { homeSuffix, zones } = ctx.context;
	const allowed: AddressType[] = [
		...(homeSuffix ? (["home"] as const) : []),
		...(zones.length > 0 ? (["public", "custom"] as const) : []),
		"port",
	];
	// Cards keep their own state (the "other port" field), so each needs an identity that survives a removal.
	const ids = useRef(state.addresses.map((_, i) => i));
	const nextId = useRef(state.addresses.length);
	// a desktop has no login of its own: the neo sign-in is on until the owner says otherwise
	const defaults = {
		label: newLabel(state),
		zone: zones[0] ?? "",
		signIn: ctx.app.desktop === true,
	};

	const add = () => {
		const web = ctx.app.web;
		const service = web?.service ?? ctx.app.services[0]?.name ?? "";
		const port = web?.port ?? ctx.app.services[0]?.ports[0] ?? null;
		const target = { service, port };
		const hasPort = state.addresses.some((a) => a.type === "port");
		const address: AddressDraft | null = homeSuffix
			? {
					type: "home",
					label: defaults.label,
					reach: "both",
					signIn: defaults.signIn,
					...target,
				}
			: zones.length > 0
				? {
						type: "public",
						label: defaults.label,
						zone: defaults.zone,
						access: "email",
						emails: "",
						...target,
					}
				: hasPort
					? null
					: { type: "port", hostPort: null, ...target };
		if (!address) return;
		ids.current.push(nextId.current++);
		update((s) => addAddress(s, address));
	};

	return (
		<>
			{homeSuffix ? null : (
				<p className="sto-note muted">
					Home addresses need neod's gateway (Settings › Names & DNS).
				</p>
			)}
			{zones.length > 0 ? null : (
				<p className="sto-note muted">
					Public addresses need Cloudflare and its tunnel (Settings ›
					Cloudflare).
				</p>
			)}
			{state.addresses.map((address, i) => (
				<AddressCard
					key={ids.current[i]}
					address={address}
					index={i}
					ctx={ctx}
					allowed={allowed}
					portTaken={state.addresses.some(
						(a, other) => other !== i && a.type === "port",
					)}
					defaults={defaults}
					onChange={(next) =>
						update((s) => ({
							...s,
							addresses: s.addresses.map((a, at) => (at === i ? next : a)),
						}))
					}
					onRemove={() => {
						ids.current.splice(i, 1);
						update((s) => removeAddress(s, i));
					}}
				/>
			))}
			<Button className="sto-add" icon="plus" onClick={add}>
				Add address
			</Button>
			{state.addresses.length > 0 ? (
				<div className="sto-group">
					<div className="sto-cell">
						<span className="sto-lab">
							The app's own address, used in its links and sharing
						</span>
						<Select
							aria-label="The app's own address"
							value={String(state.primary ?? 0)}
							options={state.addresses.map((a, i) => ({
								value: String(i),
								label: hostOf(a, ctx.context),
							}))}
							onChange={(e) =>
								update((s) => ({ ...s, primary: Number(e.target.value) }))
							}
						/>
					</div>
				</div>
			) : null}
			<DesktopWord ctx={ctx} state={state} update={update} />
		</>
	);
}
