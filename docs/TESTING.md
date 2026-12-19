# Testing convention

Worked examples and formatting rules for the scenario schema; the rules
themselves are in the Testing section of [AGENTS.md](../AGENTS.md).

In `GIVEN`, test requirements/assumptions are described - for example:

- `GIVEN an object processor with empty cache`
- `GIVEN list initialized with 10 random elements`
- `GIVEN a valid test user, AND valid test group for users`

In `WHEN`, the tested code behavior is described - the single clause the
test performs:

- `WHEN an object is processed`
- `WHEN the list is sorted`
- `WHEN user is added to the group`

In `THEN`, the changes expected to happen are described.

- `THEN the cache is populated with processed object's data`
- `THEN iterating over list returns elements sorted by their value`
- `THEN test user reports as being in the test group, AND querying for test user in test group succeeds`

Multi-line sections are formatted like this:

```text
/// GIVEN a very long section that does not fit in
///       a single line
///
/// WHEN it is being checked after being written
///      very carefully
///
/// THEN it must be formatted similar to this block:
///      each new line must start where the previous
///      description started.
```
