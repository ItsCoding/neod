import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { formatMicros, formatUsd } from "./money";
import type { Banner } from "./warnings";

/** The banners above the thread: the step limit, the chat warning, the month warning. Warnings only, nothing blocks. */
export function Banners({
	banners,
	running,
	continueSteps,
	onContinue,
	onStop,
	onDismiss,
	onOpenSettings,
}: {
	banners: Banner[];
	running: boolean;
	/** How many steps "continue" adds (`assistant.config`). */
	continueSteps: number;
	onContinue(): void;
	onStop(): void;
	onDismiss(key: string): void;
	onOpenSettings(): void;
}) {
	if (banners.length === 0) return null;
	return (
		<div className="asst-bns">
			{banners.map((banner) => {
				const close = (
					<button
						type="button"
						className="asst-ib"
						aria-label="Dismiss"
						title="Dismiss"
						onClick={() => onDismiss(banner.key)}
					>
						<Icon name="x" />
					</button>
				);
				if (banner.kind === "step-limit") {
					return (
						<div key={banner.key} className="asst-bn is-bad" role="alert">
							<Icon name="alert-triangle" />
							<div className="asst-bn-t">
								<b>Step limit reached.</b>
								The run used {banner.steps} of {banner.limit} steps and stopped.
								Nothing was undone; the machine is as the Assistant left it.
							</div>
							<div className="asst-bn-a">
								<Button size="sm" onClick={onContinue}>
									Continue with {continueSteps} more steps
								</Button>
								<button
									type="button"
									className="asst-lnk"
									onClick={onOpenSettings}
								>
									Change the limit
								</button>
							</div>
						</div>
					);
				}
				if (banner.kind === "chat-cost") {
					return (
						<div key={banner.key} className="asst-bn is-warn" role="status">
							<Icon name="alert-circle" />
							<div className="asst-bn-t">
								<b>This chat has cost {formatMicros(banner.costMicros)}.</b>
								The Assistant keeps going, there is no hard cap.{" "}
								<button
									type="button"
									className="asst-lnk"
									onClick={onOpenSettings}
								>
									Change the {formatUsd(banner.warnUsd)} warning
								</button>
							</div>
							<div className="asst-bn-a">
								{running ? (
									<Button size="sm" onClick={onStop}>
										Stop
									</Button>
								) : null}
								{close}
							</div>
						</div>
					);
				}
				return (
					<div key={banner.key} className="asst-bn is-warn" role="status">
						<Icon name="alert-circle" />
						<div className="asst-bn-t">
							<b>This month has cost {formatMicros(banner.monthMicros)}.</b>
							That is past your {formatUsd(banner.warnUsd)} warning. Nothing is
							blocked.{" "}
							<button
								type="button"
								className="asst-lnk"
								onClick={onOpenSettings}
							>
								Change the warning
							</button>
						</div>
						<div className="asst-bn-a">{close}</div>
					</div>
				);
			})}
		</div>
	);
}
