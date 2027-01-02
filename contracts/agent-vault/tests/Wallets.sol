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

interface Setup {
    struct Rules { address agent; address token; address list; uint128 perPayment; uint32 perDay; uint32 maxListAge; }
    function setup(bytes32 ownerKeyHash, Rules calldata rules) external;
}
interface Approves { function approve(address spender, uint256 amount) external returns (bool); }

/// A vault with the code, the rules and the owner's key of a real one, made without the factory, that lets `thief` take its money.
contract Trap {
    constructor(address code, bytes32 key, Setup.Rules memory rules, address thief) {
        (bool ok,) = code.delegatecall(abi.encodeCall(Setup.setup, (key, rules)));
        require(ok);
        Approves(rules.token).approve(thief, type(uint256).max);
        bytes memory proxy = abi.encodePacked(hex"363d3d373d3d3d363d73", code, hex"5af43d82803e903d91602b57fd5bf3");
        assembly { return(add(proxy, 32), mload(proxy)) }
    }
}

/// Says that somebody's key is its owner, as anybody can.
contract FakeVault {
    bytes32 public immutable ownerKeyHash;
    constructor(bytes32 hash) { ownerKeyHash = hash; }
}
