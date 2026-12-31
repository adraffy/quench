// quench interfaces, find, sizes and pragmas, and the page's Selectors tab: what's in a build, by hash.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import { createPublicClient, http, keccak256, parseAbi, toBytes, toEventSelector, toFunctionSelector } from "viem";
import type { Contract } from "../src/artifacts.ts";
import { loadArtifacts } from "../src/artifacts.ts";
import { interfaceReader } from "../src/interfaces.ts";
import type { Project } from "../src/project.ts";
import { loadProject } from "../src/project.ts";
import { contractSizes, pragmaOf, pragmas } from "../src/reports.ts";
import type { SelectorEntry } from "../src/selectors.ts";
import { canonicalSignature, hashSignature, searchSelectors, selectorIndex, selectorsMarkdown, selectorsOf, wholeHex } from "../src/selectors.ts";
import { lookupSignatures } from "../src/signatures.ts";
import { EXAMPLE, startAnvil, startSignatureApi, tempProject } from "./helpers.ts";

const TRANSFER = toEventSelector("Transfer(address,address,uint256)");

/** Interfaces whose declarations are awkward to read, and what solc says their ids are. */
const SHAPES = `// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24 <0.9.0; // pragma solidity 0.4.0;
type Node is bytes32;
struct Point { uint x; int y; }
interface IBase { function base() external; function same(uint a) external; }
/// interface IFake { function nope() external; }
interface IShapes is IBase {
    enum Kind { A, B }
    struct Inner { Point[] points; address who; }
    event Seen(Kind indexed kind, Inner inner);
    error Bad(Kind kind);
    function f(uint) external; // } function g() external;
    function f(int a) external;
    function f(IBase a) external;
    function f(Node a) external returns (uint);
    function f(Kind a) external;
    function f(Point calldata a) external;
    function f(IShapes.Inner[] calldata a, address payable b) external payable;
    function f(uint[2][] calldata a, Kind[3] calldata /* { */ b) external view returns (Inner memory);
    function hook(function (uint) external returns (bool) cb, bytes calldata data) external;
    function same(uint a) external override;
}
interface IOnlyInherits is IBase {}
library Boxes {
    struct Box { uint256 n; }
    function open(Box storage b) external { b.n = 1; }
}
contract Ids {
    function ids() external pure returns (bytes4, bytes4, bytes4) {
        return (type(IBase).interfaceId, type(IShapes).interfaceId, type(IOnlyInherits).interfaceId);
    }
}
`;

let dir: ReturnType<typeof tempProject>;
let project: Project;
let contracts: Contract[];
let index: SelectorEntry[];
const named = (name: string) => index.find((e) => e.kind === "interface" && e.name === name)!;

beforeAll(async () => {
	dir = tempProject(EXAMPLE);
	writeFileSync(join(dir.dir, "src", "Shapes.sol"), SHAPES);
	project = await loadProject(dir.dir);
	contracts = loadArtifacts(project);
	index = selectorIndex(contracts, interfaceReader(project.root));
}, 60_000);
afterAll(() => dir?.cleanup());

