# Agent vault: threat model

For whoever reviews the contracts. On X Layer mainnet since 30 December 2026, no outside audit.

**The promise:** without the owner's ML-DSA-65 key, tokens leave a vault only as an x402 payment that the agent signed, of at most `perPayment`, with
one of the day's `perDay` numbers, to an address on the seller list of that moment, while that list is not older than `maxListAge`.

| # | Attack | Stopped by | Test |
|---|---|---|---|
| 1 | The agent's key is stolen: pay yourself | the seller must be on the list, proven at that moment | `a stolen agent key…` |
| 2 | … one large payment, or many | `perPayment`; only today's numbers 0 … `perDay` − 1, each taken once by the token | `the agent pays…`, `a stolen agent key…` |
| 3 | … sign a permit, an approval, a cancellation or anything else | the digest must be this very `TransferWithAuthorization`, in the token of the rules, from this vault | `the vault signs for nothing but…` |
| 4 | Change a payment on its way | the digest is rebuilt from the transfer | `a stolen agent key…` |
| 5 | A second form of the same signature, or one that recovers to address 0 | low `s` only; agent 0 is refused | `the vault signs…`, `only the owner's… changes the rules…` |
| 6 | Pay a seller that dropped off, with an old proof | the proof is folded to the root of now | `the list: …` |
| 7 | Stop the list's updates so that a bad seller stays on | an older list than `maxListAge` pays nobody | `the list: …` |
| 8 | Publish a list of one's own, or an old one | ML-DSA-65 over chain, list, number, root, total and day; the next number only; no day before the last one | `the list changes only…` |
| 9 | Use an owner's signature twice, on other chains, or elsewhere | bound to the chain, the vault, `ownerNonce`, a deadline and the exact action | `only the owner's…`, `only the owner takes…` |
| 10 | Move the borders between key, signature and message (the precompile gets them joined) | both lengths are fixed | `a key or signature of another length…` |
| 11 | Set up someone else's vault, or the shared code | the factory sets up in the same transaction; a second setup is refused | `a vault is made only…` |
| 12 | Make a vault with a key that nobody has | the owner's key signs the creation | `a vault is made only…` |
| 13 | Hand over to a mistyped key | the new key signs too, for the owner and for the list | `another owner's key…`, `the list changes only…` |
| 14 | Run it where the precompile doesn't exist | an empty answer verifies nothing | `on a chain without the precompile…` |

