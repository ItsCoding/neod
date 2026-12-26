import type { EnvSummary, EnvVar, StackDetail } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Kebab, Menu, type MenuItem } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { Table, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { FullAccessOnly } from "@/features/access/FullAccessOnly";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { EnvImportDialog } from "@/features/docker/EnvImportDialog";
import { envKey, stackDetailKey, useStackEnv } from "@/features/docker/queries";
import { DeployDialog } from "@/features/docker/stack/DeployDialog";
import { EnvEditDialog } from "@/features/docker/stack/EnvEditDialog";
import { EnvExportDialog } from "@/features/docker/stack/EnvExportDialog";
import { stackBox } from "@/features/docker/stack-box";
import { messageOf } from "@/features/docker/useStacks";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useWideLayout } from "@/features/native/app-host";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";

const MASK = "••••••••••••";
/** A revealed secret hides itself again after this long. */
export const REVEAL_MS = 30_000;

const ORIGIN_BADGE: Record<EnvVar["origin"], string> = {
	neo: "stored by neod",
	dotenv: ".env file",
	compose: "compose",
};

function SourceBadge({ v }: { v: EnvVar }) {
	return v.kind === "secret" ? (
		<Badge kind="info" icon="lock" sq>
			secret
		</Badge>
	) : (
		<Badge kind="outline" sq>
			{ORIGIN_BADGE[v.origin]}
		</Badge>
	);
}

function UsedBy({ v }: { v: EnvVar }) {
	return v.usedBy.length ? (
		<div className="dkr-scs">
			{v.usedBy.map((s) => (
				<span key={s} className="dkr-tag">
					{s}
				</span>
			))}
		</div>
	) : (
		<Badge kind="warn" sq>
			Unused
		</Badge>
	);
}

