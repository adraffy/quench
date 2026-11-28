import { expect, test } from "bun:test";
import type { Contract } from "../src/artifacts.ts";
import { dropStale } from "../src/artifacts.ts";

const MIN = 60_000;
const art = (file: string, version: string, mtime: number) =>
	({ fqn: "src/Token.sol:Token", id: "src/Token.sol:Token", artifactFile: file, mtime, compiler: { version } }) as unknown as Contract;

const solar = art("out/Token.sol/Token.json", "0.8.39+commit.a849fe3d.solar.0.3.1", 0);
const solc = art("out/src/Token.sol/Token.json", "0.8.38+commit.1835d247", 5 * MIN);

test("switched Solar → solc: the Solar leftovers are stale", () => {
	const { kept, stale } = dropStale([solar, solc], { solar: false });
	expect(kept).toEqual([solc]);
	expect(stale).toEqual([solar.artifactFile]);
});

test("configured for Solar: the solc artifacts are stale, even if newer", () => {
	const { kept, stale } = dropStale([solar, solc], { solar: true });
	expect(kept).toEqual([solar]);
	expect(stale).toEqual([solc.artifactFile]);
});

test("same compiler, older build left behind: newest wins", () => {
	const old = art("out/Token.sol/Token.json", "0.8.30+commit.x", 0);
	const { kept, stale } = dropStale([old, solc]);
	expect(kept).toEqual([solc]);
	expect(stale).toEqual([old.artifactFile]);
});

test("one build with two compiler versions keeps both", () => {
	const a = art("out/Token.sol/Token.0.8.20.json", "0.8.20+commit.x", 1000);
	const b = art("out/Token.sol/Token.0.8.30.json", "0.8.30+commit.y", 3000);
	const { kept, stale } = dropStale([a, b]);
	expect(kept).toEqual([a, b]);
	expect(stale).toEqual([]);
});