**The badge** (`VaultBadge`, [`0xA27B…b4dD`](https://www.oklink.com/x-layer/address/0xA27B97A348236ef919ce22E1855de9a92503b4dD)) holds no money and has no power over a vault. Its promise: a badge is in a wallet only after that wallet and the vault's ML-DSA-65 key both signed for it, and it leaves only by the vault's key or by that wallet.

| # | Attack | Stopped by | Test |
|---|---|---|---|
| 15 | Put a badge in somebody else's wallet | the wallet signs: chain, contract, wallet, vault, owner key, number and deadline | `no badge in a wallet that…` |
| 16 | Name somebody else's vault, or something that isn't a vault | the vault's owner signs with ML-DSA-65; only a proxy of this factory's code counts | `no badge without…`, `a vault that isn't…` |
| 17 | Put a badge back that was taken away, or use one signature twice | a number for each vault that goes up with every change | `each signature works once`, `the wallet gives it up…` |
| 18 | Use a signature for the badge at the vault, or the other way round | other words in front, and another contract in it | `no badge without…` |
| 19 | Sell it or send it on | there is no transfer | `it can't be transferred…` |
| 20 | Keep a badge alive after the vault got another owner | `badgeOf` and the picture compare with the vault's key of now; the new owner can take it back | `with a new owner's key…` |
| 21 | Make a vault without the factory, with your key and our code, keep a way to its money (`approve`), and have money sent to it | code and storage can't tell them apart; the factory's `VaultCreated` event can. The page looks it up (`isFromFactory`) and doesn't name such a vault as a place for money | `a vault that somebody made without the factory…` |

## What is left

- **x402 Doctor sends for owners who have no wallet** (`lib/vault-send.js`). It gets a call with the owner's signature in it, never a key. It can refuse it, send it late (a change within the 15 minutes its signature is good for; a new vault whenever, and then it is that very vault),
  and see which vault changed what; it can't change a word. An owner who is refused needs a wallet with a little OKB to do the same. Stopping an agent is let through longest.
- **A badge rests on the wallet's ordinary signature too.** Who has the key of a wallet can put a badge of their own vault in it, or give up the one it has. So its date counts: it says what both keys said on that day.
- **A badge is public.** It ties a wallet to a vault, and X Layer keeps the record after it is gone. The page says so before anybody signs.
- **The page is served by x402 Doctor.** Whoever could change that page could read an owner's key as it is used there. This repository has all it needs to make, open and change a vault without the page (`wallet.mjs`, `vault.mjs`).
- **The owner's tool is a page too** (`owner-tool.mjs`, saved as one file). It reads an owner's key, so a changed copy from somebody else could take everything: get it from x402 Doctor or from this repository, where
  `node build.mjs --check` shows that the file is what the sources give. Its policy lets no other script run. It pays the network fee from an ordinary ECDSA key that is a hash of the owner's seed: who breaks that key has the
  little OKB in it, and nothing that leads back to the seed or to the vault. Like the owner, it has no sanctions check. A node that lies can show a wrong balance, say that
  something failed or went through, and name other rules, which Stop then signs with no payments a day: so the tool shows the agent's address, and you look at it before you give the agent payments again. It can't change where a withdrawal goes, or how much it is.
- **The agent's key is ordinary ECDSA**, like every X Layer transaction. A quantum computer that breaks it has what a thief has: `perPayment × perDay` a day, at
  listed sellers. Around midnight UTC two days' worth can go in a few minutes. The thief can be a listed seller, by running a service that passes the daily test for a week.
- **An owner's action that fails can be sent again**, by anyone, until its deadline or until the owner does something else: a refused transaction leaves the number
  unused. It can only do what the owner signed. Use deadlines of minutes, not days.
- **An NFT sent to a vault stays there.** Tokens and OKB can be withdrawn; nothing else has a way out.
- **The token.** USD₮0 can be upgraded, and its maker can block an address. The vault can't help that.
- **The precompile** is X Layer's. If the chain changed it, the owner's checks would change with it.
- **The SDK** that makes the owner's key and signatures is X Layer's too (`xlayer-pqc/`), on `@noble/post-quantum`. It is copied at one commit, and a test compares it with its checksums; it was read, not audited.
- **The list is Fizzl's.** Whoever has the list's key decides which sellers can be paid, not how much. With it a thief can also stop all payments, and hand the list to a key
  of their own for good. Owners can then name another list contract. It is on x402 Doctor's server, has a seed of its own, and signs nothing but this list. Whoever can write the `trust-data` branch, where the daily scan
  puts its file, chooses the sellers too, up to the next scan.
- **A version that was signed but not sent can still be sent**, by anyone who asked for it, until another one with its number is. A seller taken off in between is then on for one version more; the robot's next
  one corrects it.
- **The list's age counts from the start of the day of its tests**, so a `maxListAge` under two days pays nobody for part of the day.
- **A listed seller can pass money on.** Fizzl Pay is on the list and pays sellers on Base for a vault. Its server lets X Layer pay only for endpoints that passed the daily test for
  a week, at an address on Base that the test has known for a week (`lib/buy/pay-url.js`, `proven`). A thief with the agent's key then needs what the list asks too: a service that passes for a week. But that rule is
  Fizzl's to keep, the chain can't see it.
- **The list says "passes the daily test"**, not "delivers what it sells", and not "takes the payment of a vault": a facilitator that knows no contract signatures (EIP-1271), or doesn't settle on X Layer, refuses it. Nothing is paid
  then. The signed payment can still be sent until it runs out, five minutes at most, and only to that seller for that amount.
- **One agent key is public on purpose**, of the demo vault on /vault. Whoever takes it can do what this page says a thief can: here $0.01 a day, at listed sellers. The account of that key holds nothing
  and must not be used for anything else, and no AFUEL wallet may be linked to that vault: everybody would use up its free checks. The page refuses it.
- **The owner's key can't be recovered.** Lost means: the agent can pay on, nothing else.
- **A payment must settle on the day it was signed for.** One that is signed just before midnight UTC and sent after it is refused, and the vault
  loses nothing. Fizzl Pay can: it pays the seller first, so a vault that refuses at settlement (midnight, a new list, stopped, emptied) costs Fizzl one purchase, with a limit a day. The agent here signs nothing that
  could still be on its way at midnight.
- **The day limit counts payments, not dollars.** A refused or unsent payment leaves its number free; two payments with one number can't both land.
- **No outside audit.** Small amounts only.
