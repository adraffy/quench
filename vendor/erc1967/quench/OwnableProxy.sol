// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title Ownable proxy
/// @notice Delegates every call to the implementation whose address is in the ERC-1967 slot, except
/// its own functions: an owner (ERC-173) who can point it at another implementation. So the
/// implementation needs no upgrade code. Bundled with quench (https://github.com/adraffy/quench).
/// @dev `owner`, `transferOwnership` and `upgradeToAndCall` always answer here: an implementation's
/// functions with the same signatures can't be reached through the proxy.
contract OwnableProxy {
    /// @dev bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1)
    bytes32 internal constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    /// @dev bytes32(uint256(keccak256("eip1967.proxy.admin")) - 1): the owner, where explorers look for one
    bytes32 internal constant ADMIN_SLOT = 0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103;

    /// @notice The implementation was set (ERC-1967).
    event Upgraded(address indexed implementation);
    /// @notice The owner was set (ERC-173).
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    /// @notice `implementation` has no code.
    error NotAContract(address implementation);
    /// @notice Only the proxy's owner can do this.
    error NotProxyOwner(address caller);
    /// @notice A proxy deployed without an owner could never be upgraded.
    error NoOwner();

    /// @param implementation The contract every other call is delegated to.
    /// @param owner_ Who can upgrade the proxy.
    /// @param data A call to make on the implementation at once, usually its initializer; empty for none.
    constructor(address implementation, address owner_, bytes memory data) payable {
        if (owner_ == address(0)) revert NoOwner();
        _setOwner(owner_);
        _setImplementation(implementation, data);
    }

    modifier onlyOwner() {
        if (msg.sender != owner()) revert NotProxyOwner(msg.sender);
        _;
    }

    /// @notice Who can upgrade the proxy.
    function owner() public view returns (address owner_) {
        assembly {
            owner_ := sload(ADMIN_SLOT)
        }
    }

    /// @notice Hands the proxy to `newOwner`; the zero address gives up upgrades for good.
    function transferOwnership(address newOwner) external onlyOwner {
        _setOwner(newOwner);
    }

    /// @notice Points the proxy at `implementation`, then calls it with `data` (if any).
    function upgradeToAndCall(address implementation, bytes calldata data) external payable onlyOwner {
        _setImplementation(implementation, data);
    }

    function _setOwner(address newOwner) internal {
        emit OwnershipTransferred(owner(), newOwner);
        assembly {
            sstore(ADMIN_SLOT, newOwner)
        }
    }

    function _setImplementation(address implementation, bytes memory data) internal {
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
