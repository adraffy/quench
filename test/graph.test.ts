import { describe, expect, test } from "bun:test";
import { edgePath, layoutGraph, SIZES } from "../ui/lib/graph.ts";

// the example plan: deploy/example.ts
const example = [
	{ key: "symbol", deps: [] },
	{ key: "token", deps: ["symbol", "wallet"] },
	{ key: "vault", deps: ["token", "wallet"] },
	{ key: "fund", deps: ["token", "vault"] },
	{ key: "held", deps: ["vault"] },
	{ key: "registry", deps: ["wallet"] },
];

const overlaps = (l: ReturnType<typeof layoutGraph>) => {
	const byLayer = Object.groupBy(l.nodes, (n) => n.layer);
	return Object.values(byLayer).some((ns) => {
		const xs = ns!.map((n) => n.x).sort((a, b) => a - b);
		return xs.some((x, i) => i > 0 && x - xs[i - 1]! < SIZES.nodeW + SIZES.gapX - 0.001);
	});
};

describe("layoutGraph", () => {
	test("layers follow what each unit reads; builtins aren't nodes", () => {
		const l = layoutGraph(example);
		expect(Object.fromEntries(l.nodes.map((n) => [n.key, n.layer]))).toEqual({ symbol: 0, token: 1, vault: 2, fund: 3, held: 3, registry: 0 });
		expect(l.edges.map((e) => `${e.from}→${e.to}`).sort()).toEqual(["symbol→token", "token→fund", "token→vault", "vault→fund", "vault→held"].sort());
		expect(overlaps(l)).toBe(false);
	});

	test("an edge that skips a layer goes around the unit in between", () => {
		const l = layoutGraph(example);
		const skip = l.edges.find((e) => e.from === "token" && e.to === "fund")!;
		expect(skip.points.length).toBe(4); // bottom of token, through vault's layer, top of fund
		const vault = l.nodes.find((n) => n.key === "vault")!;
		const [x] = skip.points[1]!;
		expect(x < vault.x || x > vault.x + SIZES.nodeW).toBe(true);
	});

	test("a linear plan is one column", () => {
		const l = layoutGraph([{ key: "a", deps: [] }, { key: "b", deps: ["a"] }, { key: "c", deps: ["b"] }]);
		expect(new Set(l.nodes.map((n) => n.x)).size).toBe(1);
		expect(l.width).toBe(SIZES.nodeW);
	});

	test("independent units share the top layer without overlapping", () => {
		const l = layoutGraph(["a", "b", "c", "d"].map((key) => ({ key, deps: [] })));
		expect(l.nodes.every((n) => n.layer === 0)).toBe(true);
		expect(overlaps(l)).toBe(false);
	});

	test("empty", () => {
		expect(layoutGraph([])).toEqual({ width: 0, height: 0, nodes: [], edges: [] });
	});
});

test("edgePath", () => {
	expect(edgePath([[0, 0], [10, 20]])).toBe("M0,0 C0,10 10,10 10,20");
	expect(edgePath([[5, 0], [5, 10]])).toBe("M5,0 L5,10");
});
