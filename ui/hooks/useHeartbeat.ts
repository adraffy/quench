// Is quench still running, and did out/ change under it? Pings the server every few seconds.

import { useEffect, useState } from "react";
import type { OutStatus, Ping } from "../api.ts";

export type Heartbeat =
	| "ok"
	/** no answer: quench was stopped (Ctrl-C), crashed, or the network dropped */
	| "down"
	/** answered, but rejected this page's token: quench was restarted with a new URL */
	| "restarted";

const token = () => new URLSearchParams(location.hash.slice(1)).get("t") ?? "";

/** One per page (App): the header shows `state`, the out/ banner shows `out`. */
export function useHeartbeat(): { state: Heartbeat; out: OutStatus | undefined; setOut(o: OutStatus | undefined | ((o: OutStatus | undefined) => OutStatus | undefined)): void } {
	const [state, setState] = useState<Heartbeat>("ok");
	const [out, setOut] = useState<OutStatus>();
	useEffect(() => {
		let stopped = false;
		let timer: ReturnType<typeof setTimeout>;
		let failures = 0;
		let inflight = false;
		let last = 0;
		const beat = async () => {
			// one beat at a time: a wake-up during a ping mustn't start a second loop
			if (inflight) return;
			inflight = true;
			last = Date.now();
			clearTimeout(timer);
			let next: Heartbeat;
			try {
				const res = await fetch("/api/ping", { headers: { authorization: `Bearer ${token()}` }, signal: AbortSignal.timeout(3000), cache: "no-store" });
				next = res.status === 401 ? "restarted" : "ok";
				failures = 0;
				if (res.ok) {
					const p = (await res.json()) as Ping;
					setOut((prev) => (JSON.stringify(prev) === JSON.stringify(p.out) ? prev : p.out));
				}
			} catch {
				// one missed beat can be a hiccup; two in a row means it's gone
				next = ++failures >= 2 ? "down" : "ok";
			} finally {
				inflight = false;
			}
			if (stopped) return;
			setState(next);
			// check often while visible, rarely in a background tab; faster while it's down
			const ms = document.hidden ? 15_000 : next === "ok" ? 3_000 : 2_000;
			timer = setTimeout(beat, ms);
		};
		void beat();
		// coming back to the tab, or to the window from another app: check now, not on the next tick
		// (at most once a second: focus and visibilitychange often fire together)
		const wake = () => {
			if (document.hidden || Date.now() - last < 1000) return;
			void beat();
		};
		document.addEventListener("visibilitychange", wake);
		window.addEventListener("focus", wake);
		return () => {
			stopped = true;
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", wake);
			window.removeEventListener("focus", wake);
		};
	}, []);
	return { state, out, setOut };
}
