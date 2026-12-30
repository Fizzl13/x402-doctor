// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.39;

import {AgentVault} from "./AgentVault.sol";
import {MLDSA65} from "./MLDSA65.sol";

/// Makes vaults: small proxies (EIP-1167) that all use one AgentVault's code, which nobody can change. The owner's ML-DSA-65 key signs the
/// vault it wants, so a vault never starts with a key that nobody has, and anyone may send the transaction.
contract AgentVaultFactory {
    address public immutable code;

    event VaultCreated(address indexed vault, bytes32 indexed ownerKeyHash, address indexed agent);

    error BadSignature();
    error CreateFailed();

    constructor() {
        code = address(new AgentVault());
    }

    function createMessage(bytes32 ownerKeyHash, AgentVault.Rules calldata rules, bytes32 salt) public view returns (bytes memory) {
        return bytes.concat("fizzl-agent-vault-create/1:", keccak256(abi.encode(block.chainid, address(this), ownerKeyHash, rules, salt)));
    }

    /// The address depends on the key, the rules and the salt: the same call by somebody else gives the same vault.
    function vaultOf(bytes32 ownerKeyHash, AgentVault.Rules calldata rules, bytes32 salt) public view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), keccak256(abi.encode(ownerKeyHash, rules, salt)), keccak256(_proxy()))))));
    }

    function create(AgentVault.Rules calldata rules, bytes32 salt, bytes calldata publicKey, bytes calldata signature) external returns (address vault) {
        bytes32 ownerKeyHash = keccak256(publicKey);
        if (!MLDSA65.verify(publicKey, signature, createMessage(ownerKeyHash, rules, salt))) revert BadSignature();
        bytes memory proxy = _proxy();
        bytes32 where = keccak256(abi.encode(ownerKeyHash, rules, salt));
        assembly ("memory-safe") {
            vault := create2(0, add(proxy, 32), mload(proxy), where)
        }
        if (vault == address(0)) revert CreateFailed(); // it is there already
        AgentVault(vault).setup(ownerKeyHash, rules);
        emit VaultCreated(vault, ownerKeyHash, rules.agent);
    }

    function _proxy() private view returns (bytes memory) {
        return abi.encodePacked(hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", code, hex"5af43d82803e903d91602b57fd5bf3");
    }
}
