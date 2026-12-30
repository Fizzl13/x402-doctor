// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.39;

import {MLDSA65} from "./MLDSA65.sol";
import {SellerList} from "./SellerList.sol";

interface IToken {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// A wallet for an AI agent. The owner's key is ML-DSA-65 (post-quantum) and X Layer checks it. It alone changes the rules and takes
/// money out. The agent's key is an ordinary one that may sit on a server: it can only pay, over x402, inside the rules.
///
/// How the agent pays: an ordinary x402 "exact" payment (EIP-3009 transferWithAuthorization) from this contract's address. The token asks
/// this contract whether the signature is good (EIP-1271) at the moment the money moves, and the rules are checked right there:
///   - the agent signed exactly this transfer;
///   - at most `perPayment`;
///   - at most `perDay` payments a UTC day. A token takes each nonce once, and only today's nonces 0 … perDay-1 are good, so this
///     needs no bookkeeping and no transaction of the agent;
///   - the seller is on the list of now, and that list rests on tests not older than `maxListAge`.
/// Nothing else can move money: this contract signs for no other message (no permits, no approvals) and has no other way out than
/// `withdraw`, for the owner.
///
/// What is not post-quantum: the agent's signature, the transaction that carries all this, and the token. A broken agent key can spend
/// perPayment x perDay a day at listed sellers, until the owner replaces it.
contract AgentVault {
    struct Rules {
        address agent; // 0 = nobody can pay
        address token; // a token with EIP-3009 and EIP-1271, such as USDT on X Layer
        address list; // a SellerList
        uint128 perPayment; // in the token's smallest unit
        uint32 perDay; // number of payments a UTC day
        uint32 maxListAge; // seconds
    }

    struct Payment {
        address to;
        uint256 value;
        uint256 validAfter;
        uint256 validBefore;
        bytes32 nonce;
        bytes32[] proof;
        bytes32 r;
        bytes32 s;
        uint8 v;
    }

    struct Approval {
        uint256 deadline;
        bytes publicKey;
        bytes signature;
    }

    bytes4 private constant GOOD = 0x1626ba7e;
    bytes4 private constant BAD = 0xffffffff;
    bytes32 private constant TRANSFER_WITH_AUTHORIZATION =
        keccak256("TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)");
    uint256 private constant HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    bytes32 public ownerKeyHash; // keccak256 of the owner's ML-DSA-65 public key; 0 only before setup
    uint256 public ownerNonce;
    Rules private _rules;

    event Created(bytes32 indexed ownerKeyHash);
    event RulesChanged(Rules rules);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event OwnerChanged(bytes32 indexed ownerKeyHash);

    error AlreadySetUp();
    error BadSignature();
    error Expired();
    error BadRules();
    error TransferFailed();

    constructor() {
        ownerKeyHash = bytes32(uint256(1)); // the shared code itself is nobody's vault
    }

    /// Called once, by the factory, in the transaction that makes the vault.
    function setup(bytes32 ownerKeyHash_, Rules calldata rules_) external {
        if (ownerKeyHash != 0) revert AlreadySetUp();
        ownerKeyHash = ownerKeyHash_;
        emit Created(ownerKeyHash_);
        _setRules(rules_);
    }

    function rules() external view returns (Rules memory) {
        return _rules;
    }

    // ---- The owner. Anyone may send these; the owner's ML-DSA-65 signature is what counts.

    function setRules(Rules calldata rules_, Approval calldata approval) external {
        _onlyOwner(keccak256(abi.encode("setRules", rules_)), approval);
        _setRules(rules_);
    }

    /// Token 0 is OKB. A withdrawal that fails leaves its number unused, so the same signature can be sent again until its deadline.
    function withdraw(address token, address to, uint256 amount, Approval calldata approval) external {
        _onlyOwner(keccak256(abi.encode("withdraw", token, to, amount)), approval);
        emit Withdrawn(token, to, amount);
        if (token == address(0)) { // OKB: nothing here takes it, but it can come before the vault is made or be forced in, and then there must be a way out
            (bool sent, ) = to.call{value: amount}("");
            if (!sent) revert TransferFailed();
            return;
        }
        (bool ok, bytes memory out) = token.call(abi.encodeCall(IToken.transfer, (to, amount)));
        if (!ok || token.code.length == 0 || (out.length != 0 && !abi.decode(out, (bool)))) revert TransferFailed();
    }

    /// The new key signs too: a key that nobody has would lock the vault for good.
    function changeOwner(bytes calldata newPublicKey, bytes calldata newSignature, Approval calldata approval) external {
        bytes32 next = keccak256(newPublicKey);
        bytes32 action = keccak256(abi.encode("changeOwner", next));
        bytes memory message = ownerMessage(action, ownerNonce, approval.deadline);
        _onlyOwner(action, approval);
        if (!MLDSA65.verify(newPublicKey, newSignature, message)) revert BadSignature();
        ownerKeyHash = next;
        emit OwnerChanged(next);
    }

    /// What the owner signs: bound to this chain, this vault, the next number and a last moment.
    function ownerMessage(bytes32 action, uint256 nonce, uint256 deadline) public view returns (bytes memory) {
        return bytes.concat("fizzl-agent-vault/1:", keccak256(abi.encode(block.chainid, address(this), nonce, deadline, action)));
    }

    function _onlyOwner(bytes32 action, Approval calldata approval) private {
        if (block.timestamp > approval.deadline) revert Expired();
        if (keccak256(approval.publicKey) != ownerKeyHash) revert BadSignature();
        if (!MLDSA65.verify(approval.publicKey, approval.signature, ownerMessage(action, ownerNonce, approval.deadline))) revert BadSignature();
        ++ownerNonce;
    }

    function _setRules(Rules calldata r) private {
        if (r.token.code.length == 0 || r.list.code.length == 0) revert BadRules();
        _rules = r;
        emit RulesChanged(r);
    }

    // ---- The agent.

    /// EIP-1271, asked by the token. `signature` is an encoded Payment.
    function isValidSignature(bytes32 digest, bytes calldata signature) external view returns (bytes4) {
        Payment memory p = abi.decode(signature, (Payment));
        Rules memory r = _rules;
        // The digest must be this very transfer, out of this vault, in the token of the rules.
        bytes32 transfer = keccak256(abi.encode(TRANSFER_WITH_AUTHORIZATION, address(this), p.to, p.value, p.validAfter, p.validBefore, p.nonce));
        if (digest != keccak256(abi.encodePacked(hex"1901", IToken(r.token).DOMAIN_SEPARATOR(), transfer))) return BAD;
        if (p.value > r.perPayment) return BAD;
        // nonce = UTC day (days since 1970) || 4 bytes: which payment of that day.
        if (uint256(p.nonce) >> 32 != block.timestamp / 1 days || uint32(uint256(p.nonce)) >= r.perDay) return BAD;
        if (r.agent == address(0) || uint256(p.s) > HALF_ORDER || ecrecover(digest, p.v, p.r, p.s) != r.agent) return BAD;
        if (!SellerList(r.list).listed(p.to, r.maxListAge, p.proof)) return BAD;
        return GOOD;
    }
}
