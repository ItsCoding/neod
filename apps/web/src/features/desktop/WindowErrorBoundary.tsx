import { Component, type ErrorInfo, type ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";

type Props = {
	children: ReactNode;
	/** "Reload window": the frame remounts the content (and M3 recreates the window router). */
	onReload: () => void;
	onClose: () => void;
};
type State = { error: Error | null };

/** A page that throws takes down its own window only (spec 3.6). */
export class WindowErrorBoundary extends Component<Props, State> {
	state: State = { error: null };

	static getDerivedStateFromError(error: unknown): State {
		return { error: error instanceof Error ? error : new Error(String(error)) };
	}

	componentDidCatch(error: Error, info: ErrorInfo) {
		console.error("A desktop window crashed", error, info.componentStack);
	}

	private reload = () => {
		this.setState({ error: null });
		this.props.onReload();
	};

	render() {
		const { error } = this.state;
		if (!error) return this.props.children;
		return (
			<div className="wm-crash" role="alert">
				<Icon name="alert-triangle" size="xl" />
				<h3>This window stopped working</h3>
				<p>{error.message || "An unexpected error happened."}</p>
				<div className="wm-crash-actions">
					<Button variant="secondary" icon="refresh" onClick={this.reload}>
						Reload window
					</Button>
					<Button variant="ghost" onClick={this.props.onClose}>
						Close
					</Button>
				</div>
			</div>
		);
	}
}
