// Under the header: out/ was rebuilt outside quench (offer to rebuild), or quench stopped answering.

import { AlertTriangle, Hammer, Loader2, Unplug } from "lucide-react";
import { useApp } from "../context.ts";
import { Button } from "./ui/button.tsx";

const list = (names: string[]) => {
	const shown = names.length > 4 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
	return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : (shown[0] ?? "");
};

export function OutBanner({ offline }: { offline: boolean }) {
	const { out, rebuild, session } = useApp();
	if (offline) {
		return (
			<div className="flex items-center gap-2 border-b bg-destructive/10 px-4 py-2 text-sm text-destructive sm:px-6">
				<Unplug className="size-4 shrink-0" /> Can't reach quench. Is it still running?
			</div>
		);
	}
	if (!out || (!out.changed.length && !out.error && !out.rebuilding)) return null;
	const verb = out.canBuild ? "Rebuild" : "Reload out/";
	return (
		<div className="grid gap-2 border-b bg-warning/10 px-4 py-2 text-sm sm:px-6">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
				<p className="flex min-w-0 flex-1 basis-80 gap-2 text-warning">
					<AlertTriangle className="mt-0.5 size-4 shrink-0" />
					{out.rebuilding ? (
						<span>{out.canBuild ? "Running forge build…" : "Reloading out/…"}</span>
					) : out.error ? (
						<span>{out.canBuild ? "forge build" : "Reloading out/"} failed; quench still uses the build it loaded.</span>
					) : (
						<span>
							<b>{list(out.changed)}</b> {out.changed.length === 1 ? "was" : "were"} rebuilt outside quench
							{out.at ? ` at ${new Date(out.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}. Deploys here still use the build quench loaded
							{session.script ? ", and so does the simulated plan" : ""}.
						</span>
					)}
				</p>
				<Button
					size="xs"
					variant="outline"
					disabled={out.rebuilding}
					onClick={() => void rebuild()}
					title={out.canBuild ? "Run forge build with quench's profile, then use the new artifacts" : "Use the artifacts in out/ (quench was started with --no-build)"}
				>
					{out.rebuilding ? <Loader2 className="animate-spin" /> : <Hammer />} {out.error ? "Try again" : verb}
				</Button>
			</div>
			{out.error && <pre className="max-h-48 overflow-auto rounded-md bg-background/60 p-2 font-mono text-xs whitespace-pre-wrap text-foreground">{out.error}</pre>}
		</div>
	);
}
