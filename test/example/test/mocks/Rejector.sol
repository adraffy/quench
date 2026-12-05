// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A test helper that refuses ether. Make it a Splitter payee to see release() revert.
contract Rejector {
    error Rejected();

    receive() external payable {
        revert Rejected();
    }
}
