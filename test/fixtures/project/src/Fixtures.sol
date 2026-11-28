// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IA {
    function x() external view returns (uint256);
}

abstract contract Base {
    uint256 public immutable y;
    constructor(uint256 _y) {
        y = _y;
    }
}

contract A is IA {
    function x() external pure returns (uint256) {
        return 1;
    }
}

contract B is Base {
    enum Kind {
        One,
        Two
    }

    struct Cfg {
        address a;
        uint96 b;
        bytes32[] c;
    }

    IA public a;
    Kind public kind;
    string public name;

    constructor(IA _a, uint256 _y, Kind k, Cfg memory cfg, address[2] memory pair) payable Base(_y) {
        a = _a;
        kind = k;
        cfg;
        pair;
    }

    function setName(string calldata n) external {
        name = n;
    }
}

contract Owned {
    address public owner;
    constructor() {
        owner = msg.sender;
    }
}

contract Reverter {
    error Nope(uint256 code);
    constructor(uint256 code) {
        if (code != 0) revert Nope(code);
    }
}
