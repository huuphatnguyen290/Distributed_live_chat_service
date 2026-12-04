# Aho–Corasick moderation

The matcher builds a trie from the normalized dictionary. Breadth-first traversal computes a failure link to the longest suffix that is also a trie prefix. Output links point to the next matching suffix so a single input position can report several observations, including overlaps.

Each message is normalized with Unicode NFKC, converted to lowercase, then normalized again. Matching uses substrings. A match reports a half-open range in the normalized string, measured in UTF-16 code units. Normalization can change both length and letter case.

After normalization, searching takes O(n + z) time for n UTF-16 code units and z reported matches. Each failed transition reduces the trie depth, so the failures across a scan are bounded by successful transitions. The trie and its links require O(m) space in the total normalized pattern length m. Boolean screening stops at the first match and allocates no match records.

Configure the dictionary as a JSON array in `MODERATION_PHRASES` and set `MODERATION_ACTION` to `block`, `flag`, or `replace`. Blocking sends a rejection to the sender's sessions. Flagging returns a distinct decision to the backend and delivers the original content. Replacement merges adjacent and overlapping ranges and substitutes `[removed]` in the normalized text. If the replacement would exceed the UTF-8 content limit, the message is blocked. The gateway and each worker build their automaton once at startup.
