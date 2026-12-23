// What a record says about how it was deployed: its constructor arguments by name, and the call a
// proxy made. A proxy's record has its implementation's ABI, so the proxy's constructor comes from
// the build (or quench's bundled proxies).

import type { Abi, AbiFunction, AbiParameter, Hex } from "viem";
import { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, isHex, parseAbiItem, size, slice, toFunctionSelector, toFunctionSignature } from "viem";
import type { Contract } from "./artifacts.ts";
import { bundledProxy } from "./proxy.ts";
import type { EventParam } from "./script/events.ts";
import { paramsOf } from "./script/events.ts";
import type { StoredDeployment } from "./store.ts";
import type { Enums } from "./values.ts";

/** Arguments as recorded; `params` (their names and types) is absent when nothing says what they are. */
export type RecordedArgs = { params?: EventParam[]; args: unknown[]; encoded: Hex };

export type DeploymentDetails = {
	/** absent when nobody knows what the constructor was given (an import) */
	ctor?: RecordedArgs;
	/** a proxy's call on deploying; without `signature` when the function isn't known, and absent when it called nothing */
	initializer?: RecordedArgs & { signature?: string };
	/** wei sent to the constructor */
	value?: string;
	salt?: Hex;
};

export function deploymentDetails(r: StoredDeployment, contracts: readonly Contract[]): DeploymentDetails {
	const ctor = r.argsEncoded === undefined ? undefined : r.proxy ? proxyCtor(r, contracts) : decoded([ctorInputs(r.abi)], r.argsEncoded, r.args, r.enums);
	return { ctor, initializer: r.proxy && ctor && initializerCall(r, ctor.args.at(-1)), value: r.value && r.value !== "0" ? r.value : undefined, salt: r.salt };
}

const ctorInputs = (abi: Abi) => abi.find((x) => x.type === "constructor")?.inputs ?? [];

/** `encoded` by the first of `candidates` it's an encoding of, else the values the record lists. */
function decoded(candidates: (readonly AbiParameter[])[], encoded: Hex, args: unknown[], enums?: Enums): RecordedArgs {
	for (const inputs of candidates) {
		const values = decodeExactly(inputs, encoded);
		if (values) return { params: paramsOf(inputs, enums), args: values, encoded };
	}
	return { args, encoded };
}

function decodeExactly(inputs: readonly AbiParameter[], encoded: Hex): unknown[] | undefined {
	if (!inputs.length) return encoded === "0x" ? [] : undefined;
	try {
		const values = decodeAbiParameters(inputs, encoded) as unknown[];
		return encodeAbiParameters(inputs, values) === encoded.toLowerCase() ? [...values] : undefined;
	} catch {
		return undefined;
	}
}

function proxyCtor(r: StoredDeployment, contracts: readonly Contract[]): RecordedArgs {
	const own = [...contracts.filter((c) => c.fqn === r.artifact), bundledProxy(r.proxy!.kind)];
	return decoded(own.map((c) => ctorInputs(c.abi)), r.argsEncoded!, r.args);
}

/** The call in a proxy's last constructor argument, by the recorded signature or the implementation's ABI. */
function initializerCall(r: StoredDeployment, data: unknown): DeploymentDetails["initializer"] {
	if (!isHex(data) || size(data) < 4) return undefined;
	const selector = slice(data, 0, 4);
	const fn = [...r.abi, ...signatureItem(r.proxy!.initializer)].find((x): x is AbiFunction => x.type === "function" && toFunctionSelector(x) === selector);
	if (fn) {
		try {
			const { args } = decodeFunctionData({ abi: [fn], data });
			// after an upgrade the record's enums are the new implementation's: their names may have changed
			return { signature: toFunctionSignature(fn), params: paramsOf(fn.inputs, r.upgrades?.length ? undefined : r.enums), args: [...((args ?? []) as readonly unknown[])], encoded: data };
		} catch {}
	}
	return { args: [], encoded: data };
}

/** An upgrade can drop the initializer from the ABI; its signature is recorded, without names. */
function signatureItem(signature: string | undefined): AbiFunction[] {
	if (!signature) return [];
	try {
		return [parseAbiItem(`function ${signature}`) as unknown as AbiFunction];
	} catch {
		return [];
	}
}
