import { SECRET_KEY_RE } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EnvImportDialog } from "@/features/docker/EnvImportDialog";
import {
	generateSecret,
	newRow,
	parseEnvText,
	type WizardState,
} from "@/features/docker/wizard/state";

/** Step 3: environment variables and secrets, plus the variables the compose file needs but nobody set. */
export function StepEnvironment({
	s,
	patch,
	missing,
}: {
	s: WizardState;
	patch: (p: Partial<WizardState>) => void;
	missing: string[];
}) {
	const [importing, setImporting] = useState(false);
	const update = (id: number, change: Partial<(typeof s.env)[number]>) =>
		patch({ env: s.env.map((r) => (r.id === id ? { ...r, ...change } : r)) });
	return (
		<>
			<div className="dkr-sec">
				<h2>Environment and secrets</h2>
				<p className="dkr-sec-d">
					Variables are injected at deploy time. Mark sensitive values as
					secrets: they are encrypted at rest and never written into the compose
					file.
				</p>
			</div>
			{missing.length ? (
				<div className="dkr-miss mb12">
					<Icon name="alert-triangle" size="sm" />
					<div>
						<b>
							{missing.length} variable{missing.length === 1 ? " is" : "s are"}{" "}
							used in the compose file but not set
						</b>
						<span>The deploy would fail without a value.</span>
					</div>
					<div className="dkr-miss-c">
						{missing.map((m) => (
							<button
								type="button"
								key={m}
								className="chip"
								onClick={() =>
									patch({
										env: [
											...s.env,
											newRow({
												key: m,
												kind: SECRET_KEY_RE.test(m) ? "secret" : "plain",
											}),
										],
									})
								}
							>
								<Icon name="plus" size="sm" />
								{m}
							</button>
						))}
					</div>
				</div>
			) : null}
			<Card
				title="Variables"
				subtitle={`${s.env.length} set · ${s.env.filter((r) => r.kind === "secret").length} secret`}
				actions={
					<>
						<Button size="sm" icon="upload" onClick={() => setImporting(true)}>
							Import .env
						</Button>
						<Button
							size="sm"
							icon="plus"
							onClick={() => patch({ env: [...s.env, newRow()] })}
						>
							Add variable
						</Button>
					</>
				}
			>
				{s.env.length === 0 ? (
					<div className="dkr-envempty">
						<Icon name="key" size="lg" />
						<b>No variables yet</b>
						<span>Your compose file does not need any, or add them here.</span>
					</div>
				) : (
					s.env.map((r) => (
						<div key={r.id} className="dkr-envrow">
							<input
								className="control mono"
								name="ek"
								value={r.key}
								placeholder="KEY"
								aria-label="Variable name"
								spellCheck={false}
								autoComplete="off"
								onChange={(e) =>
									update(r.id, {
										key: e.target.value
											.toUpperCase()
											.replace(/[^A-Z0-9_]/g, "_"),
									})
								}
							/>
							<div className="input-group">
								<input
									className="control mono"
									name="ev"
									type={r.kind === "secret" ? "password" : "text"}
									value={r.value}
									placeholder={r.kind === "secret" ? "secret value" : "value"}
									aria-label={`Value of ${r.key || "variable"}`}
									spellCheck={false}
									autoComplete="off"
									onChange={(e) => update(r.id, { value: e.target.value })}
								/>
								{r.kind === "secret" ? (
									<button
										type="button"
										className="btn btn-ghost btn-sm"
										style={{ borderRadius: 0 }}
										title="Generate a random value"
										aria-label={`Generate a value for ${r.key || "variable"}`}
										onClick={() => update(r.id, { value: generateSecret() })}
									>
										<Icon name="refresh" size="sm" />
									</button>
								) : null}
							</div>
							<button
								type="button"
								className={`dkr-lock${r.kind === "secret" ? " is-on" : ""}`}
								aria-pressed={r.kind === "secret"}
								aria-label={`Store ${r.key || "variable"} as a secret`}
								title={
									r.kind === "secret"
										? "Secret: encrypted at rest"
										: "Plain variable. Click to make it a secret"
								}
								onClick={() =>
									update(r.id, {
										kind: r.kind === "secret" ? "plain" : "secret",
									})
								}
							>
								<Icon
									name={r.kind === "secret" ? "lock" : "unlock"}
									size="sm"
								/>
							</button>
							<button
								type="button"
								className="btn btn-ghost btn-sm btn-icon"
								aria-label={`Remove ${r.key || "variable"}`}
								onClick={() =>
									patch({ env: s.env.filter((x) => x.id !== r.id) })
								}
							>
								<Icon name="trash" size="sm" />
							</button>
						</div>
					))
				)}
			</Card>
			<p className="help mt12">
				<Icon name="shield-check" size="sm" /> Secrets are encrypted at rest.
				Showing one later asks for your password again.
			</p>
			{importing ? (
				<EnvImportDialog
					open
					onOpenChange={setImporting}
					existingKeys={s.env.map((r) => r.key)}
					onImport={(text, secretsByName) => {
						const rows = parseEnvText(text, secretsByName);
						const next = [...s.env];
						for (const row of rows) {
							const at = next.findIndex((r) => r.key === row.key);
							if (at >= 0)
								next[at] = { ...row, id: (next[at] as { id: number }).id };
							else next.push(row);
						}
						patch({ env: next });
					}}
				/>
			) : null}
		</>
	);
}