describe("the index", () => {
	test("interface ids are solc's", async () => {
		const anvil = await startAnvil();
		try {
			const client = createPublicClient({ transport: http(anvil.url) });
			const ids = contracts.find((c) => c.name === "Ids")!;
			const address = "0x00000000000000000000000000000000000001d5";
			await client.request({ method: "anvil_setCode", params: [address, ids.deployedBytecode] } as never);
			const [base, shapes, none] = await client.readContract({ address, abi: parseAbi(["function ids() view returns (bytes4, bytes4, bytes4)"]), functionName: "ids" });
			expect([named("IBase").hex!, named("IShapes").hex!]).toEqual([base, shapes]);
			// nothing of its own: solc says zero, which isn't an id
			expect(none).toBe("0x00000000");
			expect(named("IOnlyInherits")).toMatchObject({ note: "declares no functions of its own", functions: [{ inherited: true }, { inherited: true }] });
			expect(named("IOnlyInherits").hex).toBeUndefined();
		} finally {
			anvil.stop();
		}
	}, 30_000);

	test("an interface: its functions, and who has them all", () => {
		expect(named("IERC20")).toMatchObject({ hex: "0x36372b07", path: "src/interfaces/IERC20.sol", contracts: ["src/Token.sol:Token"] });
		expect(named("IShapes").functions!.filter((f) => f.inherited).map((f) => f.signature)).toEqual(["base()"]);
		expect(index.some((e) => e.name === "IFake")).toBe(false);
	});

	test("functions, events and errors, once each, with every contract that has them", () => {
		const transfer = index.filter((e) => e.signature === "transfer(address,uint256)");
		expect(transfer).toEqual([{ kind: "function", hex: "0xa9059cbb", name: "transfer", signature: "transfer(address,uint256)", contracts: ["src/Token.sol:Token", "src/interfaces/IERC20.sol:IERC20"] }]);
		expect(index.find((e) => e.name === "Bad")).toMatchObject({ kind: "error", hex: toFunctionSelector("Bad(uint8)"), signature: "Bad(uint8)" });
		expect(index.find((e) => e.name === "Seen")).toMatchObject({ kind: "event", hex: toEventSelector("Seen(uint8,((uint256,int256)[],address))") });
		// quench's own proxies aren't the project's
		expect(index.some((e) => e.contracts.some((id) => /OwnableProxy/.test(id)))).toBe(false);
	});

	test("a library's function by the signature solc hashes", () => {
		expect(index.find((e) => e.name === "open")).toMatchObject({ signature: "open(Boxes.Box storage)", hex: keccak256(toBytes("open(Boxes.Box storage)")).slice(0, 10) });
	});

	test("edited since the build: no id rather than a wrong one", () => {
		appendFileSync(join(dir.dir, "src", "Shapes.sol"), "// edited\n");
		try {
			const again = selectorIndex(contracts, interfaceReader(project.root));
			expect(again.find((e) => e.name === "IShapes")).toMatchObject({ note: "edited since the build" });
			expect(again.find((e) => e.name === "IShapes")!.hex).toBeUndefined();
			expect(again.find((e) => e.name === "IERC20")!.hex).toBe("0x36372b07");
		} finally {
			writeFileSync(join(dir.dir, "src", "Shapes.sol"), SHAPES);
		}
	});
});

describe("searching", () => {
	const find = (q: string) => searchSelectors(index, q).map((e) => `${e.kind} ${e.signature}`);

	test("by hex: a selector, its start, a topic, calldata", () => {
		expect(find("0xa9059cbb")).toEqual(["function transfer(address,uint256)"]);
		expect(find("0xA9059C")).toEqual(["function transfer(address,uint256)"]);
		expect(find(TRANSFER)).toEqual(["event Transfer(address,address,uint256)"]);
		expect(find(TRANSFER.slice(0, 20))).toEqual(["event Transfer(address,address,uint256)"]);
		expect(find(`0xa9059cbb${"00".repeat(64)}`)).toEqual(["function transfer(address,uint256)"]);
		expect(find("0x36372b07")).toEqual(["interface IERC20"]);
	});

	test("by name in any case, exact ones first; by signature as anyone writes it", () => {
		expect(find("ierc20")).toEqual(["interface IERC20"]);
		expect(find("TRANSFER").slice(0, 2)).toEqual(["function transfer(address,uint256)", "event Transfer(address,address,uint256)"]);
		expect(find("transfer( address to, uint amount )")).toEqual(["function transfer(address,uint256)"]);
		expect(find("transfer(addr")).toContain("function transfer(address,uint256)");
		expect(find("nothing like this")).toEqual([]);
	});

	test("hashing a signature that isn't in the build", () => {
		expect(canonicalSignature("function f((address a, uint b)[] xs, int[2] y) external returns (bool)")).toBe("f((address,uint256)[],int256[2])");
		expect(hashSignature("resolve(bytes name, bytes data)")).toMatchObject({ signature: "resolve(bytes,bytes)", selector: "0x9061b923" });
		// a contract's type isn't what's hashed
		expect(["f(IERC20 token)", "f(", "f", "0x1234", "f(uint256"].map(hashSignature)).toEqual([undefined, undefined, undefined, undefined, undefined]);
	});

	test("what can be looked up", () => {
		expect([wholeHex("0xA9059CBB"), wholeHex(TRANSFER), wholeHex(`0xa9059cbb${"0".repeat(64)}`), wholeHex("0xa905"), wholeHex(`0xa9059cbb00`), wholeHex("transfer")]).toEqual(["0xa9059cbb", TRANSFER, "0xa9059cbb", undefined, undefined, undefined]);
	});
});

