// The plan as a graph: one node per unit, an edge from each unit to the units that read its value.

import { useMemo } from "react";
import type { PlanUnit } from "../api.ts";
import { edgePath, layoutGraph, SIZES } from "../lib/graph.ts";
import { cn } from "../lib/utils.ts";

export type NodeInfo = { what: React.ReactNode; title?: string; status: { text: string; className: string; icon?: React.ReactNode }; failed?: boolean; current?: boolean };

export function PlanGraph({ units, info, hovered, onHover, onSelect }: {
	units: PlanUnit[];
	info(u: PlanUnit): NodeInfo;
	hovered?: string;
	onHover(key: string | undefined): void;
	onSelect(key: string): void;
}) {
	const shape = JSON.stringify(units.map((u) => [u.key, u.deps]));
	const layout = useMemo(() => layoutGraph(units), [shape]);
	const near = useMemo(() => {
		if (!hovered) return undefined;
		const s = new Set([hovered]);
		for (const e of layout.edges) if (e.from === hovered || e.to === hovered) s.add(e.from).add(e.to);
		return s;
	}, [hovered, layout]);
	const byKey = new Map(units.map((u) => [u.key, u]));

	return (
		// p-1: room for the highlight ring around edge nodes (a scrolling box clips on every side)
		<div className="overflow-x-auto p-1">
			<div className="relative mx-auto" style={{ width: layout.width, height: layout.height + 2 }}>
				<svg className="absolute inset-0 overflow-visible" width={layout.width} height={layout.height} aria-hidden>
					{layout.edges.map((e) => {
						const lit = hovered !== undefined && (e.from === hovered || e.to === hovered);
						const [x, y] = e.points.at(-1)!;
						return (
							<g key={`${e.from}→${e.to}`} className={cn("transition-colors", lit ? "fill-primary stroke-primary" : "fill-muted-foreground/40 stroke-muted-foreground/40", hovered && !lit && "opacity-40")}>
								<path d={edgePath(e.points)} fill="none" strokeWidth={lit ? 2 : 1.5} />
								<path d={`M${x - 4},${y - 6} L${x},${y} L${x + 4},${y - 6} Z`} stroke="none" />
							</g>
						);
					})}
				</svg>
				{layout.nodes.map((n) => {
					const u = byKey.get(n.key)!;
					const i = info(u);
					return (
						<button
							key={n.key}
							type="button"
							className={cn(
								"absolute grid content-center gap-0.5 rounded-lg border bg-card px-2.5 text-left shadow-xs transition-[opacity,box-shadow] hover:ring-2 hover:ring-primary/40",
								i.failed && "border-destructive/60 bg-destructive/5",
								i.current && "ring-2 ring-primary",
								near && !near.has(n.key) && "opacity-40",
								hovered === n.key && "ring-2 ring-primary/40",
							)}
							style={{ left: n.x, top: n.y, width: SIZES.nodeW, height: SIZES.nodeH }}
							title={i.title}
							onMouseEnter={() => onHover(n.key)}
							onMouseLeave={() => onHover(undefined)}
							onFocus={() => onHover(n.key)}
							onBlur={() => onHover(undefined)}
							onClick={() => onSelect(n.key)}
						>
							<span className="flex min-w-0 items-baseline gap-1.5">
								<span className="font-mono text-[11px] text-muted-foreground">{u.n}</span>
								<span className="truncate font-mono text-sm font-semibold text-unit">{u.key}</span>
								<span className="ml-auto text-[11px] text-muted-foreground">{u.kind}</span>
							</span>
							<span className="flex min-w-0 items-center gap-1.5 text-xs">
								<span className="min-w-0 flex-1 truncate">{i.what}</span>
								<span className={cn("flex shrink-0 items-center [&_svg]:size-3.5", i.status.className)} title={i.status.text}>
									{i.status.icon ?? <span className="mx-1 size-1.5 rounded-full bg-current" />}
								</span>
							</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}
