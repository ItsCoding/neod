import type { AddressReach, CatalogService } from "@neo/shared";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input, Select, Switch } from "@/components/ui/fields";
import { Segmented } from "@/components/ui/segmented";
import { type AddressDraft, type AddressType, domainOf } from "./state";
import { type WizardContext, zoneOfDomain } from "./validate";

export const TYPES: readonly { id: AddressType; label: string }[] = [
	{ id: "home", label: "Home" },
	{ id: "public", label: "Public" },
	{ id: "custom", label: "Custom domain" },
	{ id: "port", label: "Port" },
];

const DATABASE = /postgres|mysql|mariadb|mongo|redis/i;
export const isDatabase = (service: CatalogService | undefined) =>
	service !== undefined &&
	(service.name.toLowerCase() === "db" ||
		DATABASE.test(service.name) ||
		DATABASE.test(service.image ?? ""));

/** The same address as another type: what it points at stays. */
export function retype(
	address: AddressDraft,
	type: AddressType,
	defaults: { label: string; zone: string; signIn: boolean },
): AddressDraft {
	const target = { service: address.service, port: address.port };
	const label =
		address.type === "home" || address.type === "public"
			? address.label
			: defaults.label;
	const login =
		address.type === "public" || address.type === "custom"
			? { access: address.access, emails: address.emails }
			: { access: "email" as const, emails: "" };
	if (type === "home")
		return { type, label, reach: "both", signIn: defaults.signIn, ...target };
	if (type === "public")
		return { type, label, zone: defaults.zone, ...login, ...target };
	if (type === "custom") return { type, domain: "", ...login, ...target };
	return { type, hostPort: null, ...target };
}

const numberOf = (text: string) => (text === "" ? null : Number(text));

