// Decoding the events a plan's transaction emitted: with the emitter's ABI when quench knows the
// contract, else any event in the build with the same signature; what can't be decoded keeps its topic.

import { describe, expect, test } from "bun:test";
import type { Abi, Address, Hex } from "viem";
import { encodeAbiParameters, encodeEventTopics, parseAbi } from "viem";
import type { Contract } from "../src/artifacts.ts";
import { EVENTS_KEPT, EventDecoder } from "../src/script/events.ts";

const TOKEN: Address = "0x1111111111111111111111111111111111111111";
const OTHER: Address = "0x2222222222222222222222222222222222222222";
const ALICE: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

const erc20 = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
const erc721 = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"]);
const named = parseAbi(["event Named(string label, (uint8 a, bool b) pair)"]);

const transfer = (address: Address, value: bigint) => ({
	address,
	topics: encodeEventTopics({ abi: erc20, eventName: "Transfer", args: { from: ALICE, to: TOKEN } }) as Hex[],
	data: encodeAbiParameters([{ type: "uint256" }], [value]),
});

const project = (...abis: Abi[]) => abis.map((abi) => ({ abi }) as Contract);

describe("events", () => {
	test("the emitter's own ABI, by name, with its arguments' names and types", () => {
		const d = new EventDecoder([]);
		d.know(TOKEN, erc20, "Token");
		const { events, more } = d.decode([transfer(TOKEN.toLowerCase() as Address, 5n)]);
		expect(more).toBe(0);
		expect(events).toEqual([{
			address: TOKEN,
			contract: "Token",
			name: "Transfer",
			signature: "Transfer(address,address,uint256)",
			args: [ALICE, TOKEN, "5"],
			params: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }],
		}]);
	});

	test("an unknown emitter: the build's event with that signature and indexing; a struct keeps its fields", () => {
		const d = new EventDecoder(project(erc721, erc20, named));
		// ERC-721's Transfer has the same selector but three indexed topics, so it doesn't decode this log
		expect(d.decode([transfer(OTHER, 7n)]).events[0]).toMatchObject({ address: OTHER, name: "Transfer", args: [ALICE, TOKEN, "7"] });
		expect(d.decode([transfer(OTHER, 7n)]).events[0]!.contract).toBeUndefined();
		const log = { address: OTHER, topics: encodeEventTopics({ abi: named, eventName: "Named" }) as Hex[], data: encodeAbiParameters(named[0].inputs, ["x", { a: 1, b: true }]) };
		expect(d.decode([log]).events[0]).toMatchObject({ name: "Named", args: ["x", { a: 1, b: true }], params: [{ name: "label", type: "string" }, { name: "pair", type: "tuple", components: [{ name: "a", type: "uint8" }, { name: "b", type: "bool" }] }] });
	});

	test("no ABI for it: the topic; anonymous: just the address", () => {
		const d = new EventDecoder([]);
		const topic = `0x${"ab".repeat(32)}` as Hex;
		expect(d.decode([{ address: OTHER, topics: [topic], data: "0x" }]).events).toEqual([{ address: OTHER, topic }]);
		expect(d.decode([{ address: OTHER, topics: [], data: "0x" }]).events).toEqual([{ address: OTHER }]);
	});

	test(`at most ${EVENTS_KEPT} per transaction, and how many more`, () => {
		const d = new EventDecoder(project(erc20));
		const { events, more } = d.decode(Array.from({ length: EVENTS_KEPT + 3 }, (_, i) => transfer(OTHER, BigInt(i))));
		expect(events.length).toBe(EVENTS_KEPT);
		expect(more).toBe(3);
	});
});
