import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useWindowVisible } from "@/lib/window";

/** Placeholder app (M2): state that must survive minimize (the window stays mounted). */
export default function Counter() {
	const [count, setCount] = useState(0);
	const visible = useWindowVisible();
	return (
		<div className="wm-demo wm-demo-center">
			<output aria-label="Count" className="wm-demo-count">
				{count}
			</output>
			<Button variant="primary" onClick={() => setCount((n) => n + 1)}>
				Add one
			</Button>
			<span className="muted" data-testid="visible">
				{visible ? "visible" : "hidden"}
			</span>
		</div>
	);
}
