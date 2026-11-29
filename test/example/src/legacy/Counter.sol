// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Same name as src/Counter.sol's Counter, in another folder: pick it by its full name,
/// "src/legacy/Counter.sol:Counter".
contract Counter {
    uint8 public count;

    function increment() external {
        count += 1;
    }
}