export function EnvTab({ stack }: { stack: StackDetail }) {
	const env = useStackEnv(stack.name);
	const queryClient = useQueryClient();
	const toast = useToast();
	const wide = useWideLayout();
	const retry = useRetryAfterConfirm();
	const boxes = useMachineBoxes(stack.box !== undefined);
	const far = stackBox(stack, boxes);
	const [editing, setEditing] = useState<{
		variable: EnvVar | null;
		key?: string;
	} | null>(null);
	const [importing, setImporting] = useState(false);
	const [exporting, setExporting] = useState(false);
	const [deleting, setDeleting] = useState<EnvVar | null>(null);
	const [removingUnused, setRemovingUnused] = useState(false);
	const [redeploy, setRedeploy] = useState(false);
	const [revealed, setRevealed] = useState<Record<string, string>>({});
	const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
	useEffect(
		() => () => {
			for (const t of Object.values(timers.current)) clearTimeout(t);
		},
		[],
	);

	const summary: EnvSummary | undefined = env.data;
	const vars = summary?.vars ?? [];
	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: envKey(stack.name) });
		void queryClient.invalidateQueries({
			queryKey: stackDetailKey(stack.name),
		});
	};
	const applied = (title: string) =>
		toast(title, { kind: "success", sub: "Applies on the next redeploy" });

	const hide = (key: string) => {
		clearTimeout(timers.current[key]);
		setRevealed((prev) => {
			const { [key]: _gone, ...rest } = prev;
			return rest;
		});
	};
	const reveal = async (v: EnvVar): Promise<string | null> => {
		if (revealed[v.key] !== undefined) return revealed[v.key] ?? null;
		try {
			const result = await retry(() =>
				trpcClient.stacks.env.reveal.mutate({ name: stack.name, key: v.key }),
			);
			setRevealed((prev) => ({ ...prev, [v.key]: result.value }));
			timers.current[v.key] = setTimeout(() => hide(v.key), REVEAL_MS);
			return result.value;
		} catch (error) {
			if (!(error instanceof ConfirmCancelledError))
				toast.error(`Could not show ${v.key}`, error);
			return null;
		}
	};
	const toggleReveal = async (v: EnvVar) =>
		revealed[v.key] !== undefined ? hide(v.key) : void (await reveal(v));
	const copy = async (v: EnvVar) => {
		const value = v.kind === "secret" ? await reveal(v) : v.value;
		if (value === null || value === undefined) return;
		await copyText(value);
		toast(`Copied ${v.key}`, { kind: "success" });
	};

	const save = async (key: string, kind: "plain" | "secret", value: string) => {
		await retry(() =>
			trpcClient.stacks.env.set.mutate({
				name: stack.name,
				id: stack.id,
				key,
				kind,
				value,
			}),
		);
		refresh();
		applied(`${key} saved`);
	};
	const remove = async (keys: string[]) => {
		for (const key of keys)
			await retry(() =>
				trpcClient.stacks.env.delete.mutate({
					name: stack.name,
					id: stack.id,
					key,
				}),
			);
		refresh();
		applied(
			keys.length === 1 ? `${keys[0]} deleted` : `${keys.length} removed`,
		);
	};
	const importEnv = async (text: string, secretsByName: boolean) => {
		const result = await retry(() =>
			trpcClient.stacks.env.import.mutate({
				name: stack.name,
				id: stack.id,
				text,
				secretsByName,
			}),
		);
		refresh();
		applied(`${result.added + result.updated} variables imported`);
	};

	const valueCell = (v: EnvVar) =>
		v.kind === "secret" || v.withheld ? (
			<span
				className={`dkr-val mono is-secret${revealed[v.key] !== undefined ? " is-shown" : ""}`}
			>
				{revealed[v.key] ?? MASK}
			</span>
		) : (
			<span className="dkr-val mono" title={v.value ?? ""}>
				{v.value || "(empty)"}
			</span>
		);
	const menuOf = (v: EnvVar): MenuItem[] => [
		...(v.kind === "secret"
			? [
					{
						label:
							revealed[v.key] !== undefined ? "Hide value" : "Reveal value",
						icon: "eye" as const,
						onSelect: () => void toggleReveal(v),
					},
				]
			: []),
		{
			label: "Copy value",
			icon: "copy",
			disabled: v.withheld,
			onSelect: () => void copy(v),
		},
		{
			label: "Edit…",
			icon: "edit",
			disabled: v.withheld,
			onSelect: () => setEditing({ variable: v }),
		},
		{ divider: true },
		{
			label: "Delete",
			icon: "trash",
			danger: true,
			onSelect: () => setDeleting(v),
		},
	];

	if (env.isLoadingError) {
		return (
			<Banner
				kind="error"
				title="Could not read the variables"
				action={<RetryButton onClick={() => void env.refetch()} />}
			>
				{messageOf(env.error)}
			</Banner>
		);
	}
	if (!summary) {
		return <Skeleton kind="rows" lines={4} />;
	}

	const unused = vars.filter((v) => v.usedBy.length === 0);
	const secrets = vars.filter((v) => v.kind === "secret");
	return (
		<>
			{summary.dirty ? (
				<div className="mb12 dkr-ban" data-dirty>
					<Banner
						kind="info"
						title="Applies on redeploy"
						action={
							<Button
								size="sm"
								variant="primary"
								icon="rocket"
								disabledReason={far?.away}
								onClick={() => setRedeploy(true)}
							>
								Redeploy now
							</Button>
						}
					>
						Changes are saved but the running containers still have the old
						values. Redeploy to apply them.
					</Banner>
				</div>
			) : null}
			{summary.missing.length ? (
				<div className="dkr-miss mb12">
					<Icon name="alert-triangle" size="sm" />
					<div>
						<b>
							{summary.missing.length} variable
							{summary.missing.length === 1 ? " is" : "s are"} referenced in the
							compose file but not set
						</b>
						<span>The deploy fails until they have a value.</span>
					</div>
					<div className="dkr-miss-c">
						{summary.missing.map((m) => (
							<button
								type="button"
								key={m}
								className="chip"
								onClick={() => setEditing({ variable: null, key: m })}
							>
								<Icon name="plus" size="sm" />
								{m}
							</button>
						))}
					</div>
				</div>
			) : null}
			{unused.length ? (
				<div className="dkr-unused mb12">
					<Icon name="info" size="sm" />
					<span>
						<b>{unused.length} unused</b> ·{" "}
						{unused.map((v) => (
							<code key={v.key} className="m">
								{v.key}{" "}
							</code>
						))}
						{unused.length === 1 ? "is" : "are"} not referenced by any service.
					</span>
					<Button
						size="sm"
						variant="ghost"
						onClick={() => setRemovingUnused(true)}
					>
						Remove unused
					</Button>
				</div>
			) : null}
			<div className="dkr-sec-h">
				<h2>
					Variables <span className="count">{vars.length}</span>
					<small>
						{secrets.length} secret{secrets.length === 1 ? "" : "s"}
					</small>
				</h2>
				<div className="row g8">
					<Menu
						align="end"
						label="Import and export"
						items={[
							{
								label: "Import .env…",
								icon: "upload",
								onSelect: () => setImporting(true),
							},
							{
								label: "Export .env…",
								icon: "download",
								onSelect: () => setExporting(true),
							},
						]}
						trigger={
							<Button size="sm" icon="upload">
								Import / export
							</Button>
						}
					/>
					<Button
						size="sm"
						variant="primary"
						icon="plus"
						onClick={() => setEditing({ variable: null })}
					>
						Add variable
					</Button>
				</div>
			</div>
			{vars.some((v) => v.withheld) ? (
				<FullAccessOnly>Values are shown only with full access.</FullAccessOnly>
			) : null}
			{vars.length === 0 ? (
				<Card>
					<Empty
						icon="key"
						title="No variables yet"
						text="Add environment variables or import a .env file. Secrets are encrypted before they touch the disk."
						actions={
							<>
								<Button
									variant="primary"
									icon="plus"
									onClick={() => setEditing({ variable: null })}
								>
									Add variable
								</Button>
								<Button icon="upload" onClick={() => setImporting(true)}>
									Import .env
								</Button>
							</>
						}
					/>
				</Card>
			) : wide ? (
				<Table
					rows={vars}
					rowKey={(v) => v.key}
					columns={[
						{
							key: "key",
							label: "Name",
							render: (v) => (
								<div className="name-2">
									<b className="mono">{v.key}</b>
								</div>
							),
						},
						{ key: "value", label: "Value", render: valueCell },
						{
							key: "source",
							label: "Source",
							width: "130px",
							render: (v) => <SourceBadge v={v} />,
						},
						{
							key: "used",
							label: "Used by",
							width: "200px",
							render: (v) => <UsedBy v={v} />,
						},
						{
							key: "actions",
							srLabel: "Actions",
							width: "150px",
							align: "r",
							render: (v) => (
								<div className="cell-actions dkr-ca">
									{v.kind === "secret" ? (
										<Button
											variant="ghost"
											size="sm"
											iconOnly
											icon={revealed[v.key] !== undefined ? "eye-off" : "eye"}
											aria-label={`Reveal ${v.key}`}
											onClick={() => void toggleReveal(v)}
										/>
									) : null}
									<Button
										variant="ghost"
										size="sm"
										iconOnly
										icon="copy"
										aria-label={`Copy ${v.key}`}
										disabled={v.withheld}
										onClick={() => void copy(v)}
									/>
									<Button
										variant="ghost"
										size="sm"
										iconOnly
										icon="edit"
										aria-label={`Edit ${v.key}`}
										disabled={v.withheld}
										onClick={() => setEditing({ variable: v })}
									/>
									<Button
										variant="ghost"
										size="sm"
										iconOnly
										icon="trash"
										aria-label={`Delete ${v.key}`}
										onClick={() => setDeleting(v)}
									/>
								</div>
							),
						},
					]}
				/>
			) : (
				<div className="card tbl-card">
					<div className="list">
						{vars.map((v) => (
							<div key={v.key} className="lrow">
								<Tile icon={v.kind === "secret" ? "lock" : "hash"} />
								<div className="name-2">
									<b className="mono" style={{ fontSize: 13 }}>
										{v.key}
									</b>
									<span className="mono">
										{v.kind === "secret" || v.withheld
											? (revealed[v.key] ?? MASK)
											: v.value || "(empty)"}
									</span>
									<span>
										{v.usedBy.length ? v.usedBy.join(", ") : "unused"}
										{v.kind === "secret" ? " · secret" : ""}
									</span>
								</div>
								<Kebab items={menuOf(v)} label={`Actions for ${v.key}`} />
							</div>
						))}
					</div>
				</div>
			)}
			<div className="mt24">
				<Card
					title="Secrets"
					subtitle={`${secrets.length} encrypted · injected at deploy time`}
					actions={
						<Badge kind="outline" icon="shield-check" sq>
							Encrypted at rest
						</Badge>
					}
				>
					<div className="dkr-sec-note">
						<div className="dkr-sec-i">
							<Icon name="shield-check" size="lg" />
						</div>
						<div>
							<p>
								<b>Stored encrypted, never in the compose file.</b> Values are
								encrypted with AES-GCM in neod's vault on this host and never
								leave it.
							</p>
							<p>
								neod decrypts them for the few seconds a deploy takes and hands
								them to Docker as environment variables; your compose file only
								contains references like{" "}
								<code className="m">{"${DB_PASSWORD}"}</code>.
							</p>
						</div>
					</div>
					{secrets.length ? (
						<div className="dkr-seclist">
							{secrets.map((v) => (
								<div key={v.key} className="dkr-secrow">
									<Icon name="lock" size="sm" />
									<b className="mono">{v.key}</b>
									<span className="dim">
										{v.usedBy.length
											? `injected into ${v.usedBy.join(", ")}`
											: "not injected"}
									</span>
								</div>
							))}
						</div>
					) : null}
				</Card>
			</div>
			{editing ? (
				<EnvEditDialog
					variable={editing.variable}
					preset={editing.key ? { key: editing.key } : undefined}
					existing={vars.map((v) => v.key)}
					onSave={save}
					onClose={() => setEditing(null)}
				/>
			) : null}
			{importing ? (
				<EnvImportDialog
					open
					onOpenChange={(open) => !open && setImporting(false)}
					existingKeys={vars.map((v) => v.key)}
					onImport={importEnv}
				/>
			) : null}
			{exporting ? (
				<EnvExportDialog
					name={stack.name}
					onClose={() => setExporting(false)}
				/>
			) : null}
			{deleting ? (
				<Dialog
					open
					onOpenChange={(open) => !open && setDeleting(null)}
					title={`Delete ${deleting.key}?`}
					icon="trash"
					tone="bad"
					size="sm"
					footer={
						<>
							<Button onClick={() => setDeleting(null)}>Cancel</Button>
							<Button
								variant="danger"
								solid
								onClick={() => {
									const key = deleting.key;
									setDeleting(null);
									void remove([key]).catch((e) =>
										toast.error(`Could not delete ${key}`, e),
									);
								}}
							>
								Delete variable
							</Button>
						</>
					}
				>
					<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
						{deleting.usedBy.length
							? `${deleting.key} is used by ${deleting.usedBy.join(", ")}. The next deploy fails if the compose file still references it.`
							: `${deleting.key} is not used by any service.`}
					</p>
				</Dialog>
			) : null}
			{removingUnused ? (
				<Dialog
					open
					onOpenChange={(open) => !open && setRemovingUnused(false)}
					title={`Remove ${unused.length} unused variable${unused.length === 1 ? "" : "s"}?`}
					icon="trash"
					tone="bad"
					size="sm"
					footer={
						<>
							<Button onClick={() => setRemovingUnused(false)}>Cancel</Button>
							<Button
								variant="danger"
								solid
								onClick={() => {
									setRemovingUnused(false);
									void remove(unused.map((v) => v.key)).catch((e) =>
										toast.error("Could not delete the unused variables", e),
									);
								}}
							>
								Remove
							</Button>
						</>
					}
				>
					<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
						{unused.map((v) => v.key).join(", ")} are not referenced by any
						service.
					</p>
				</Dialog>
			) : null}
			{redeploy ? (
				<DeployDialog
					name={stack.name}
					open
					onOpenChange={(open) => {
						if (!open) {
							setRedeploy(false);
							refresh();
						}
					}}
				/>
			) : null}
		</>
	);
}
