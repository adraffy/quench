// Is quench still running? Pings the server every few seconds.

import { useEffect, useState } from "react";

export type Heartbeat =
	| "ok"
	/** no answer: quench was stopped (Ctrl-C), crashed, or the network dropped */
	| "down"
	/** answered, but rejected this page's token: quench was restarted with a new URL */
	| "restarted";

const token = () => new URLSearchParams(location.hash.slice(1)).get("t") ?? "";

export function useHeartbeat(): Heartbeat {
	const [state, setState] = useState<Heartbeat>("ok");
	useEffect(() => {
		let stopped = false;
		let timer: ReturnType<typeof setTimeout>;
		let failures = 0;
		const beat = async () => {
			let next: Heartbeat;
			try {
				const res = await fetch("/api/ping", { headers: { authorization: `Bearer ${token()}` }, signal: AbortSignal.timeout(3000), cache: "no-store" });
				next = res.status === 401 ? "restarted" : "ok";
				failures = 0;
			} catch {
				// one missed beat can be a hiccup; two in a row means it's gone
				next = ++failures >= 2 ? "down" : "ok";
			}
			if (stopped) return;
			setState(next);
			// check often while visible, rarely in a background tab; faster while it's down
			const ms = document.hidden ? 15_000 : next === "ok" ? 3_000 : 2_000;
			timer = setTimeout(beat, ms);
		};
		timer = setTimeout(beat, 3_000);
		const onVisible = () => {
			if (document.hidden) return;
			clearTimeout(timer);
			void beat();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			stopped = true;
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, []);
	return state;
}