export function AddressCard({
	address,
	index,
	ctx,
	allowed,
	portTaken,
	defaults,
	onChange,
	onRemove,
}: {
	address: AddressDraft;
	index: number;
	ctx: WizardContext;
	/** The types this server can serve. */
	allowed: readonly AddressType[];
	/** Another card is the direct port already. */
	portTaken: boolean;
	defaults: { label: string; zone: string; signIn: boolean };
	onChange: (address: AddressDraft) => void;
	onRemove: () => void;
}) {
	const { services } = ctx.app;
	const service = services.find((s) => s.name === address.service);
	const known = service?.ports ?? [];
	const [other, setOther] = useState(
		address.port === null || !known.includes(address.port),
	);
	const n = index + 1;
	return (
		<fieldset className="sto-group" aria-label={`Address ${n}`}>
			<div className="sto-cell sto-cell-h">
				<div className="sto-types">
					{TYPES.filter((t) => allowed.includes(t.id)).map((t) => (
						<button
							type="button"
							key={t.id}
							aria-pressed={address.type === t.id}
							disabled={t.id === "port" && portTaken}
							onClick={() => onChange(retype(address, t.id, defaults))}
						>
							{t.label}
						</button>
					))}
				</div>
				<Button size="sm" variant="ghost" onClick={onRemove}>
					Remove
				</Button>
			</div>
			<div className="sto-cell">
				{address.type === "home" ? (
					<>
						<span className="sto-lab">Name</span>
						<div className="sto-join">
							<Input
								aria-label={`Name of address ${n}`}
								value={address.label}
								onChange={(e) =>
									onChange({ ...address, label: e.target.value.toLowerCase() })
								}
							/>
							<span className="muted mono">.{ctx.context.homeSuffix}</span>
						</div>
					</>
				) : address.type === "public" ? (
					<>
						<span className="sto-lab">Domain</span>
						<div className="sto-join">
							<Input
								aria-label={`Name of address ${n}`}
								value={address.label}
								onChange={(e) =>
									onChange({ ...address, label: e.target.value.toLowerCase() })
								}
							/>
							<span className="muted">.</span>
							<Select
								aria-label={`Domain of address ${n}`}
								value={address.zone}
								options={ctx.context.zones}
								onChange={(e) => onChange({ ...address, zone: e.target.value })}
							/>
						</div>
					</>
				) : address.type === "custom" ? (
					<>
						<span className="sto-lab">Full domain</span>
						<Input
							aria-label={`Full domain of address ${n}`}
							placeholder={`pictures.${ctx.context.zones[0] ?? "example.org"}`}
							value={address.domain}
							onChange={(e) =>
								onChange({ ...address, domain: e.target.value.toLowerCase() })
							}
						/>
						{address.domain === "" ? null : zoneOfDomain(
								domainOf(address),
								ctx.context.zones,
							) ? (
							<p className="sto-note sto-note-ok">
								In your Cloudflare account. neod creates the DNS record.
							</p>
						) : (
							<p className="sto-note sto-note-warn">
								Not in your Cloudflare account. neod cannot serve this; add the
								domain to Cloudflare, or use a name directly under one that is
								there.
							</p>
						)}
					</>
				) : (
					<>
						<span className="sto-lab">Port on the server</span>
						<Input
							type="number"
							min={1024}
							max={65535}
							aria-label={`Port on the server of address ${n}`}
							value={address.hostPort ?? ""}
							onChange={(e) =>
								onChange({ ...address, hostPort: numberOf(e.target.value) })
							}
						/>
						<p className="sto-note muted">
							Plain http on the server's own address, without a name. One per
							app.
						</p>
					</>
				)}
			</div>
			<div className="sto-cell sto-two">
				<div>
					<span className="sto-lab">Container</span>
					<Select
						aria-label={`Container of address ${n}`}
						value={address.service}
						options={services.map((s) => s.name)}
						onChange={(e) => {
							const next = services.find((s) => s.name === e.target.value);
							const port = next?.ports[0] ?? null;
							setOther(port === null);
							onChange({ ...address, service: e.target.value, port });
						}}
					/>
				</div>
				<div>
					<span className="sto-lab">Port</span>
					<div className="sto-join">
						<Select
							aria-label={`Port of address ${n}`}
							value={other ? "other" : String(address.port)}
							options={[
								...known.map((p) => ({
									value: String(p),
									label: `${p} (from the app)`,
								})),
								{ value: "other", label: "Other port…" },
							]}
							onChange={(e) => {
								const next = e.target.value;
								setOther(next === "other");
								onChange({
									...address,
									port: next === "other" ? null : Number(next),
								});
							}}
						/>
						{other ? (
							<Input
								type="number"
								min={1}
								max={65535}
								aria-label={`Other port of address ${n}`}
								value={address.port ?? ""}
								onChange={(e) =>
									onChange({ ...address, port: numberOf(e.target.value) })
								}
							/>
						) : null}
					</div>
				</div>
				{isDatabase(service) ? (
					<p className="sto-note sto-note-warn sto-wide">
						This would publish a database. Do that only if you know why.
					</p>
				) : null}
			</div>
			{address.type === "home" ? (
				<>
					<div className="sto-cell">
						<span className="sto-lab">Reachable from</span>
						<Segmented
							block
							label={`Reachable from, address ${n}`}
							value={address.reach}
							options={[
								{ value: "lan", label: "Home network" },
								{ value: "tailnet", label: "Tailscale" },
								{ value: "both", label: "Both" },
							]}
							onValueChange={(reach) =>
								onChange({ ...address, reach: reach as AddressReach })
							}
						/>
					</div>
					<div className="sto-cell sto-cell-h">
						<div>
							<h3>Ask for neod sign-in first</h3>
							<p className="muted">An app's own phone app cannot pass it.</p>
						</div>
						<Switch
							aria-label={`Ask for neod sign-in first, address ${n}`}
							checked={address.signIn}
							onChange={(e) =>
								onChange({ ...address, signIn: e.target.checked })
							}
						/>
					</div>
				</>
			) : null}
			{address.type === "public" || address.type === "custom" ? (
				<div className="sto-cell">
					<span className="sto-lab">Who may open it</span>
					<Segmented
						block
						label={`Who may open it, address ${n}`}
						value={address.access}
						options={[
							{ value: "email", label: "Email login" },
							{ value: "anyone", label: "Anyone" },
						]}
						onValueChange={(access) =>
							onChange({ ...address, access: access as "email" | "anyone" })
						}
					/>
					{address.access === "email" ? (
						<Input
							aria-label={`Email addresses of address ${n}`}
							placeholder="you@example.org, family@example.org"
							value={address.emails}
							onChange={(e) => onChange({ ...address, emails: e.target.value })}
						/>
					) : (
						<p className="sto-note sto-note-warn">
							Anyone on the internet reaches it. The first visitor often becomes
							the admin.
						</p>
					)}
				</div>
			) : null}
		</fieldset>
	);
}