describe("online", () => {
	test("real signatures only: not the junk ones, nor any that hash to something else", async () => {
		const api = startSignatureApi();
		try {
			expect(await lookupSignatures("0x9061b923")).toEqual({ signatures: ["resolve(bytes,bytes)"], source: "Sourcify" });
			expect((await lookupSignatures(TRANSFER)).signatures).toEqual(["Transfer(address,address,uint256)"]);
			expect((await lookupSignatures("0xdeadbee1")).signatures).toEqual([]);
			await lookupSignatures("0x9061b923");
			expect(api.requests).toHaveLength(3); // a known one isn't asked again
			await expect(lookupSignatures("0x500500aa")).rejects.toThrow("Sourcify: HTTP 500");
			await expect(lookupSignatures("0x12&x=1" as Hex)).rejects.toThrow("not a selector or a topic");
		} finally {
			api.stop();
		}
	});
});

describe("reports", () => {
	test("sizes: the project's contracts, biggest first", () => {
		const rows = contractSizes(contracts);
		expect(rows[0]).toMatchObject({ name: "Token", over: false });
		expect(rows.map((r) => r.code)).toEqual(rows.map((r) => r.code).sort((a, b) => b - a));
		expect(rows.every((r) => r.code + r.left === 24_576)).toBe(true);
		expect(rows.find((r) => r.name === "Stats")).toMatchObject({ library: true });
		expect(rows.some((r) => r.name === "Rejector")).toBe(false);
		expect(contractSizes(contracts, { all: true }).some((r) => r.name === "Rejector")).toBe(true);
		const big = { ...contracts.find((c) => c.name === "Token")!, deployedBytecode: `0x${"00".repeat(24_577)}` as Hex };
		expect(contractSizes([big])[0]).toMatchObject({ left: -1, over: true });
	});

	test("pragmas: as written, not one in a comment; files with none, and ones the build skipped", () => {
		expect([pragmaOf(SHAPES), pragmaOf("// pragma solidity 0.8.1;\npragma  solidity\n ^0.8.0 ;"), pragmaOf("pragma abicoder v2;")]).toEqual([">=0.8.24 <0.9.0", "^0.8.0", undefined]);
		mkdirSync(join(dir.dir, "script"), { recursive: true });
		writeFileSync(join(dir.dir, "script", "New.s.sol"), "contract New {}");
		const rows = pragmas(project, contracts);
		expect(rows[0]).toEqual({ path: "script/New.s.sol", pragma: undefined, solc: [] });
		expect(rows.find((r) => r.path === "src/Shapes.sol")).toMatchObject({ pragma: ">=0.8.24 <0.9.0", solc: [expect.stringMatching(/^0\.8\.\d+$/)] });
	});
});

