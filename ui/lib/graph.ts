// Layered layout of a plan's units, top to bottom, from the keys each unit reads.
// A unit's layer is one below the deepest unit it reads. An edge that skips layers goes through a
// placeholder in each layer it crosses, so it routes around the units in between instead of
// through them. Order within a layer comes from a few barycenter sweeps (fewer crossings), and x
// positions follow each node's parents, then its children.

export type GraphUnit = { key: string; deps: readonly string[] };

export type Sizes = { nodeW: number; nodeH: number; gapX: number; gapY: number; dummyW: number };

export type GraphLayout = {
	width: number;
	height: number;
	/** top-left corners */
	nodes: { key: string; x: number; y: number; layer: number }[];
	/** source bottom → (through placeholders) → target top */
	edges: { from: string; to: string; points: [number, number][] }[];
};

type Item = { id: string; real: boolean; layer: number; w: number; x: number; parents: string[]; children: string[] };

export const SIZES: Sizes = { nodeW: 172, nodeH: 58, gapX: 20, gapY: 40, dummyW: 8 };

export function layoutGraph(units: readonly GraphUnit[], s: Sizes = SIZES): GraphLayout {
	if (!units.length) return { width: 0, height: 0, nodes: [], edges: [] };
	const known = new Set(units.map((u) => u.key));
	const layerOf = new Map<string, number>();
	for (const u of units) {
		// units only read earlier ones; builtins (wallet, chain) aren't nodes
		const ds = u.deps.filter((d) => known.has(d) && layerOf.has(d));
		layerOf.set(u.key, ds.length ? Math.max(...ds.map((d) => layerOf.get(d)!)) + 1 : 0);
	}

	const items = new Map<string, Item>();
	const add = (id: string, real: boolean, layer: number) => {
		const it: Item = { id, real, layer, w: real ? s.nodeW : s.dummyW, x: 0, parents: [], children: [] };
		items.set(id, it);
		return it;
	};
	for (const u of units) add(u.key, true, layerOf.get(u.key)!);
	const chains: { from: string; to: string; ids: string[] }[] = [];
	for (const u of units) {
		for (const d of new Set(u.deps)) {
			if (!items.get(d)?.real) continue;
			const ids = [d];
			for (let l = layerOf.get(d)! + 1; l < layerOf.get(u.key)!; l++) ids.push(add(`${d}→${u.key}#${l}`, false, l).id);
			ids.push(u.key);
			for (let i = 1; i < ids.length; i++) {
				items.get(ids[i - 1]!)!.children.push(ids[i]!);
				items.get(ids[i]!)!.parents.push(ids[i - 1]!);
			}
			chains.push({ from: d, to: u.key, ids });
		}
	}

	// layers in plan order; a placeholder starts next to its source
	const rank = new Map(units.map((u, i) => [u.key, i]));
	const rankOf = (it: Item): number => (it.real ? rank.get(it.id)! : rankOf(items.get(it.parents[0]!)!) + 0.5);
	const depth = Math.max(-1, ...layerOf.values()) + 1;
	const layers: Item[][] = Array.from({ length: depth }, () => []);
	for (const it of items.values()) layers[it.layer]!.push(it);
	for (const l of layers) l.sort((a, b) => rankOf(a) - rankOf(b));

	// fewer crossings: order each layer by the mean position of its neighbours in the one before
	const index = (l: Item[]) => new Map(l.map((it, i) => [it.id, i]));
	const sweep = (from: number, to: number, step: number, side: "parents" | "children") => {
		for (let i = from; i !== to; i += step) {
			const prev = index(layers[i - step]!);
			const at = index(layers[i]!);
			const key = (it: Item) => {
				const ns = it[side].map((n) => prev.get(n)).filter((n) => n !== undefined);
				return ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : at.get(it.id)!;
			};
			const keys = new Map(layers[i]!.map((it) => [it.id, key(it)]));
			layers[i]!.sort((a, b) => keys.get(a.id)! - keys.get(b.id)! || at.get(a.id)! - at.get(b.id)!);
		}
	};
	for (let k = 0; k < 4; k++) {
		sweep(1, depth, 1, "parents");
		sweep(depth - 2, -1, -1, "children");
	}

	// x: packed, then pulled toward parents (down) and children (up), keeping the order and gaps
	for (const l of layers) {
		let x = 0;
		for (const it of l) {
			it.x = x;
			x += it.w + s.gapX;
		}
	}
	const center = (it: Item) => it.x + it.w / 2;
	const place = (l: Item[], side: "parents" | "children") => {
		const want = l.map((it) => {
			const ns = it[side].map((n) => items.get(n)!);
			return ns.length ? ns.reduce((a, n) => a + center(n), 0) / ns.length - it.w / 2 : it.x;
		});
		let end = -Infinity;
		const xs = l.map((it, i) => (end = Math.max(want[i]!, end) + it.w + s.gapX) - it.w - s.gapX);
		const shift = xs.reduce((a, x, i) => a + want[i]! - x, 0) / (l.length || 1);
		l.forEach((it, i) => (it.x = xs[i]! + shift));
	};
	for (let k = 0; k < 3; k++) {
		for (let i = 1; i < depth; i++) place(layers[i]!, "parents");
		for (let i = depth - 2; i >= 0; i--) place(layers[i]!, "children");
	}
	const minX = Math.min(0, ...[...items.values()].map((it) => it.x));
	for (const it of items.values()) it.x -= minX;

	const top = (layer: number) => layer * (s.nodeH + s.gapY);
	const width = Math.max(0, ...[...items.values()].map((it) => it.x + it.w));
	const height = depth ? top(depth - 1) + s.nodeH : 0;

	// ports: a node's edges leave (and arrive) spread across its bottom (top), in the order they go
	const ports = new Map<string, number>();
	const spread = (id: string, ends: { edge: string; x: number }[]) => {
		const it = items.get(id)!;
		ends.sort((a, b) => a.x - b.x).forEach((e, i) => ports.set(`${id}|${e.edge}`, it.x + (it.w * (i + 1)) / (ends.length + 1)));
	};
	const out = new Map<string, { edge: string; x: number }[]>();
	const inc = new Map<string, { edge: string; x: number }[]>();
	for (const c of chains) {
		const edge = `${c.from}→${c.to}`;
		const next = items.get(c.ids[1]!)!;
		const prev = items.get(c.ids.at(-2)!)!;
		(out.get(c.from) ?? out.set(c.from, []).get(c.from)!).push({ edge, x: center(next) });
		(inc.get(c.to) ?? inc.set(c.to, []).get(c.to)!).push({ edge, x: center(prev) });
	}
	for (const [id, ends] of out) spread(id, ends);
	for (const [id, ends] of inc) spread(id, ends);

	return {
		width,
		height,
		nodes: units.map((u) => {
			const it = items.get(u.key)!;
			return { key: u.key, x: it.x, y: top(it.layer), layer: it.layer };
		}),
		edges: chains.map((c) => {
			const edge = `${c.from}→${c.to}`;
			const points: [number, number][] = [[ports.get(`${c.from}|${edge}`)!, top(layerOf.get(c.from)!) + s.nodeH]];
			for (const id of c.ids.slice(1, -1)) {
				const it = items.get(id)!;
				points.push([center(it), top(it.layer)], [center(it), top(it.layer) + s.nodeH]);
			}
			points.push([ports.get(`${c.to}|${edge}`)!, top(layerOf.get(c.to)!)]);
			return { from: c.from, to: c.to, points };
		}),
	};
}

/** An SVG path through the points: vertical-tangent curves between layers, straight through placeholders. */
export function edgePath(points: readonly [number, number][]): string {
	let d = `M${points[0]![0]},${points[0]![1]}`;
	for (let i = 1; i < points.length; i++) {
		const [x1, y1] = points[i - 1]!;
		const [x2, y2] = points[i]!;
		const my = (y1 + y2) / 2;
		d += x1 === x2 ? ` L${x2},${y2}` : ` C${x1},${my} ${x2},${my} ${x2},${y2}`;
	}
	return d;
}
