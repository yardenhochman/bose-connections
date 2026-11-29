# Entropy reduction: progress and backlog

Started 2026-11-30 on branch `entropy-reduction`. Each round: scan, pick the lowest-complexity fix, baseline with
tests, migrate every caller, delete the old code, review, add a guard. Rules that came out of it are in
[architecture.md](architecture.md); state machines in [state-machines.md](state-machines.md).

## Progress

| Round | Change | Guard |
|---|---|---|
| 1 | Python: one `redact` (logger filter on `bose.timing`), one role set (`statemachine.LABELS`/`ROLES`), roles normalized on load and save, `POST /api/roles` rule moved from `Handler` into `Controller.save_roles`, product-id check only in `Client.identify`, BlueZ paths built and validated once, `@main_thread_on_mac` instead of two inline dispatches, `config_path` a constructor argument, one `error_reply` (busy included) and `switch_error_key` | `tests/test_architecture.py` |

## Backlog

Ordered by value. "Pending" items need a decision or a platform this run cannot build on.

- GUI fixture "The same tap again cancels it" is timing-sensitive (a 900 ms fake write against a screenshot): it fails
  on a loaded machine, on main too.
