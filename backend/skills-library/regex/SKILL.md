---
name: regex
description: Write, explain or fix a regular expression — the right flavour, anchored and bounded, tested against matching and non-matching examples.
category: Coding
---
# Regular expressions

Use this when the owner needs a regex to match, validate, extract or replace text, or wants one explained.

## Steps

1. **Confirm the flavour**: JavaScript, Python `re`, PCRE (PHP, grep -P), POSIX (grep -E, sed), Java, .NET, RE2 (Go, Google Sheets). Features like lookbehind, named groups and possessive quantifiers differ.
2. **Collect examples**: at least 3 strings that MUST match and 3 that must NOT (including tricky near-misses). If the owner gave none, write them and show them.
3. **Write the simplest pattern that works:**
   - Anchor it (`^…$`, or `\b` word boundaries) when matching whole values.
   - Prefer specific character classes (`[0-9]`, `[A-Za-z]`) over `.`.
   - Bound repetition (`{1,64}`) and avoid nested quantifiers like `(a+)+` — they can take exponential time on bad input (ReDoS).
   - Use non-capturing groups `(?:…)` unless you need the capture; name captures you will use.
4. **Test it against the examples** and show a table: input → match / no match → captured groups. When this run has a terminal, run the test for real in the owner's language instead of reasoning about it.
5. **Explain it** piece by piece, in a short list.
6. **Say what it does not cover.** A regex is a poor fit for full email-address validation, HTML or JSON parsing, or nested structures: recommend a parser or library there.

## Quality bar

- Every example in the table was checked, not assumed.
- The pattern is given in the exact string form the target language needs (escaping inside quotes).
