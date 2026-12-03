// Safe (multisig) senders: a plan simulated as a Safe is exported as a Transaction Builder batch
// instead of being signed in the browser. Once the Safe executes it, the next simulation finds
// the execution and the plan's transactions count as sent.

import type { Address, Hex, PublicClient } from "viem";
import { concat, encodePacked, getAddress, parseAbi, parseAbiItem, size } from "viem";
import type { JournalTx } from "./script/journal.ts";

export type SafeInfo = {
	version: string;
	threshold: number;
	owners: Address[];
	/** the Safe's next transaction nonce */
	nonce: number;
};

const SAFE_ABI = parseAbi([
	"function VERSION() view returns (string)",
	"function getThreshold() view returns (uint256)",
	"function getOwners() view returns (address[])",
	"function nonce() view returns (uint256)",
]);

const EXECUTION_SUCCESS = parseAbiItem("event ExecutionSuccess(bytes32 txHash, uint256 payment)");

/** The Safe at `address`, or undefined if it isn't one (an EOA, or another kind of contract). */
export async function safeInfo(client: PublicClient, address: Address): Promise<SafeInfo | undefined> {
	const code = await client.getCode({ address }).catch(() => undefined);
	if (!code || code === "0x") return;
	try {
		const read = <T>(functionName: "VERSION" | "getThreshold" | "getOwners" | "nonce") => client.readContract({ address, abi: SAFE_ABI, functionName }) as Promise<T>;
		const [version, threshold, owners, nonce] = await Promise.all([read<string>("VERSION"), read<bigint>("getThreshold"), read<readonly Address[]>("getOwners"), read<bigint>("nonce")]);
		if (!threshold || !owners.length) return;
		return { version, threshold: Number(threshold), owners: owners.map((o) => getAddress(o)), nonce: Number(nonce) };
	} catch {
		return;
	}
}

/** A Safe Transaction Builder file (what its "Load" accepts): raw calls, run in order as the Safe. */
export function transactionBuilderFile(o: { chainId: number; safe: Address; name: string; description: string; transactions: readonly JournalTx[] }) {
	return {
		version: "1.0",
		chainId: String(o.chainId),
		createdAt: Date.now(),
		meta: { name: o.name, description: o.description, createdFromSafeAddress: o.safe },
		transactions: o.transactions.map((t) => ({ to: t.to, value: BigInt(t.value || 0).toString(), data: t.data, contractMethod: null, contractInputsValues: null })),
	};
}

/**
 * The calls as MultiSend packs them (operation, to, value, data length, data), which is what a
 * Safe batch carries in its calldata whichever MultiSend version, nonce or gas settings it used.
 */
export function multiSendPayload(transactions: readonly JournalTx[]): Hex {
	return concat(transactions.map((t) => encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, t.to!, BigInt(t.value || 0), BigInt(size(t.data)), t.data])));
}

/** Whether a transaction's input carries the batch: the packed calls, or the one call itself. */
export function carriesBatch(input: Hex, transactions: readonly JournalTx[]): boolean {
	const hay = input.toLowerCase();
	if (transactions.length === 1) {
		const t = transactions[0]!;
		return hay.includes(t.data.slice(2).toLowerCase()) && hay.includes(t.to!.slice(2).toLowerCase());
	}
	return hay.includes(multiSendPayload(transactions).slice(2).toLowerCase());
}

/**
 * The transaction in which `safe` executed the batch, looking from `fromBlock` (when it was
 * exported): each ExecutionSuccess the Safe emitted, whose transaction carries the batch. Logs are
 * read in chunks, smaller when the RPC refuses a range.
 */
export async function findExecution(client: PublicClient, safe: Address, fromBlock: bigint, transactions: readonly JournalTx[]): Promise<{ hash: Hex; block: bigint } | undefined> {
	const latest = await client.getBlockNumber({ cacheTime: 0 });
	let span = 10_000n;
	let requests = 0;
	for (let from = fromBlock; from <= latest && requests < 200; ) {
		const to = from + span - 1n < latest ? from + span - 1n : latest;
		let logs;
		try {
			requests++;
			logs = await client.getLogs({ address: safe, event: EXECUTION_SUCCESS, fromBlock: from, toBlock: to });
		} catch (err) {
			if (span <= 500n) throw err;
			span /= 4n;
			continue;
		}
		for (const log of logs) {
			if (!log.transactionHash) continue;
			const tx = await client.getTransaction({ hash: log.transactionHash });
			if (carriesBatch(tx.input, transactions)) return { hash: log.transactionHash, block: tx.blockNumber! };
		}
		from = to + 1n;
	}
}
