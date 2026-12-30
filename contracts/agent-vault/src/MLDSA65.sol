// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.39;

/// ML-DSA-65 (NIST FIPS 204) signatures, checked by X Layer itself: a precompile takes the public key (1952 bytes), the signature
/// (3309 bytes) and the message, with an empty context, and returns one word, 1 or 0. On a chain without it the call gives back
/// nothing, and nothing verifies.
library MLDSA65 {
    address internal constant PRECOMPILE = 0x786C617965720000000000000000000000000100;
    uint256 internal constant PUBLIC_KEY = 1952;
    uint256 internal constant SIGNATURE = 3309;

    function verify(bytes calldata publicKey, bytes calldata signature, bytes memory message) internal view returns (bool) {
        // The parts are joined without lengths, so each must have its own.
        if (publicKey.length != PUBLIC_KEY || signature.length != SIGNATURE) return false;
        (bool ok, bytes memory out) = PRECOMPILE.staticcall(bytes.concat(publicKey, signature, message));
        return ok && out.length == 32 && uint256(bytes32(out)) == 1;
    }
}