describe("commands", () => {
	const cli = async (args: string[], { cwd = dir.dir, env = {} }: { cwd?: string; env?: Record<string, string> } = {}) => {
		const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), ...args], { cwd, env: { ...process.env, NO_COLOR: "1", ...env }, stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
		return { out, err, code };
	};

	test("quench interfaces", async () => {
		const { out, code } = await cli(["interfaces", "--no-build", "--json"]);
		expect(code).toBe(0);
		expect(JSON.parse(out)).toContainEqual(expect.objectContaining({ interfaceId: "0x36372b07", name: "IERC20", file: "src/interfaces/IERC20.sol" }));
		expect((await cli(["interfaces", "--no-build"])).out).toMatch(/^  0x36372b07\s+IERC20\s+src\/interfaces\/IERC20\.sol · functions in Token$/m);
	}, 30_000);

	test("quench find: here, hashed, and online only when asked", async () => {
		const api = startSignatureApi();
		try {
			const env = { QUENCH_SIGNATURES_API: api.url };
			const here = await cli(["find", "0xa9059cbb", "ierc20", "--no-build"], { env });
			expect(here.code).toBe(0);
			expect(here.out).toMatch(/function\s+0xa9059cbb\s+transfer\(address,uint256\)\s+Token, IERC20/);
			const missing = await cli(["find", "0x9061b923", "--no-build"], { env });
			expect(missing.code).toBe(1);
			expect(missing.out).toContain("not in this build — --online looks it up");
			expect(api.requests).toHaveLength(0);
			const online = await cli(["find", "0x9061b923", "--no-build", "--online"], { env });
			expect(online.code).toBe(0);
			expect(online.out).toMatch(/function or error\s+0x9061b923\s+resolve\(bytes,bytes\)\s+not in this build; from Sourcify/);
			// outside a project there's still hashing and the database
			const outside = mkdtempSync(join(tmpdir(), "quench-nowhere-"));
			expect((await cli(["find", "resolve(bytes,bytes)"], { cwd: outside, env })).out).toContain("0x9061b923");
			expect(JSON.parse((await cli(["find", "0x9061b923", "--online", "--json"], { cwd: outside, env })).out)).toEqual([{ query: "0x9061b923", matches: [], online: { signatures: ["resolve(bytes,bytes)"], source: "Sourcify" } }]);
			expect((await cli(["find"], { cwd: outside })).err).toContain("usage: quench find");
		} finally {
			api.stop();
		}
	}, 60_000);

	test("as Markdown: a table for each kind, titled when there are several", () => {
		const text = selectorsMarkdown(searchSelectors(index, "transfer"));
		expect(text).toContain("## Functions\n\n| Function | Selector | Contracts |\n| --- | --- | --- |\n");
		expect(text).toMatch(/\| `transfer\(address,uint256\)` \| `0xa9059cbb` \| Token, IERC20 \|\n/);
		expect(text).toContain(`## Events\n\n| Event | Topic | Contracts |\n| --- | --- | --- |\n| \`Transfer(address,address,uint256)\` | \`${TRANSFER}\` |`);
		expect(selectorsMarkdown(index.filter((e) => e.name === "IERC20" && e.kind === "interface"))).toStartWith("| Interface | ERC-165 id | File |");
		expect(selectorsMarkdown(index.filter((e) => e.name === "IOnlyInherits" && e.kind === "interface"))).toContain("| `IOnlyInherits` | none |");
	});

	test("one contract's: with the interfaces it implements, and no list of contracts", () => {
		const id = index.find((e) => e.signature === "transfer(address,uint256)")!.contracts.find((c) => c.endsWith("Token.sol:Token"))!;
		const rows = selectorsOf(index, id);
		expect(rows.find((e) => e.kind === "interface")).toEqual({ kind: "interface", hex: "0x36372b07", name: "IERC20", signature: "IERC20", path: "src/interfaces/IERC20.sol" });
		expect(rows).toContainEqual({ kind: "event", hex: TRANSFER, name: "Transfer", signature: "Transfer(address,address,uint256)" });
		expect(rows.filter((e) => e.kind !== "interface").map((e) => e.signature).sort()).toEqual(index.filter((e) => e.kind !== "interface" && e.contracts.includes(id)).map((e) => e.signature).sort());
		expect(rows.length).toBeLessThan(index.length);
	});

	test("quench sizes and pragmas", async () => {
		const sizes = await cli(["sizes", "--no-build", "--strict"]);
		expect(sizes.code).toBe(0);
		expect(sizes.out).toMatch(/Token\s+1\d{3}\s+23\d{3}\s+6%/);
		expect(JSON.parse((await cli(["sizes", "--no-build", "--json"])).out)[0].name).toBe("Token");
		expect((await cli(["pragmas", "--no-build"])).out).toMatch(/\^0\.8\.24\s+0\.8\.\d+\s+src\/Token\.sol/);
	}, 30_000);
});
