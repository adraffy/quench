// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Two contracts in one file: a counter, and a factory that makes them.
contract Counter {
    uint256 public count;

    constructor(uint256 start) {
        count = start;
    }

    function increment() external {
        count += 1;
    }
}

contract CounterFactory {
    Counter[] public counters;

    event Created(Counter counter, uint256 start);

    function create(uint256 start) external returns (Counter c) {
        c = new Counter(start);
        counters.push(c);
        emit Created(c, start);
    }
}
