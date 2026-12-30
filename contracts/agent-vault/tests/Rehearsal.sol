// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.39;

/// For scripts/on-x-layer.mjs only, never deployed: makes contracts and calls them, all inside one eth_call.
contract Rehearsal {
    struct Step { address to; bytes data; }
    struct Result { bool ok; bytes out; uint256 gas; }

    function run(bytes[] calldata codes, Step[] calldata steps) external returns (address[] memory made, Result[] memory results) {
        made = new address[](codes.length);
        for (uint256 i; i < codes.length; ++i) {
            bytes memory code = codes[i];
            address a;
            assembly ("memory-safe") { a := create(0, add(code, 32), mload(code)) }
            made[i] = a;
        }
        results = new Result[](steps.length);
        for (uint256 i; i < steps.length; ++i) {
            uint256 before = gasleft();
            (results[i].ok, results[i].out) = steps[i].to.call(steps[i].data);
            results[i].gas = before - gasleft();
        }
    }
}
