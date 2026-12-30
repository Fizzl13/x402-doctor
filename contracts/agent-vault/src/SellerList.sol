// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.39;

import {MLDSA65} from "./MLDSA65.sol";

/// A list of payout addresses, as one Merkle root, that only an ML-DSA-65 key can change. Whoever sends the transaction has no
/// say: the signature decides. Fizzl's list holds the x402 sellers on X Layer that keep passing the daily test of x402 Doctor.
///
/// Leaf: sha256(0x00 || address). Node: sha256(0x01 || lower || higher).
/// Signed: "agent-os-pq-attestation-v1:" || lower-case hex of the digest below, the form of all of Fizzl's ML-DSA-65 signatures. The list has a key of its own.
contract SellerList {
    bytes32 public keyHash; // keccak256 of the ML-DSA-65 public key
    bytes32 public root; // 0 = no list, or paused: nobody is on it
    uint32 public total;
    uint32 public scanDay; // the UTC day (days since 1970) the sellers were tested
    uint64 public sequence;

    event Published(uint64 indexed sequence, bytes32 root, uint32 total, uint32 scanDay);
    event KeyChanged(bytes32 keyHash);

    error BadSignature();
    error BadSequence();
    error BadDay();
    error BadList();

    constructor(bytes32 keyHash_) {
        keyHash = keyHash_;
        emit KeyChanged(keyHash_);
    }

    function listDigest(uint64 sequence_, bytes32 root_, uint32 total_, uint32 scanDay_) public view returns (bytes32) {
        return sha256(abi.encode("fizzl-seller-list/evm-1", block.chainid, address(this), sequence_, root_, total_, scanDay_));
    }

    function keyDigest(uint64 sequence_, bytes32 newKeyHash) public view returns (bytes32) {
        return sha256(abi.encode("fizzl-seller-list-key/evm-1", block.chainid, address(this), sequence_, newKeyHash));
    }

    /// A new list: the next number, tested today or earlier, and never of a day before the one it replaces. Root 0 pauses the list.
    function publish(uint64 sequence_, bytes32 root_, uint32 total_, uint32 scanDay_, bytes calldata publicKey, bytes calldata signature) external {
        if (sequence_ != sequence + 1) revert BadSequence();
        if (scanDay_ < scanDay || scanDay_ > block.timestamp / 1 days) revert BadDay();
        if ((root_ == 0) != (total_ == 0)) revert BadList();
        _check(listDigest(sequence_, root_, total_, scanDay_), publicKey, signature);
        (sequence, root, total, scanDay) = (sequence_, root_, total_, scanDay_);
        emit Published(sequence_, root_, total_, scanDay_);
    }

    /// Another key takes over (whoever has the key can do this too, and nobody can undo it): signed by the old one, and by the new one to show that it exists. Takes a number too.
    function changeKey(uint64 sequence_, bytes calldata publicKey, bytes calldata signature, bytes calldata newPublicKey, bytes calldata newSignature) external {
        if (sequence_ != sequence + 1) revert BadSequence();
        bytes32 next = keccak256(newPublicKey);
        bytes32 digest = keyDigest(sequence_, next);
        _check(digest, publicKey, signature);
        if (!MLDSA65.verify(newPublicKey, newSignature, _message(digest))) revert BadSignature();
        (sequence, keyHash) = (sequence_, next);
        emit KeyChanged(next);
    }

    /// Is this address on the list now (on root 0 nothing is), on tests of at most maxAge seconds ago (counted from the start of the day of the tests)?
    function listed(address seller, uint256 maxAge, bytes32[] calldata proof) external view returns (bool) {
        if (block.timestamp > uint256(scanDay) * 1 days + maxAge) return false;
        bytes32 h = sha256(abi.encodePacked(bytes1(0x00), seller));
        for (uint256 i; i < proof.length; ++i) {
            bytes32 p = proof[i];
            h = h < p ? sha256(abi.encodePacked(bytes1(0x01), h, p)) : sha256(abi.encodePacked(bytes1(0x01), p, h));
        }
        return h == root;
    }

    function _check(bytes32 digest, bytes calldata publicKey, bytes calldata signature) private view {
        if (keccak256(publicKey) != keyHash || !MLDSA65.verify(publicKey, signature, _message(digest))) revert BadSignature();
    }

    function _message(bytes32 digest) private pure returns (bytes memory) {
        bytes16 alphabet = "0123456789abcdef";
        bytes memory hexed = new bytes(64);
        for (uint256 i; i < 32; ++i) {
            hexed[2 * i] = alphabet[uint8(digest[i]) >> 4];
            hexed[2 * i + 1] = alphabet[uint8(digest[i]) & 15];
        }
        return bytes.concat("agent-os-pq-attestation-v1:", hexed);
    }
}
