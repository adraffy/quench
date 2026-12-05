// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title ERC-1967 proxy
/// @notice Delegates every call to the implementation whose address is in the ERC-1967 slot, so
/// explorers and tools see it as a proxy. Bundled with quench (https://github.com/adraffy/quench)
/// for projects whose build has no ERC1967Proxy; its constructor matches OpenZeppelin's.
/// @dev Upgrades are the implementation's job (UUPS): it writes a new address to the slot.
contract ERC1967Proxy {
    /// @dev bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1)
    bytes32 internal constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    /// @notice The implementation was set (ERC-1967).
    event Upgraded(address indexed implementation);

    /// @notice `implementation` has no code.
    error NotAContract(address implementation);

    /// @param implementation The contract every call is delegated to.
    /// @param data A call to make on the implementation at once, usually its initializer; empty for none.
    constructor(address implementation, bytes memory data) payable {
        if (implementation.code.length == 0) revert NotAContract(implementation);
        assembly {
            sstore(IMPLEMENTATION_SLOT, implementation)
        }
        emit Upgraded(implementation);
        if (data.length > 0) {
            (bool ok, bytes memory ret) = implementation.delegatecall(data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }

    fallback() external payable {
        assembly {
            let impl := sload(IMPLEMENTATION_SLOT)
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}
