// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.39;

/// Stand-ins for the tests of VaultBadge. A wallet that is a contract: 1 says yes to every signature, 0 no, 2 yes with too many words, and 3 a refusal with the word for yes in it.
contract Smart {
    uint256 private immutable _says;
    constructor(uint256 says) { _says = says; }
    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        if (_says == 2) assembly { mstore(0, shl(224, 0x1626ba7e)) return(0, 64) }
        if (_says == 3) assembly { mstore(0, shl(224, 0x1626ba7e)) revert(0, 32) }
        return _says == 1 ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

/// Says that somebody's key is its owner, as anybody can.
contract FakeVault {
    bytes32 public immutable ownerKeyHash;
    constructor(bytes32 hash) { ownerKeyHash = hash; }
}
