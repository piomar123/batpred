# Export Energy Budget Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an opt-in `export_budget_mode` (`off | pv_origin | pv_equivalent`) that caps battery-to-grid export inside both prediction engines, seeded every cycle from measured history and visible as `predbat.export_budget`.

**Architecture:** Pure step/replay functions live in a new `export_budget.py`; `prediction.py` calls them and `prediction_kernel.cpp` mirrors them inline (parity-tested). The cap only reduces `battery_draw` in forced-export steps just before the SoC update; the optimiser, `clip_export_slots` and `prune_dead_plan_slots` then shape the commanded plan with no `execute.py` change. `fetch.py` replays 7 days of `pv_today`/`export_today`/`import_today`/`load_today` after the inverter read to produce the seed.

**Tech Stack:** Python 3 (Predbat), C++17 kernel via ctypes, Predbat's own test harness (`coverage/` + `unit_test.py`).

**Spec:** `docs/superpowers/specs/2026-10-03-export-energy-budget-design.md`

## Global Constraints

- Branch `feat/export-energy-budget` in worktree `~/Dev/batpred/.worktrees/export-energy-budget`, based on `local/v9.3.4-deployed` (v9.3.4 + deployed net-settlement and rate-deadband patches). Never commit to `main`.
- Mode `off` (the default) must be **bit-for-bit identical** to the base: every new code path is behind `if budget_mode` / `if (budget_mode)`.
- `apps.yaml` keys: `export_budget_mode` (`off`, `pv_origin`, `pv_equivalent`; invalid → `Warn:` and off) and `export_budget_cap_kwh` (kWh > 0, `pv_equivalent` only, default `soc_max`).
- Replay length fixed at **7 days**; no persisted state.
- Mode constants: `EXPORT_BUDGET_OFF = 0`, `EXPORT_BUDGET_PV_ORIGIN = 1`, `EXPORT_BUDGET_PV_EQUIVALENT = 2` (same integers in C++).
- Local kernel numbering: `PK_ABI_VERSION` / `KERNEL_ABI_VERSION` 1009 → **1010**; `PK_PARITY_REVISION` / `KERNEL_PARITY_REVISION` 1017 → **1018**.
- Manual forced exports are capped too (logged); no bypass except mode `off`.
- No changes to `execute.py`.
- Code style: Black line length 256, Flake8 250, 100% docstrings (`interrogate`), British English (CSpell; add new words to `.cspell/custom-dictionary-workspace.txt`), `lower_case_with_underscores`.
- Tests run from `coverage/` with the venv: `cd ~/Dev/batpred/.worktrees/export-energy-budget/coverage && venv/bin/python ../apps/predbat/unit_test.py --test <name> > /tmp/eb_<name>.log 2>&1; grep -E "PASS|FAIL|ERROR|Traceback" /tmp/eb_<name>.log | tail`. Always save output to a file, then grep (repo CLAUDE.md rule).
- After any `prediction_kernel.cpp` change rebuild the local kernel: `cd ../apps/predbat && bash build_kernel.sh`.
- Commit only explicit paths (`coverage/venv`, `predbat.log`, `.so` builds must never be staged). Every commit message ends with the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- GitNexus is not available locally: before editing a function, list its callers with `git grep -n "<name>("` and note them in the task's commit message body if any caller outside this plan is affected.
- This is a planning constraint, not legal advice; the docs must say so.

## Review Focus

- **pv_origin parts at the reserve/full clamps:** when the SoC update clamps at `reserve_expected` or `soc_max`, the PV/grid parts must still be ≥ 0 and sum to SoC. Expect a renormalised split, never a negative part. Pinned in Task 2 (`test_budget_parts_invariant`).
- **Meter counter glitches in history** (seen in real data: ±314 kWh in adjacent hours): the replay must skip implausible 5-minute deltas rather than fill the bucket or report huge non-compliance. Pinned in Task 1 (`test_replay_skips_counter_glitch`).
- **Python fast mode (step 10, kernel unavailable):** the cap must still hold when a step is longer than 5 minutes. Pinned in Task 2 (`test_budget_fast_mode_step`).
- **Overridden starting SoC** (`compare.py` `start_soc`): the seed's PV share applies to whatever SoC the prediction starts from. Pinned in Task 2 (case `origin_house_soc_override`).
- **Budget exhausted at night with house load:** forced export must drop to zero while the battery keeps covering the house (no import caused by the cap). Pinned in Task 2 (case `origin_house_cover`).

---

### Task 0: Test environment and "off" baseline

**Files:**
- Create (not committed): `/tmp/export-budget-replay/offcheck.py`

**Interfaces:**
- Produces: `/tmp/export-budget-replay/off_base.txt` — repr of 450 seeded scenarios (Python engine, `save="best"` attributes, kernel) on the unmodified base; Task 6 diffs against it.

- [ ] **Step 1: Confirm the venv and kernel build exist**

The venv was created during planning. Verify, recreate if missing:

```bash
cd ~/Dev/batpred/.worktrees/export-energy-budget/coverage
test -x venv/bin/python || (python3.12 -m venv venv && venv/bin/pip install -q -r ../requirements.txt)
(cd ../apps/predbat && bash build_kernel.sh) > /tmp/eb_build.log 2>&1; tail -1 /tmp/eb_build.log
```
Expected: `Built .../apps/predbat/prediction_kernel_lib.so`

- [ ] **Step 2: Run the base parity suite**

```bash
venv/bin/python ../apps/predbat/unit_test.py --test kernel_parity > /tmp/eb_base_parity.log 2>&1; grep -E "Kernel parity tests passed|FAIL|ERROR" /tmp/eb_base_parity.log | tail -3
```
Expected: `**** Kernel parity tests passed ****`

- [ ] **Step 3: Write the off-check script**

```python
"""Throwaway: dump 450 seeded scenarios (Python, save=best, kernel) for the off = unchanged check."""
import os
import random
import sys

sys.path.insert(0, os.path.abspath("../apps/predbat"))
from unit_test import create_predbat  # noqa: E402
from const import PV_SCENARIO_NOMINAL, PV_SCENARIO_PV10, PV_SCENARIO_PV90  # noqa: E402
from prediction import Prediction  # noqa: E402
from prediction_kernel import create_kernel_context, run_prediction_kernel  # noqa: E402
from utils import unpack_export_limit  # noqa: E402
from tests.test_infra import reset_inverter, reset_rates  # noqa: E402
from tests.test_kernel_parity import apply_random_scenario, make_step_data, make_windows, ensure_kernel_built  # noqa: E402

out_path = sys.argv[1]
my_predbat = create_predbat()
assert ensure_kernel_built(), "kernel not loadable"
lines = []
for seed in range(150):
    rng = random.Random(seed)
    reset_inverter(my_predbat)
    reset_rates(my_predbat, 10.0, 5.0)
    my_predbat.battery_rate_max_export = my_predbat.battery_rate_max_discharge
    apply_random_scenario(my_predbat, rng)
    pv_step, pv10_step, load_step, load10_step = make_step_data(my_predbat, rng=rng)
    rng90 = random.Random(seed + 1000000)
    pv90_step = {m: round(v * rng90.uniform(1.0, 2.0), 3) for m, v in pv_step.items()}
    load90_step = {m: round(v * rng90.uniform(0.5, 1.0), 3) for m, v in load_step.items()}
    charge_window = make_windows(rng, my_predbat.minutes_now, my_predbat.forecast_minutes, rng.randint(0, 3), align=rng.choice([5, 5, 30, 3]))
    charge_limit = [rng.choice([0.0, my_predbat.reserve, my_predbat.soc_max, round(rng.uniform(0, my_predbat.soc_max), 2)]) for _ in charge_window]
    export_window = make_windows(rng, my_predbat.minutes_now, my_predbat.forecast_minutes, rng.randint(0, 3), align=rng.choice([5, 5, 30]))
    export_limits = [unpack_export_limit(rng.choice([100.0, 99.0, 0.0, round(rng.uniform(0, 100), 1)])) for _ in export_window]
    end_record = rng.choice([my_predbat.forecast_minutes, my_predbat.forecast_minutes - 30, rng.randrange(0, my_predbat.forecast_minutes, 5)])
    for scenario in (PV_SCENARIO_NOMINAL, PV_SCENARIO_PV10, PV_SCENARIO_PV90):
        my_predbat.prediction_kernel_enable = False
        pred = Prediction(my_predbat, pv_step, pv10_step, load_step, load10_step, pv90_step, load90_step)
        py = pred.run_prediction(charge_limit, charge_window, export_window, export_limits, scenario, end_record, save=None, cache=False)
        best = pred.run_prediction(charge_limit, charge_window, export_window, export_limits, scenario, end_record, save="best", cache=False)
        best_extra = (pred.metric_time, pred.predict_export, pred.predict_battery_power)
        pred.kernel_handle = create_kernel_context(pred)
        kernel = run_prediction_kernel(pred, charge_limit, charge_window, export_window, export_limits, scenario, end_record, 5, False)
        lines.append(repr((seed, scenario, py, best, best_extra, kernel)))
with open(out_path, "w") as handle:
    handle.write("\n".join(lines))
print("wrote", len(lines), "scenarios")
```

- [ ] **Step 4: Capture the base dump**

```bash
cd ~/Dev/batpred/.worktrees/export-energy-budget/coverage
venv/bin/python /tmp/export-budget-replay/offcheck.py /tmp/export-budget-replay/off_base.txt > /tmp/eb_offbase.log 2>&1; tail -1 /tmp/eb_offbase.log
```
Expected: `wrote 450 scenarios`. Nothing to commit in this task.

---

### Task 1: Pure budget functions (`export_budget.py`)

**Files:**
- Create: `apps/predbat/export_budget.py`
- Create: `apps/predbat/tests/test_export_budget.py`
- Modify: `apps/predbat/unit_test.py` (import + `TEST_REGISTRY` entry next to `("kernel_parity", ...)`)

**Interfaces:**
- Produces (used by Tasks 2–5):
  - `EXPORT_BUDGET_OFF`, `EXPORT_BUDGET_PV_ORIGIN`, `EXPORT_BUDGET_PV_EQUIVALENT`, `EXPORT_BUDGET_MODE_NAMES` (name → int), `EXPORT_BUDGET_REPLAY_DAYS = 7`, `EXPORT_BUDGET_MAX_STEP_KWH = 20.0`
  - `parse_export_budget_mode(value) -> int | None`
  - `export_budget_battery_export_allowed(mode, bucket, pv_part, grid_part, pv_now, pv_direct_export, house_from_battery_ac, stored_to_ac) -> float`
  - `export_budget_update(mode, bucket, pv_part, grid_part, soc_before, soc_after, charge_kwh, pv_now, house_frac, export_kwh, cap) -> (bucket, pv_part, grid_part)`
  - `export_budget_replay(mode, pv_today, export_today, import_today, load_minutes, soc_max, cap, minutes=7*24*60, step=5) -> (seed | None, noncompliant_kwh, steps)` where `seed = (bucket, pv_share)`
  - `run_export_budget_tests(my_predbat) -> bool` (True on failure), registered as test `export_budget`

- [ ] **Step 1: Write the failing unit tests**

`apps/predbat/tests/test_export_budget.py`:

```python
# -----------------------------------------------------------------------------
# Predbat Home Battery System
# Copyright Trefor Southwell 2026 - All Rights Reserved
# This application maybe used for personal use only and not for commercial use
# -----------------------------------------------------------------------------
# fmt off
# pylint: disable=consider-using-f-string
# pylint: disable=line-too-long
# pylint: disable=attribute-defined-outside-init
"""Tests for the export energy budget (export_budget_mode)"""

from export_budget import (
    EXPORT_BUDGET_OFF,
    EXPORT_BUDGET_PV_ORIGIN,
    EXPORT_BUDGET_PV_EQUIVALENT,
    parse_export_budget_mode,
    export_budget_battery_export_allowed,
    export_budget_update,
    export_budget_replay,
)


def close(a, b, tol=1e-9):
    """Float comparison helper"""
    return abs(a - b) <= tol


def cumulative(steps, step=5):
    """Build a Predbat-style cumulative series keyed by minutes ago from per-step energies listed oldest first"""
    total_minutes = len(steps) * step
    data = {}
    running = 0.0
    data[total_minutes] = 0.0
    for index, energy in enumerate(steps):
        running += energy
        data[total_minutes - (index + 1) * step] = running
    return data


def check(failed, condition, message):
    """Print and record a failure"""
    if not condition:
        print("ERROR: export_budget: " + message)
        return True
    return failed


def test_parse_mode():
    """apps.yaml values map to mode constants, unknown values to None"""
    failed = False
    failed = check(failed, parse_export_budget_mode(None) == EXPORT_BUDGET_OFF, "None -> off")
    failed = check(failed, parse_export_budget_mode(False) == EXPORT_BUDGET_OFF, "False -> off")
    failed = check(failed, parse_export_budget_mode("off") == EXPORT_BUDGET_OFF, "off")
    failed = check(failed, parse_export_budget_mode(" PV_Origin ") == EXPORT_BUDGET_PV_ORIGIN, "pv_origin, case/space insensitive")
    failed = check(failed, parse_export_budget_mode("pv_equivalent") == EXPORT_BUDGET_PV_EQUIVALENT, "pv_equivalent")
    failed = check(failed, parse_export_budget_mode("surplus_only") is None, "unknown -> None")
    failed = check(failed, parse_export_budget_mode(3) is None, "number -> None")
    return failed


def test_allowed():
    """Allowed battery export per mode"""
    failed = False
    # pv_equivalent: bucket 1 + pv 0.3 - PV already exported directly 0.2
    failed = check(failed, close(export_budget_battery_export_allowed(EXPORT_BUDGET_PV_EQUIVALENT, 1.0, 0, 0, 0.3, 0.2, 0, 1.0), 1.1), "pv_equivalent allowance")
    failed = check(failed, close(export_budget_battery_export_allowed(EXPORT_BUDGET_PV_EQUIVALENT, 0.0, 0, 0, 0.1, 0.4, 0, 1.0), 0.0), "pv_equivalent floor 0")
    # pv_origin: house takes 0.5 stored, grid part 0.3 covers part of it, the rest (0.2) comes from pv 1.0 -> 0.8 left
    failed = check(failed, close(export_budget_battery_export_allowed(EXPORT_BUDGET_PV_ORIGIN, 0, 1.0, 0.3, 0, 0, 0.5, 1.0), 0.8), "pv_origin house uses grid first")
    # stored_to_ac 0.9: house AC 0.45 = 0.5 stored, all from grid part 2.0, pv 1.0 left -> 0.9 AC
    failed = check(failed, close(export_budget_battery_export_allowed(EXPORT_BUDGET_PV_ORIGIN, 0, 1.0, 2.0, 0, 0, 0.45, 0.9), 0.9), "pv_origin losses")
    return failed


def test_update_pv_equivalent():
    """Bucket fills with PV, drains with export, clamps to [0, cap]"""
    failed = False
    bucket, _, _ = export_budget_update(EXPORT_BUDGET_PV_EQUIVALENT, 1.0, 0, 0, 5, 5, 0, 0.5, 1.0, 0.2, 7.1)
    failed = check(failed, close(bucket, 1.3), "fill/drain")
    bucket, _, _ = export_budget_update(EXPORT_BUDGET_PV_EQUIVALENT, 7.0, 0, 0, 5, 5, 0, 0.5, 1.0, 0.0, 7.1)
    failed = check(failed, close(bucket, 7.1), "cap")
    bucket, _, _ = export_budget_update(EXPORT_BUDGET_PV_EQUIVALENT, 0.1, 0, 0, 5, 5, 0, 0.0, 1.0, 0.5, 7.1)
    failed = check(failed, close(bucket, 0.0), "floor")
    return failed


def test_update_pv_origin():
    """Charge is PV up to the step's PV; discharge serves the house from grid first, export from PV"""
    failed = False
    # Charge 0.5 DC with 0.2 PV: soc 1 -> 1.5 lossless, 40% PV
    _, pv, grid = export_budget_update(EXPORT_BUDGET_PV_ORIGIN, 0, 0.5, 0.5, 1.0, 1.5, 0.5, 0.2, 1.0, 0, 10)
    failed = check(failed, close(pv, 0.7) and close(grid, 0.8), "charge split {} {}".format(pv, grid))
    # Discharge 1.0, 40% to the house: house 0.4 from grid (0.8 -> 0.4), export 0.6 from pv (0.7 -> 0.1)
    _, pv, grid = export_budget_update(EXPORT_BUDGET_PV_ORIGIN, 0, 0.7, 0.8, 1.5, 0.5, 0, 0, 0.4, 0, 10)
    failed = check(failed, close(pv, 0.1) and close(grid, 0.4), "discharge split {} {}".format(pv, grid))
    # Parts renormalise to the SoC after a clamp
    _, pv, grid = export_budget_update(EXPORT_BUDGET_PV_ORIGIN, 0, 1.0, 1.0, 2.0, 1.0, 0, 0, 1.0, 0, 10)
    failed = check(failed, close(pv + grid, 1.0) and pv >= 0 and grid >= 0, "renormalise {} {}".format(pv, grid))
    # Empty parts with SoC left (e.g. reserve) count as grid
    _, pv, grid = export_budget_update(EXPORT_BUDGET_PV_ORIGIN, 0, 0.0, 0.0, 0.5, 0.5, 0, 0, 1.0, 0, 10)
    failed = check(failed, close(pv, 0.0) and close(grid, 0.5), "empty parts -> grid")
    return failed


def test_replay():
    """Seed replay from measured cumulative history"""
    failed = False
    # pv_equivalent: 12 steps of 1 kWh PV and 0.2 export -> 9.6, capped at 7.1
    n = 12
    seed, noncompliant, steps = export_budget_replay(EXPORT_BUDGET_PV_EQUIVALENT, cumulative([1.0] * n), cumulative([0.2] * n), cumulative([0.0] * n), cumulative([0.0] * n), 10.0, 7.1)
    failed = check(failed, steps == n and close(seed[0], 7.1) and close(noncompliant, 0.0), "pv_equivalent sunny {} {} {}".format(seed, noncompliant, steps))
    # pv_origin: 6 steps grid charge 1 kWh, then 6 steps PV charge 1 kWh -> share 0.5
    pv = [0.0] * 6 + [1.0] * 6
    imp = [1.0] * 6 + [0.0] * 6
    zero = [0.0] * 12
    seed, noncompliant, steps = export_budget_replay(EXPORT_BUDGET_PV_ORIGIN, cumulative(pv), cumulative(zero), cumulative(imp), cumulative(zero), 20.0, 20.0)
    failed = check(failed, steps == 12 and close(seed[1], 0.5) and close(noncompliant, 0.0), "pv_origin share {} {}".format(seed, noncompliant))
    # pv_origin: 2 kWh grid charge then 1 kWh exported with no PV -> 1 kWh non-compliant
    seed, noncompliant, steps = export_budget_replay(EXPORT_BUDGET_PV_ORIGIN, cumulative([0.0, 0.0, 0.0]), cumulative([0.0, 0.0, 1.0]), cumulative([1.0, 1.0, 0.0]), cumulative([0.0, 0.0, 0.0]), 20.0, 20.0)
    failed = check(failed, close(noncompliant, 1.0) and close(seed[1], 0.0), "pv_origin non-compliant {} {}".format(seed, noncompliant))
    # pv_equivalent: export beyond bucket + pv is non-compliant
    seed, noncompliant, steps = export_budget_replay(EXPORT_BUDGET_PV_EQUIVALENT, cumulative([0.5, 0.0]), cumulative([0.0, 1.0]), cumulative([0.0, 0.0]), cumulative([0.0, 0.0]), 10.0, 10.0)
    failed = check(failed, close(noncompliant, 0.5) and close(seed[0], 0.0), "pv_equivalent non-compliant {} {}".format(seed, noncompliant))
    # No history at all
    seed, noncompliant, steps = export_budget_replay(EXPORT_BUDGET_PV_ORIGIN, {}, {}, {}, {}, 10.0, 10.0)
    failed = check(failed, seed is None and steps == 0, "no history")
    return failed


def test_replay_skips_counter_glitch():
    """A counter reset pair (+300 then -300 kWh) is skipped, not counted"""
    failed = False
    pv = [1.0, 300.0, -300.0, 1.0]
    exported = [0.0, 0.0, 0.0, 0.0]
    seed, noncompliant, steps = export_budget_replay(EXPORT_BUDGET_PV_EQUIVALENT, cumulative(pv), cumulative(exported), cumulative([0.0] * 4), cumulative([0.0] * 4), 10.0, 7.1)
    failed = check(failed, steps == 2 and close(seed[0], 2.0), "glitch skipped {} {}".format(seed, steps))
    return failed


def run_export_budget_tests(my_predbat):
    """Run all export budget tests, returns True on failure"""
    print("**** Running export budget tests ****")
    failed = False
    failed |= test_parse_mode()
    failed |= test_allowed()
    failed |= test_update_pv_equivalent()
    failed |= test_update_pv_origin()
    failed |= test_replay()
    failed |= test_replay_skips_counter_glitch()
    if not failed:
        print("PASS")
    return failed
```

Register in `apps/predbat/unit_test.py`: add `from tests.test_export_budget import run_export_budget_tests` beside the `test_kernel_parity` import, and add to `TEST_REGISTRY` right after the `kernel_parity` row:

```python
        ("export_budget", run_export_budget_tests, "Export energy budget (export_budget_mode) tests", False),
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd coverage && venv/bin/python ../apps/predbat/unit_test.py --test export_budget > /tmp/eb_t1.log 2>&1; grep -E "PASS|ERROR|Error|Traceback" /tmp/eb_t1.log | tail -5`
Expected: `ModuleNotFoundError: No module named 'export_budget'`

- [ ] **Step 3: Implement `apps/predbat/export_budget.py`**

```python
# -----------------------------------------------------------------------------
# Predbat Home Battery System
# Copyright Trefor Southwell 2026 - All Rights Reserved
# This application maybe used for personal use only and not for commercial use
# -----------------------------------------------------------------------------
# fmt off
# pylint: disable=consider-using-f-string
# pylint: disable=line-too-long
# pylint: disable=attribute-defined-outside-init
"""Export energy budget (export_budget_mode).

Limits battery-to-grid export to energy derived from the household's own PV:

- pv_origin: stored energy is split into a PV part and a grid part. On-site load draws the grid part
  first and only the PV part may be exported.
- pv_equivalent: a bucket filled by PV production and drained by all export, capped (default the
  battery size); battery export is allowed while the bucket has energy.

The step functions are the reference the prediction engines follow. prediction_kernel.cpp mirrors
them inline, so the arithmetic must not change without a kernel parity revision bump.
"""

EXPORT_BUDGET_OFF = 0
EXPORT_BUDGET_PV_ORIGIN = 1
EXPORT_BUDGET_PV_EQUIVALENT = 2
EXPORT_BUDGET_MODE_NAMES = {"off": EXPORT_BUDGET_OFF, "pv_origin": EXPORT_BUDGET_PV_ORIGIN, "pv_equivalent": EXPORT_BUDGET_PV_EQUIVALENT}
EXPORT_BUDGET_REPLAY_DAYS = 7
# A 5 minute meter delta above this (240 kW) is a counter glitch, not energy
EXPORT_BUDGET_MAX_STEP_KWH = 20.0


def parse_export_budget_mode(value):
    """Return the mode constant for an apps.yaml value, or None when it is not a known mode"""
    if value is None or value is False:
        return EXPORT_BUDGET_OFF
    if not isinstance(value, str):
        return None
    return EXPORT_BUDGET_MODE_NAMES.get(value.strip().lower())


def export_budget_battery_export_allowed(mode, bucket, pv_part, grid_part, pv_now, pv_direct_export, house_from_battery_ac, stored_to_ac):
    """AC energy the battery may export to the grid in one forced export step.

    pv_equivalent: total export <= bucket + pv_now, so the battery may add what is left after the PV
    exported directly. pv_origin: on-site load is served from the grid part first and export only from
    the PV part that remains; stored_to_ac converts stored kWh to AC at the meter.
    """
    if mode == EXPORT_BUDGET_PV_EQUIVALENT:
        return max(bucket + pv_now - pv_direct_export, 0.0)
    house_stored = house_from_battery_ac / stored_to_ac if stored_to_ac > 0 else 0.0
    pv_left = max(pv_part - max(house_stored - grid_part, 0.0), 0.0)
    return pv_left * stored_to_ac


def export_budget_update(mode, bucket, pv_part, grid_part, soc_before, soc_after, charge_kwh, pv_now, house_frac, export_kwh, cap):
    """Advance the budget state over one step, returns (bucket, pv_part, grid_part).

    charge_kwh is the DC energy drawn into the battery this step (0 when not charging), house_frac the
    share of this step's battery output that served on-site load, export_kwh the energy that reached the
    meter. pv_origin parts are renormalised to soc_after so they always sum to the SoC.
    """
    if mode == EXPORT_BUDGET_PV_EQUIVALENT:
        bucket = min(max(bucket + pv_now - export_kwh, 0.0), cap)
        return bucket, pv_part, grid_part
    delta = soc_after - soc_before
    if delta > 0:
        pv_frac = min(charge_kwh, pv_now) / charge_kwh if charge_kwh > 0 else 0.0
        pv_part += delta * pv_frac
        grid_part += delta * (1.0 - pv_frac)
    elif delta < 0:
        removed = -delta
        removed_house = removed * house_frac
        removed_export = removed - removed_house
        from_grid = min(grid_part, removed_house)
        grid_part -= from_grid
        pv_part = max(pv_part - (removed_house - from_grid), 0.0)
        from_pv = min(pv_part, removed_export)
        pv_part -= from_pv
        grid_part = max(grid_part - (removed_export - from_pv), 0.0)
    total = pv_part + grid_part
    if total > 0:
        scale = soc_after / total
        pv_part *= scale
        grid_part *= scale
    else:
        pv_part = 0.0
        grid_part = soc_after
    return bucket, pv_part, grid_part


def _replay_delta(data, ago, step):
    """Energy in the step ending `ago` minutes ago, None for a counter glitch"""
    value = data.get(ago, 0.0) - data.get(ago + step, 0.0)
    if value < -0.05 or value > EXPORT_BUDGET_MAX_STEP_KWH:
        return None
    return max(value, 0.0)


def export_budget_replay(mode, pv_today, export_today, import_today, load_minutes, soc_max, cap, minutes=EXPORT_BUDGET_REPLAY_DAYS * 24 * 60, step=5):
    """Replay measured history (cumulative series keyed by minutes ago) through the budget rules.

    Returns (seed, noncompliant_kwh, steps). seed is (bucket, pv_share), or None when there is no usable
    history. Losses are not modelled, so for pv_origin only the PV share of the stored energy is kept;
    the prediction applies it to the real SoC. noncompliant_kwh is battery export the rules did not allow.
    """
    series = [pv_today, export_today]
    if mode == EXPORT_BUDGET_PV_ORIGIN:
        series += [import_today, load_minutes]
    if any(not data for data in series):
        return None, 0.0, 0
    available = min([minutes] + [max(data.keys()) for data in series])
    available = (available // step) * step
    bucket = 0.0
    pv_part = 0.0
    grid_part = 0.0
    noncompliant = 0.0
    steps = 0
    for ago in range(available - step, -1, -step):
        pv = _replay_delta(pv_today, ago, step)
        exported = _replay_delta(export_today, ago, step)
        if pv is None or exported is None:
            continue
        if mode == EXPORT_BUDGET_PV_EQUIVALENT:
            noncompliant += max(exported - (bucket + pv), 0.0)
            bucket = min(max(bucket + pv - exported, 0.0), cap)
        else:
            imported = _replay_delta(import_today, ago, step)
            load = _replay_delta(load_minutes, ago, step)
            if imported is None or load is None:
                continue
            flow = pv + imported - exported - load
            if flow > 0:
                pv_in = min(flow, pv)
                pv_part += pv_in
                grid_part += flow - pv_in
            elif flow < 0:
                out = -flow
                house = min(out, max(load - pv, 0.0))
                to_grid = out - house
                from_grid = min(grid_part, house)
                grid_part -= from_grid
                pv_part = max(pv_part - (house - from_grid), 0.0)
                from_pv = min(pv_part, to_grid)
                pv_part -= from_pv
                excess = to_grid - from_pv
                noncompliant += excess
                grid_part = max(grid_part - excess, 0.0)
            total = pv_part + grid_part
            if soc_max > 0 and total > soc_max:
                pv_part *= soc_max / total
                grid_part *= soc_max / total
        steps += 1
    if steps == 0:
        return None, 0.0, 0
    if mode == EXPORT_BUDGET_PV_EQUIVALENT:
        return (bucket, 0.0), noncompliant, steps
    total = pv_part + grid_part
    return (0.0, pv_part / total if total > 0 else 0.0), noncompliant, steps
```

- [ ] **Step 4: Run to verify it passes**

Run: `venv/bin/python ../apps/predbat/unit_test.py --test export_budget > /tmp/eb_t1.log 2>&1; grep -E "PASS|ERROR|Traceback" /tmp/eb_t1.log | tail -5`
Expected: `PASS` and `**** Test export_budget PASSED`. If `test_replay_skips_counter_glitch` reports `steps == 3`, check `_replay_delta` returns `None` for the +300 step *and* the −300 step.

- [ ] **Step 5: Commit**

```bash
git add apps/predbat/export_budget.py apps/predbat/tests/test_export_budget.py apps/predbat/unit_test.py
git commit -m "feat(export-budget): pure budget step and history replay functions

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Python engine integration (`prediction.py`)

**Files:**
- Modify: `apps/predbat/prediction.py` — imports; `Prediction.__init__` (after `self.net_settlement_seed = getattr(...)`, ~line 131); `run_prediction` state init (after the net settlement seed block, ~line 750); forced-export branch (~line 1010); just before `# Adjust battery soc` (~line 1341); after the final `diff` / `car_gone_kwh` block (~line 1383); save block (~line 1530)
- Modify: `apps/predbat/plan.py` — `run_prediction` (~line 5104), in the `if save == "best" or save == "compare" or save == "yesterday":` block
- Modify: `apps/predbat/predbat.py` — defaults next to `self.net_settlement_seed = None` (~line 695)
- Test: `apps/predbat/tests/test_export_budget.py`

**Interfaces:**
- Consumes: Task 1 functions and constants.
- Produces: base attributes `export_budget_mode` (int), `export_budget_cap_kwh` (float, 0 = `soc_max`), `export_budget_seed` (`(bucket, pv_share)` or None); Prediction save outputs `predict_export_budget` (`{minute: kWh}`: bucket or PV part after the step), `export_budget_capped_minutes` (list of absolute minutes the cap reduced export), `export_budget_planned_battery_export` (float kWh within `end_record`); test helpers `BUDGET_CASES`, `setup_budget_case(my_predbat, case) -> dict`, `run_budget_case_python(my_predbat, case, mode) -> result tuple` (reused by Task 3).

- [ ] **Step 1: Write the failing engine tests**

Append to `apps/predbat/tests/test_export_budget.py` (add imports at the top: `from const import PV_SCENARIO_NOMINAL`, `from prediction import Prediction`, `from utils import unpack_export_limit`, `from tests.test_kernel_parity import reset_net_settlement_base`, `from tests.test_infra import FIXTURE_MINUTES_NOW`):

```python
# Hand-computed cases on a lossless, non-hybrid battery (6 kW, 0.5 kWh per 5 minute step).
# Each row: name, soc_kw, seed (bucket, pv_share), pv_kw by minute range, load_kw, charge windows (start, end, limit),
# export windows (start, end), end_record, and the expected (export_kwh, final_soc) per mode.
BUDGET_CASES = [
    # Grid-charged night then an evening export: pv_origin may only sell the 1 kWh PV part, pv_equivalent the 3 kWh bucket
    {"name": "origin_night_charge", "soc": 2.0, "seed": (3.0, 0.5), "pv": [], "load": 0.0, "charge": [(0, 120, 10.0)], "export": [(180, 240)], "end": 240,
     "expect": {0: (6.0, 4.0), 1: (1.0, 9.0), 2: (3.0, 7.0)}},
    # Export with house load: house takes the grid part first, export stops when the PV part is gone, battery keeps covering the house
    {"name": "origin_house_cover", "soc": 10.0, "seed": (1.5, 0.2), "pv": [], "load": 1.0, "charge": [], "export": [(0, 60)], "end": 60,
     "expect": {0: (5.0, 4.0), 1: (2.0, 7.0), 2: (1.5, 7.5)}},
    # Same with the starting SoC overridden (compare.py start_soc): the PV share applies to the new SoC
    {"name": "origin_house_soc_override", "soc": 5.0, "seed": (1.5, 0.2), "pv": [], "load": 1.0, "charge": [], "export": [(0, 60)], "end": 60,
     "expect": {0: (25.0 / 6.0, 0.0), 1: (1.0, 3.0), 2: (1.5, 2.5)}},
    # PV during a forced export: PV is exported, the empty budget stops the battery adding to it
    {"name": "equivalent_pv_during_export", "soc": 10.0, "seed": (0.0, 0.0), "pv": [(0, 60, 1.2)], "load": 0.0, "charge": [], "export": [(0, 60)], "end": 60,
     "expect": {0: (7.2, 4.0), 1: (1.2, 10.0), 2: (1.2, 10.0)}},
    # Grid charge window with sun: charge counts as PV up to the step's PV (0.2 of every 0.5), then export
    {"name": "origin_sunny_charge", "soc": 0.0, "seed": (0.0, 0.0), "pv": [(0, 60, 2.4)], "load": 0.0, "charge": [(0, 60, 10.0)], "export": [(60, 120)], "end": 120,
     "expect": {0: (6.0, 0.0), 1: (2.4, 3.6), 2: (2.4, 3.6)}},
]


def setup_budget_case(my_predbat, case):
    """Configure my_predbat for one BUDGET_CASES row, returns the run_prediction arguments"""
    minutes_now = FIXTURE_MINUTES_NOW
    reset_net_settlement_base(my_predbat, minutes_now)
    my_predbat.soc_max = 10.0
    my_predbat.soc_kw = case["soc"]
    my_predbat.reserve = 0.0
    my_predbat.best_soc_min = 0.0
    my_predbat.inverter_loss = 1.0
    my_predbat.battery_loss = 1.0
    my_predbat.battery_loss_discharge = 1.0
    my_predbat.inverter_limit = 20 / 60.0
    my_predbat.export_limit = 20 / 60.0
    for attr in ("battery_rate_max_charge", "battery_rate_max_discharge", "battery_rate_max_export", "battery_rate_max_charge_dc", "charge_rate_now", "discharge_rate_now"):
        setattr(my_predbat, attr, 6 / 60.0)
    my_predbat.battery_rate_max_scaling = 1.0
    my_predbat.battery_rate_max_scaling_discharge = 1.0
    my_predbat.battery_rate_min = 0.0
    my_predbat.export_budget_cap_kwh = 10.0
    pv_step = {}
    load_step = {}
    for minute in range(0, my_predbat.forecast_minutes, 5):
        pv_kw = 0.0
        for start, end, kw in case["pv"]:
            if start <= minute < end:
                pv_kw = kw
        pv_step[minute] = pv_kw / 12.0
        load_step[minute] = case["load"] / 12.0
    charge_window = [{"start": minutes_now + start, "end": minutes_now + end, "average": 10.0} for start, end, _ in case["charge"]]
    charge_limit = [limit for _, _, limit in case["charge"]]
    export_window = [{"start": minutes_now + start, "end": minutes_now + end, "average": 50.0} for start, end in case["export"]]
    export_limits = [unpack_export_limit(0.0) for _ in case["export"]]
    return {"pv_step": pv_step, "load_step": load_step, "charge_limit": charge_limit, "charge_window": charge_window, "export_window": export_window, "export_limits": export_limits, "end_record": case["end"]}


def run_budget_case_python(my_predbat, case, mode, step=5, save=None):
    """Run one BUDGET_CASES row through the Python engine with the given mode, returns (result, prediction)"""
    args = setup_budget_case(my_predbat, case)
    my_predbat.export_budget_mode = mode
    my_predbat.export_budget_seed = case["seed"] if mode else None
    my_predbat.prediction_kernel_enable = False
    pv, load = args["pv_step"], args["load_step"]
    prediction = Prediction(my_predbat, pv, pv, load, load, pv, load)
    result = prediction.run_prediction(args["charge_limit"], args["charge_window"], args["export_window"], args["export_limits"], PV_SCENARIO_NOMINAL, args["end_record"], save=save, step=step, cache=False)
    return result, prediction


def test_budget_engine_cases(my_predbat):
    """Hand-computed export and final SoC for every case and mode"""
    failed = False
    for case in BUDGET_CASES:
        for mode, (expect_export, expect_soc) in case["expect"].items():
            result, _ = run_budget_case_python(my_predbat, case, mode)
            export_kwh, final_soc = result[3], result[5]
            if abs(export_kwh - expect_export) > 1e-6 or abs(final_soc - expect_soc) > 1e-6:
                print("ERROR: export_budget case {} mode {}: export {} soc {} expected export {} soc {}".format(case["name"], mode, export_kwh, final_soc, expect_export, expect_soc))
                failed = True
    return failed


def test_budget_parts_invariant(my_predbat):
    """pv_origin's PV part stays within [0, soc_max] and the bucket within [0, cap] across lossy random runs"""
    import random
    from tests.test_kernel_parity import apply_random_scenario, make_step_data, make_windows
    from tests.test_infra import reset_inverter, reset_rates

    failed = False
    for seed in range(20):
        rng = random.Random(seed + 4000000)
        reset_inverter(my_predbat)
        reset_rates(my_predbat, 10.0, 5.0)
        my_predbat.battery_rate_max_export = my_predbat.battery_rate_max_discharge
        apply_random_scenario(my_predbat, rng)
        pv_step, pv10_step, load_step, load10_step = make_step_data(my_predbat, rng=rng)
        charge_window = make_windows(rng, my_predbat.minutes_now, my_predbat.forecast_minutes, 2)
        charge_limit = [my_predbat.soc_max for _ in charge_window]
        export_window = make_windows(rng, my_predbat.minutes_now, my_predbat.forecast_minutes, 2)
        export_limits = [unpack_export_limit(0.0) for _ in export_window]
        for mode in (1, 2):
            my_predbat.export_budget_mode = mode
            my_predbat.export_budget_cap_kwh = 0.0
            my_predbat.export_budget_seed = (rng.uniform(0, my_predbat.soc_max), rng.uniform(0, 1))
            my_predbat.prediction_kernel_enable = False
            prediction = Prediction(my_predbat, pv_step, pv10_step, load_step, load10_step)
            prediction.run_prediction(charge_limit, charge_window, export_window, export_limits, PV_SCENARIO_NOMINAL, my_predbat.forecast_minutes, save="best", cache=False)
            for minute, value in prediction.predict_export_budget.items():
                if value < -1e-9 or value > my_predbat.soc_max + 1e-9:
                    print("ERROR: export_budget invariant seed {} mode {} minute {} value {} soc_max {}".format(seed, mode, minute, value, my_predbat.soc_max))
                    failed = True
                    break
    my_predbat.export_budget_mode = 0
    my_predbat.export_budget_seed = None
    return failed


def test_budget_fast_mode_step(my_predbat):
    """The cap holds with 10 minute steps (Python fast mode, kernel unavailable)"""
    case = BUDGET_CASES[1]
    result, _ = run_budget_case_python(my_predbat, case, 1, step=10)
    if not (0 < result[3] <= 2.0 + 1e-6):
        print("ERROR: export_budget fast mode exported {} (budget 2.0)".format(result[3]))
        return True
    return False


def test_budget_save_outputs(my_predbat):
    """save='best' records capped minutes and the planned battery export"""
    case = BUDGET_CASES[1]
    _, prediction = run_budget_case_python(my_predbat, case, 1, save="best")
    failed = False
    if abs(prediction.export_budget_planned_battery_export - 2.0) > 1e-6:
        print("ERROR: export_budget planned battery export {} expected 2.0".format(prediction.export_budget_planned_battery_export))
        failed = True
    if not prediction.export_budget_capped_minutes:
        print("ERROR: export_budget capped minutes empty for a capped export")
        failed = True
    return failed
```

Add to `run_export_budget_tests` (before the PASS print), and restore state around them:

```python
    from tests.test_kernel_parity import snapshot_scenario_state, restore_scenario_state

    state = snapshot_scenario_state(my_predbat)
    try:
        failed |= test_budget_engine_cases(my_predbat)
        failed |= test_budget_parts_invariant(my_predbat)
        failed |= test_budget_fast_mode_step(my_predbat)
        failed |= test_budget_save_outputs(my_predbat)
    finally:
        restore_scenario_state(my_predbat, state)
```

Also add `"export_budget_mode", "export_budget_cap_kwh", "export_budget_seed"` to `SCENARIO_STATE_ATTRS` in `tests/test_kernel_parity.py` (after `"net_settlement_seed"`) and set them off in `reset_net_settlement_base` (after `my_predbat.net_settlement_seed = None`):

```python
    my_predbat.export_budget_mode = 0
    my_predbat.export_budget_cap_kwh = 0.0
    my_predbat.export_budget_seed = None
```

- [ ] **Step 2: Run to verify the engine tests fail**

Run: `venv/bin/python ../apps/predbat/unit_test.py --test export_budget > /tmp/eb_t2.log 2>&1; grep -E "ERROR|PASS|Traceback" /tmp/eb_t2.log | head -20`
Expected: `ERROR: export_budget case ... mode 1 ...` lines (the engine ignores the mode) and an `AttributeError` for `predict_export_budget`. Mode-0 rows must already match — if a mode-0 row fails, the hand-computed setup is wrong; print `prediction.predict_state` for that case to see which branch (`f+`, `f-`, eco) ran before touching the engine.

- [ ] **Step 3: Wire the attributes**

`apps/predbat/prediction.py` imports (top, beside `net_settlement_value`):

```python
from export_budget import EXPORT_BUDGET_OFF, EXPORT_BUDGET_PV_EQUIVALENT, export_budget_battery_export_allowed, export_budget_update
```

In `Prediction.__init__`, right after `self.net_settlement_seed = getattr(base, "net_settlement_seed", None)`:

```python
            self.export_budget_mode = getattr(base, "export_budget_mode", EXPORT_BUDGET_OFF)
            self.export_budget_cap_kwh = getattr(base, "export_budget_cap_kwh", 0.0)
            self.export_budget_seed = getattr(base, "export_budget_seed", None)
```

`apps/predbat/predbat.py`, after `self.net_settlement_seed = None` in the defaults:

```python
        self.export_budget_mode = 0
        self.export_budget_cap_kwh = 0.0
        self.export_budget_seed = None
        self.export_budget_noncompliant_kwh = 0.0
        self.export_budget_replay_steps = 0
        self.export_budget_planned_battery_export = 0.0
        self.export_budget_capped_minutes = []
        self.predict_export_budget = {}
```

- [ ] **Step 4: Initialise the state in `run_prediction`**

Immediately after the net settlement seed block (`if net_window > 0 and net_seed and ...: net_window_id, ... = net_seed`):

```python
        # Export energy budget (export_budget_mode, see export_budget.py): pv_equivalent tracks a bucket of
        # exportable energy, pv_origin splits the stored energy into a PV part and a grid part. Starts from
        # the measured history (Fetch.update_export_budget_seed); without a seed nothing is exportable.
        budget_mode = self.export_budget_mode
        budget_cap = self.export_budget_cap_kwh if self.export_budget_cap_kwh > 0 else self.soc_max
        budget_seed = self.export_budget_seed if budget_mode else None
        budget_bucket = budget_seed[0] if budget_seed else 0.0
        budget_pv_part = soc * budget_seed[1] if budget_seed else 0.0
        budget_grid_part = soc - budget_pv_part
        budget_stored_to_ac = battery_loss_discharge * inverter_loss
        predict_export_budget = {}
        export_budget_capped_minutes = []
        planned_battery_export = 0.0
```

- [ ] **Step 5: Flag forced-export steps**

At the top of the per-step body (right after `prev_soc = soc`) add `budget_forced = False`. As the first line inside `if not set_export_freeze_only and export_window_active and export_mode_now == EXPORT_MODE_TARGET and (soc > discharge_min):` add:

```python
                budget_forced = True
```

- [ ] **Step 6: Apply the cap before the SoC update**

Directly above the `# Adjust battery soc` comment (after the "Export limit, clip PV output" block):

```python
            # Export energy budget - in a forced export step the battery may only export what the budget allows;
            # whatever serves on-site load is never capped
            budget_house_frac = 1.0
            if budget_mode and battery_draw > 0:
                battery_ac = battery_draw * inverter_loss
                house_from_battery_ac = min(battery_ac, max(load_yesterday - pv_ac, 0.0))
                battery_export_ac = battery_ac - house_from_battery_ac
                if budget_forced and battery_export_ac > 0:
                    allowed = export_budget_battery_export_allowed(budget_mode, budget_bucket, budget_pv_part, budget_grid_part, pv_now, max(pv_ac - load_yesterday, 0.0), house_from_battery_ac, budget_stored_to_ac)
                    if battery_export_ac > allowed:
                        battery_draw -= (battery_export_ac - allowed) / inverter_loss
                        battery_ac = battery_draw * inverter_loss
                        battery_export_ac = allowed
                        if save:
                            export_budget_capped_minutes.append(minute_absolute)
                budget_house_frac = house_from_battery_ac / battery_ac if battery_ac > 0 else 1.0
                if record:
                    planned_battery_export += battery_export_ac
            budget_soc_before = soc
```

- [ ] **Step 7: Advance the state after the final grid balance**

Right after the block that ends with `diff += car_gone_kwh` (the "Work out left over energy after battery adjustment" block):

```python
            if budget_mode:
                budget_export = 0.0
                if diff < 0:
                    budget_export = max(0.0, -diff - car_load_energy_bypass) if not car_energy_reported_load else -diff
                budget_bucket, budget_pv_part, budget_grid_part = export_budget_update(
                    budget_mode, budget_bucket, budget_pv_part, budget_grid_part, budget_soc_before, soc, max(-battery_draw, 0.0), pv_now, budget_house_frac, budget_export, budget_cap
                )
                if save:
                    predict_export_budget[minute] = round(budget_bucket if budget_mode == EXPORT_BUDGET_PV_EQUIVALENT else budget_pv_part, 4)
```

In the `if self.debug_enable or save:` block after the loop (next to `self.predict_soc = predict_soc`):

```python
            self.predict_export_budget = predict_export_budget
            self.export_budget_capped_minutes = export_budget_capped_minutes
            self.export_budget_planned_battery_export = round(planned_battery_export, 4)
```

`apps/predbat/plan.py` `run_prediction`, inside `if save == "best" or save == "compare" or save == "yesterday":`:

```python
                self.predict_export_budget = pred.predict_export_budget
                self.export_budget_capped_minutes = pred.export_budget_capped_minutes
                self.export_budget_planned_battery_export = pred.export_budget_planned_battery_export
```

- [ ] **Step 8: Run the tests**

Run: `venv/bin/python ../apps/predbat/unit_test.py --test export_budget > /tmp/eb_t2.log 2>&1; grep -E "ERROR|PASS|Traceback" /tmp/eb_t2.log | head -20`
Expected: `PASS`. Then the existing Python model and parity suites must be untouched with the mode off:
`venv/bin/python ../apps/predbat/unit_test.py --test model --test kernel_parity > /tmp/eb_t2b.log 2>&1; grep -E "PASSED|FAILED|ERROR" /tmp/eb_t2b.log | tail -5` → both PASSED.

- [ ] **Step 9: Commit**

```bash
git add apps/predbat/prediction.py apps/predbat/plan.py apps/predbat/predbat.py apps/predbat/tests/test_export_budget.py apps/predbat/tests/test_kernel_parity.py
git commit -m "feat(export-budget): cap forced battery export in the Python prediction engine

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: C++ kernel mirror and parity

**Files:**
- Modify: `apps/predbat/prediction_kernel.cpp` — ABI/parity defines (~line 57/70); inline helpers after `pk_net_settlement_value`; `struct PkContext` tail (after `net_seed_applied`); `pk_run_one` init (after the net seed block), step start, forced-export branch (`if (!c->set_export_freeze_only && export_window_active && export_mode_now == PK_EXPORT_MODE_TARGET && (soc > discharge_min)) {`, ~line 1066), before `// Adjust battery soc` (~line 1332), after the `car_gone_kwh` diff block (~line 1383)
- Modify: `apps/predbat/prediction_kernel.py` — `KERNEL_ABI_VERSION`/`KERNEL_PARITY_REVISION`, `PkContext._fields_` tail, `create_kernel_context`
- Test: `apps/predbat/tests/test_kernel_parity.py`

**Interfaces:**
- Consumes: Task 2 attributes and `BUDGET_CASES`, `setup_budget_case` from `tests/test_export_budget.py`.
- Produces: kernel results identical to the Python engine for every mode; `run_export_budget_parity_tests(my_predbat) -> bool`.

- [ ] **Step 1: Write the failing parity tests**

In `tests/test_kernel_parity.py` add (import inside the function to avoid a circular import, since `test_export_budget` imports this module):

```python
def run_export_budget_parity_tests(my_predbat):
    """Every export budget case and mode through both engines and all PV scenarios, returns True on failure"""
    from tests.test_export_budget import BUDGET_CASES, setup_budget_case

    print("**** Running export budget parity tests ****")
    failed = False
    state = snapshot_scenario_state(my_predbat)
    try:
        for case in BUDGET_CASES:
            for mode in (0, 1, 2):
                for net_window in (0, 60):
                    args = setup_budget_case(my_predbat, case)
                    my_predbat.export_budget_mode = mode
                    my_predbat.export_budget_seed = case["seed"] if mode else None
                    my_predbat.metric_net_settlement_window_minutes = net_window
                    pv, load = args["pv_step"], args["load_step"]
                    pv10 = {m: v * 0.5 for m, v in pv.items()}
                    pv90 = {m: v * 1.5 for m, v in pv.items()}
                    for scenario in (PV_SCENARIO_NOMINAL, PV_SCENARIO_PV10, PV_SCENARIO_PV90):
                        failed |= dual_run(
                            "budget_{}_m{}_n{}_s{}".format(case["name"], mode, net_window, scenario), my_predbat, pv, pv10, load, load, args["charge_limit"], args["charge_window"], args["export_window"], [0.0 for _ in args["export_window"]], scenario, args["end_record"], pv90_step=pv90, load90_step=load
                        )
        # Seed present but mode off must be ignored by both engines
        args = setup_budget_case(my_predbat, BUDGET_CASES[1])
        my_predbat.export_budget_mode = 0
        my_predbat.export_budget_seed = (5.0, 1.0)
        failed |= dual_run("budget_seed_mode_off", my_predbat, args["pv_step"], args["pv_step"], args["load_step"], args["load_step"], [], [], args["export_window"], [0.0], PV_SCENARIO_NOMINAL, args["end_record"])
    finally:
        restore_scenario_state(my_predbat, state)
    if not failed:
        print("PASS")
    return failed
```

(`dual_run` unpacks export limits itself, so pass the raw `0.0` percentages.)

Call it from `run_edge_case_tests` after `failed |= run_net_settlement_edge_tests(my_predbat)`:

```python
    failed |= run_export_budget_parity_tests(my_predbat)
```

Extend `run_random_sweep_tests` after the net settlement block (before its `if failed: ... break`), drawing from a separate generator so existing scenarios are unchanged:

```python
        # The same configuration with an export budget. Own generator, so every scenario above is unchanged.
        rng_budget = random.Random(seed + 3000000)
        my_predbat.export_budget_mode = rng_budget.choice([1, 2])
        my_predbat.export_budget_cap_kwh = rng_budget.choice([0.0, round(rng_budget.uniform(0.5, my_predbat.soc_max), 2)])
        my_predbat.export_budget_seed = rng_budget.choice([None, (round(rng_budget.uniform(0, my_predbat.soc_max), 3), round(rng_budget.uniform(0, 1), 3))])
        my_predbat.metric_net_settlement_window_minutes = rng_budget.choice([0, 0, 60])
        budget_scenario = rng_budget.choice([PV_SCENARIO_NOMINAL, PV_SCENARIO_PV10, PV_SCENARIO_PV90])
        failed |= dual_run(
            "random_{}_budget{}_s{}".format(seed, my_predbat.export_budget_mode, budget_scenario), my_predbat, pv_step, pv10_step, load_step, load10_step, charge_limit, charge_window, export_window, export_limits, budget_scenario, end_record, pv90_step=pv90_step, load90_step=load90_step
        )
        my_predbat.export_budget_mode = 0
        my_predbat.export_budget_cap_kwh = 0.0
        my_predbat.export_budget_seed = None
        my_predbat.metric_net_settlement_window_minutes = 0
```

- [ ] **Step 2: Run to verify it fails**

Run: `venv/bin/python ../apps/predbat/unit_test.py --test kernel_parity > /tmp/eb_t3.log 2>&1; grep -E "ERROR|PASS|passed" /tmp/eb_t3.log | head -20`
Expected: `ERROR: Scenario budget_origin_night_charge_m1_... mismatch on export_kwh` (kernel ignores the mode).

- [ ] **Step 3: Extend the context struct (both sides) and bump versions**

`prediction_kernel.cpp`: change the defines and add notes:

```cpp
// ABI 1010 (local fork): PkContext gained export_budget_mode, export_budget_cap and the export budget seed at the end.
#define PK_ABI_VERSION 1010
```
```cpp
// Parity 1018 (local fork): optional export energy budget (export_budget_mode) caps forced battery export, mirroring export_budget.py.
#define PK_PARITY_REVISION 1018
```

At the end of `struct PkContext` (after `double net_seed_applied;`):

```cpp
    int32_t export_budget_mode;           // 0 off, 1 pv_origin, 2 pv_equivalent
    double export_budget_cap;             // kWh, resolved (soc_max when not configured)
    double export_budget_seed_bucket;     // pv_equivalent bucket at minutes_now
    double export_budget_seed_pv_share;   // pv_origin share of the stored energy that is PV
```

`prediction_kernel.py`: set `KERNEL_ABI_VERSION = 1010`, `KERNEL_PARITY_REVISION = 1018` (update the comment above them to mention the export budget), append to `PkContext._fields_`:

```python
        ("export_budget_mode", ctypes.c_int32),
        ("export_budget_cap", ctypes.c_double),
        ("export_budget_seed_bucket", ctypes.c_double),
        ("export_budget_seed_pv_share", ctypes.c_double),
```

and in `create_kernel_context` after the net seed lines:

```python
        ctx.export_budget_mode = int(getattr(pred, "export_budget_mode", 0) or 0)
        budget_cap = getattr(pred, "export_budget_cap_kwh", 0.0) or 0.0
        ctx.export_budget_cap = budget_cap if budget_cap > 0 else pred.soc_max
        budget_seed = getattr(pred, "export_budget_seed", None) if ctx.export_budget_mode else None
        ctx.export_budget_seed_bucket, ctx.export_budget_seed_pv_share = budget_seed if budget_seed else (0.0, 0.0)
```

- [ ] **Step 4: Add the inline helpers (mirror of export_budget.py)**

After `pk_net_settlement_value`:

```cpp
// Export energy budget - mirror of export_budget.py (export_budget_battery_export_allowed / export_budget_update)
#define PK_EXPORT_BUDGET_PV_EQUIVALENT 2

inline double pk_export_budget_allowed(int32_t mode, double bucket, double pv_part, double grid_part, double pv_now, double pv_direct_export, double house_from_battery_ac, double stored_to_ac)
{
    if (mode == PK_EXPORT_BUDGET_PV_EQUIVALENT) {
        return std::max(bucket + pv_now - pv_direct_export, 0.0);
    }
    const double house_stored = stored_to_ac > 0 ? house_from_battery_ac / stored_to_ac : 0.0;
    const double pv_left = std::max(pv_part - std::max(house_stored - grid_part, 0.0), 0.0);
    return pv_left * stored_to_ac;
}

inline void pk_export_budget_update(int32_t mode, double &bucket, double &pv_part, double &grid_part, double soc_before, double soc_after, double charge_kwh, double pv_now, double house_frac, double export_kwh, double cap)
{
    if (mode == PK_EXPORT_BUDGET_PV_EQUIVALENT) {
        bucket = std::min(std::max(bucket + pv_now - export_kwh, 0.0), cap);
        return;
    }
    const double delta = soc_after - soc_before;
    if (delta > 0) {
        const double pv_frac = charge_kwh > 0 ? std::min(charge_kwh, pv_now) / charge_kwh : 0.0;
        pv_part += delta * pv_frac;
        grid_part += delta * (1.0 - pv_frac);
    } else if (delta < 0) {
        const double removed = -delta;
        const double removed_house = removed * house_frac;
        const double removed_export = removed - removed_house;
        const double from_grid = std::min(grid_part, removed_house);
        grid_part -= from_grid;
        pv_part = std::max(pv_part - (removed_house - from_grid), 0.0);
        const double from_pv = std::min(pv_part, removed_export);
        pv_part -= from_pv;
        grid_part = std::max(grid_part - (removed_export - from_pv), 0.0);
    }
    const double total = pv_part + grid_part;
    if (total > 0) {
        const double scale = soc_after / total;
        pv_part *= scale;
        grid_part *= scale;
    } else {
        pv_part = 0.0;
        grid_part = soc_after;
    }
}
```

- [ ] **Step 5: Mirror the engine changes in `pk_run_one`**

After the net seed block (before `for (int32_t k = 0; ...`):

```cpp
    // Export energy budget state - prediction.py run_prediction budget block
    const int32_t budget_mode = c->export_budget_mode;
    const double budget_cap = c->export_budget_cap;
    double budget_bucket = budget_mode ? c->export_budget_seed_bucket : 0.0;
    double budget_pv_part = budget_mode ? soc * c->export_budget_seed_pv_share : 0.0;
    double budget_grid_part = soc - budget_pv_part;
    const double budget_stored_to_ac = battery_loss_discharge * inverter_loss;
```

(If `battery_loss_discharge`/`inverter_loss` are declared after this point, move the block below their declarations; it must precede the loop.)

At the top of the loop body: `bool budget_forced = false;`. First line inside the forced-export `if`: `budget_forced = true;`.

Before `// Adjust battery soc`:

```cpp
        // Export energy budget - cap forced battery export (prediction.py)
        double budget_house_frac = 1.0;
        if (budget_mode && battery_draw > 0) {
            double battery_ac = battery_draw * inverter_loss;
            const double house_from_battery_ac = std::min(battery_ac, std::max(load_yesterday - pv_ac, 0.0));
            const double battery_export_ac = battery_ac - house_from_battery_ac;
            if (budget_forced && battery_export_ac > 0) {
                const double allowed = pk_export_budget_allowed(budget_mode, budget_bucket, budget_pv_part, budget_grid_part, pv_now, std::max(pv_ac - load_yesterday, 0.0), house_from_battery_ac, budget_stored_to_ac);
                if (battery_export_ac > allowed) {
                    battery_draw -= (battery_export_ac - allowed) / inverter_loss;
                    battery_ac = battery_draw * inverter_loss;
                }
            }
            budget_house_frac = battery_ac > 0 ? house_from_battery_ac / battery_ac : 1.0;
        }
        const double budget_soc_before = soc;
```

After the `if (car_gone_kwh != 0) { diff += car_gone_kwh; }` block:

```cpp
        if (budget_mode) {
            double budget_export = 0.0;
            if (diff < 0) {
                budget_export = !c->car_energy_reported_load ? std::max(0.0, -diff - car_load_energy_bypass) : -diff;
            }
            pk_export_budget_update(budget_mode, budget_bucket, budget_pv_part, budget_grid_part, budget_soc_before, soc, std::max(-battery_draw, 0.0), pv_now, budget_house_frac, budget_export, budget_cap);
        }
```

Check the float expression order matches `prediction.py` term by term (Python `max(0.0, -diff - x)` ≡ C++ `std::max(0.0, -diff - x)`).

- [ ] **Step 6: Rebuild and run parity**

```bash
(cd ../apps/predbat && bash build_kernel.sh) > /tmp/eb_build.log 2>&1; tail -1 /tmp/eb_build.log
venv/bin/python ../apps/predbat/unit_test.py --test kernel_parity --test model_kernel --test export_budget > /tmp/eb_t3.log 2>&1; grep -E "ERROR|PASSED|FAILED|budget configurations|Random sweep ran" /tmp/eb_t3.log | tail -10
```
Expected: all three PASSED, no ERROR lines. On a mismatch, the first `ERROR: Scenario <name> mismatch on <field>` names the case; diff the Python and C++ blocks for that branch line by line before changing anything else.

- [ ] **Step 7: Commit**

```bash
git add apps/predbat/prediction_kernel.cpp apps/predbat/prediction_kernel.py apps/predbat/tests/test_kernel_parity.py
git commit -m "feat(export-budget): mirror the export budget in the C++ kernel (ABI 1010, parity 1018)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Config, validation and the per-cycle seed

**Files:**
- Modify: `apps/predbat/config.py` — `APPS_SCHEMA`, after `"metric_net_settlement_window_minutes"`
- Modify: `apps/predbat/fetch.py` — imports; reset block next to `self.net_settlement_seed = None` (~line 986); config parse after the net settlement parse (~line 3335); new method `update_export_budget_seed`
- Modify: `apps/predbat/predbat.py` — `update_pred`, after `self.check_export_more_solar_effective()`
- Modify: `apps/predbat/annual.py` — `reset_sample_state` (after `predbat.net_settlement_seed = None`)
- Modify: `apps/predbat/output.py` — yesterday simulation save/fake/restore (next to the three `net_settlement_seed` lines)
- Test: `apps/predbat/tests/test_export_budget.py`

**Interfaces:**
- Consumes: Task 1 `parse_export_budget_mode`, `export_budget_replay`, `EXPORT_BUDGET_MODE_NAMES`.
- Produces: `Fetch.update_export_budget_seed()` setting `export_budget_seed`, `export_budget_noncompliant_kwh`, `export_budget_replay_steps`; validated `export_budget_mode` / `export_budget_cap_kwh`.

- [ ] **Step 1: Write the failing tests**

Append to `tests/test_export_budget.py` and call from `run_export_budget_tests` inside the snapshot/restore block:

```python
def test_config_parse(my_predbat):
    """apps.yaml parsing: valid modes, invalid mode -> off with Warn, invalid cap -> default"""
    failed = False
    for value, expect_mode in (("pv_origin", 1), ("pv_equivalent", 2), ("off", 0), ("bogus", 0)):
        my_predbat.args["export_budget_mode"] = value
        my_predbat.args["export_budget_cap_kwh"] = "abc" if value == "bogus" else 5.0
        my_predbat.fetch_config_options()
        if my_predbat.export_budget_mode != expect_mode:
            print("ERROR: export_budget config {} parsed as {} expected {}".format(value, my_predbat.export_budget_mode, expect_mode))
            failed = True
        expect_cap = 0.0 if value == "bogus" else 5.0
        if my_predbat.export_budget_cap_kwh != expect_cap:
            print("ERROR: export_budget cap for {} parsed as {} expected {}".format(value, my_predbat.export_budget_cap_kwh, expect_cap))
            failed = True
    my_predbat.args.pop("export_budget_mode", None)
    my_predbat.args.pop("export_budget_cap_kwh", None)
    my_predbat.fetch_config_options()
    return failed


def test_seed_hook(my_predbat):
    """update_export_budget_seed replays the loaded history, and is a no-op with the mode off"""
    failed = False
    n = 12
    my_predbat.pv_today = cumulative([1.0] * n)
    my_predbat.export_today = cumulative([0.2] * n)
    my_predbat.import_today = cumulative([0.0] * n)
    my_predbat.load_minutes = cumulative([0.0] * n)
    my_predbat.soc_max = 10.0
    my_predbat.export_budget_cap_kwh = 0.0
    my_predbat.export_budget_mode = 2
    my_predbat.update_export_budget_seed()
    if not my_predbat.export_budget_seed or abs(my_predbat.export_budget_seed[0] - 9.6) > 1e-9 or my_predbat.export_budget_replay_steps != n:
        print("ERROR: export_budget seed hook gave {} steps {}".format(my_predbat.export_budget_seed, my_predbat.export_budget_replay_steps))
        failed = True
    my_predbat.export_budget_mode = 0
    my_predbat.update_export_budget_seed()
    if my_predbat.export_budget_seed is not None:
        print("ERROR: export_budget seed hook with mode off left {}".format(my_predbat.export_budget_seed))
        failed = True
    return failed
```

Add `"pv_today", "export_today", "import_today", "load_minutes", "soc_max", "args"` handling: these tests mutate shared state, so wrap them in their own save/restore of those attributes (`saved = {a: copy.deepcopy(getattr(my_predbat, a, None)) for a in (...)}` and restore in `finally`), the way `run_net_settlement_today_cost_tests` does.

- [ ] **Step 2: Run to verify it fails**

Run: `venv/bin/python ../apps/predbat/unit_test.py --test export_budget > /tmp/eb_t4.log 2>&1; grep -E "ERROR|PASS|Traceback|AttributeError" /tmp/eb_t4.log | head`
Expected: config parse errors (mode stays 0) and `AttributeError: ... 'update_export_budget_seed'`.

- [ ] **Step 3: Implement config parsing and the hook**

`config.py` `APPS_SCHEMA`:

```python
    "export_budget_mode": {"type": "string", "allowed": ["off", "pv_origin", "pv_equivalent"]},
    "export_budget_cap_kwh": {"type": "float", "zero": True},
```

`fetch.py` imports: `from export_budget import EXPORT_BUDGET_OFF, EXPORT_BUDGET_MODE_NAMES, parse_export_budget_mode, export_budget_replay`.

Reset block (next to `self.net_settlement_seed = None`):

```python
        self.export_budget_seed = None
        self.export_budget_noncompliant_kwh = 0.0
        self.export_budget_replay_steps = 0
```

Config parse, after the net settlement parse lines:

```python
        budget_arg = self.get_arg("export_budget_mode", "off")
        budget_mode = parse_export_budget_mode(budget_arg)
        if budget_mode is None:
            self.log("Warn: export_budget_mode {} must be one of {} - export energy budget disabled".format(budget_arg, ", ".join(EXPORT_BUDGET_MODE_NAMES)))
            budget_mode = EXPORT_BUDGET_OFF
        self.export_budget_mode = budget_mode
        cap_arg = self.get_arg("export_budget_cap_kwh", 0) or 0
        try:
            budget_cap = float(cap_arg)
        except (TypeError, ValueError):
            budget_cap = -1.0
        if budget_cap < 0:
            self.log("Warn: export_budget_cap_kwh {} must be a positive number of kWh - using the battery size".format(cap_arg))
            budget_cap = 0.0
        self.export_budget_cap_kwh = budget_cap
        if budget_mode:
            mode_name = [name for name, value in EXPORT_BUDGET_MODE_NAMES.items() if value == budget_mode][0]
            self.log("Export energy budget enabled in {} mode".format(mode_name))
```

If `get_arg` turns the string `"off"` into `False`, `parse_export_budget_mode(False)` already returns off — do not special-case it.

New method in `Fetch` (place after `today_cost` callers are irrelevant; put it right after `fetch_sensor_data`):

```python
    def update_export_budget_seed(self):
        """Replay the measured history to find where the export energy budget stands now.

        Runs after fetch_inverter_data() because the budget cap and the pv_origin parts need soc_max.
        """
        self.export_budget_seed = None
        self.export_budget_noncompliant_kwh = 0.0
        self.export_budget_replay_steps = 0
        if not self.export_budget_mode:
            return
        cap = self.export_budget_cap_kwh if self.export_budget_cap_kwh > 0 else self.soc_max
        seed, noncompliant, steps = export_budget_replay(self.export_budget_mode, self.pv_today, self.export_today, self.import_today, self.load_minutes, self.soc_max, cap)
        if seed is None:
            self.log("Warn: Export energy budget has no usable pv/export/import/load history - treating nothing as exportable")
        self.export_budget_seed = seed
        self.export_budget_noncompliant_kwh = noncompliant
        self.export_budget_replay_steps = steps
```

`predbat.py` `update_pred`, right after `self.check_export_more_solar_effective()`:

```python
        self.update_export_budget_seed()
```

`annual.py` `reset_sample_state`, after `predbat.net_settlement_seed = None`: `predbat.export_budget_seed = None`.

`output.py` yesterday simulation: next to `net_settlement_seed = self.net_settlement_seed` add `export_budget_seed = self.export_budget_seed`; next to `self.net_settlement_seed = None` (fake yesterday) add `self.export_budget_seed = None`; next to `self.net_settlement_seed = net_settlement_seed` (restore) add `self.export_budget_seed = export_budget_seed`.

`compare.py` and `marginal.py`: no change (they start from the current battery state, so the live seed is correct).

- [ ] **Step 4: Run the tests**

Run: `venv/bin/python ../apps/predbat/unit_test.py --test export_budget --test kernel_parity > /tmp/eb_t4.log 2>&1; grep -E "ERROR|PASSED|FAILED" /tmp/eb_t4.log | tail -5`
Expected: both PASSED.

- [ ] **Step 5: Commit**

```bash
git add apps/predbat/config.py apps/predbat/fetch.py apps/predbat/predbat.py apps/predbat/annual.py apps/predbat/output.py apps/predbat/tests/test_export_budget.py
git commit -m "feat(export-budget): apps.yaml keys and per-cycle seed from measured history

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Visibility — `predbat.export_budget` sensor, log line, manual export note

**Files:**
- Modify: `apps/predbat/output.py` — new method `publish_export_budget`
- Modify: `apps/predbat/plan.py` — call it in the `if publish:` block after `self.publish_export_limit(...)` (~line 2330)
- Test: `apps/predbat/tests/test_export_budget.py`

**Interfaces:**
- Consumes: `export_budget_seed`, `export_budget_noncompliant_kwh`, `export_budget_replay_steps`, `export_budget_planned_battery_export`, `export_budget_capped_minutes`, `export_window_best`, `manual_export_times`, `soc_kw`, `soc_max`.
- Produces: entity `<prefix>.export_budget`; log lines `Export energy budget (...)` and `Export energy budget capped manual export ...`.

- [ ] **Step 1: Write the failing test**

```python
def test_publish_sensor(my_predbat):
    """The sensor carries the agreed state and attributes and the manual export note is logged"""
    failed = False
    my_predbat.export_budget_mode = 1
    my_predbat.export_budget_cap_kwh = 0.0
    my_predbat.soc_max = 10.0
    my_predbat.soc_kw = 8.0
    my_predbat.export_budget_seed = (0.0, 0.25)
    my_predbat.export_budget_noncompliant_kwh = 0.4
    my_predbat.export_budget_replay_steps = 2016
    my_predbat.export_budget_planned_battery_export = 1.5
    start = my_predbat.minutes_now + 60
    my_predbat.export_window_best = [{"start": start, "end": start + 30, "average": 50}]
    my_predbat.manual_export_times = [start]
    my_predbat.export_budget_capped_minutes = [start + 10]
    my_predbat.publish_export_budget()
    entity = my_predbat.prefix + ".export_budget"
    state = my_predbat.get_state_wrapper(entity)
    attributes = my_predbat.get_state_wrapper(entity, attribute="all") or {}
    attributes = attributes.get("attributes", attributes)
    if state is None or abs(float(state) - 2.0) > 1e-6:
        print("ERROR: export_budget sensor state {} expected 2.0".format(state))
        failed = True
    for key, value in (("mode", "pv_origin"), ("pv_part_kwh", 2.0), ("grid_part_kwh", 6.0), ("cap", 10.0), ("planned_battery_export_kwh", 1.5), ("noncompliant_export_kwh", 0.4)):
        if attributes.get(key) != value:
            print("ERROR: export_budget attribute {} = {} expected {}".format(key, attributes.get(key), value))
            failed = True
    return failed
```

Check how other tests read back a dashboard item before running (e.g. `grep -n "get_state_wrapper(.*attribute=\"all\"" apps/predbat/tests/*.py | head -3`); adjust the two read-back lines to that pattern if it differs.

- [ ] **Step 2: Run to verify it fails**

Run: `venv/bin/python ../apps/predbat/unit_test.py --test export_budget > /tmp/eb_t5.log 2>&1; grep -E "ERROR|PASS|AttributeError" /tmp/eb_t5.log | head`
Expected: `AttributeError: ... 'publish_export_budget'`.

- [ ] **Step 3: Implement**

`output.py` (import `EXPORT_BUDGET_PV_EQUIVALENT, EXPORT_BUDGET_MODE_NAMES` from `export_budget`):

```python
    def publish_export_budget(self):
        """Publish <prefix>.export_budget: battery energy the export energy budget lets Predbat export now"""
        if not self.export_budget_mode:
            return
        mode_name = [name for name, value in EXPORT_BUDGET_MODE_NAMES.items() if value == self.export_budget_mode][0]
        cap = self.export_budget_cap_kwh if self.export_budget_cap_kwh > 0 else self.soc_max
        seed = self.export_budget_seed
        attributes = {
            "friendly_name": "Export energy budget",
            "state_class": "measurement",
            "unit_of_measurement": "kWh",
            "icon": "mdi:transmission-tower-export",
            "mode": mode_name,
            "cap": dp2(cap),
            "planned_battery_export_kwh": dp2(self.export_budget_planned_battery_export),
            "noncompliant_export_kwh": dp2(self.export_budget_noncompliant_kwh),
            "history_steps": self.export_budget_replay_steps,
        }
        if self.export_budget_mode == EXPORT_BUDGET_PV_EQUIVALENT:
            state = seed[0] if seed else 0.0
        else:
            pv_part = self.soc_kw * (seed[1] if seed else 0.0)
            state = pv_part
            attributes["pv_part_kwh"] = dp2(pv_part)
            attributes["grid_part_kwh"] = dp2(self.soc_kw - pv_part)
        self.dashboard_item(self.prefix + ".export_budget", state=dp2(state), attributes=attributes)
        self.log(
            "Export energy budget ({}): {} kWh exportable now, planned battery export {} kWh, non-compliant export in the last {} days {} kWh".format(
                mode_name, dp2(state), dp2(self.export_budget_planned_battery_export), dp1(self.export_budget_replay_steps * 5 / (24 * 60)), dp2(self.export_budget_noncompliant_kwh)
            )
        )
        capped = set(self.export_budget_capped_minutes)
        for window in self.export_window_best:
            if window["start"] in self.manual_export_times and any(window["start"] <= minute < window["end"] for minute in capped):
                self.log("Export energy budget capped manual export {} - {}: the budget does not allow the full export".format(self.time_abs_str(window["start"]), self.time_abs_str(window["end"])))
```

`plan.py`, in the `if publish:` block, after `self.publish_export_limit(self.export_window_best, self.export_limits_best, best=True)`:

```python
                self.publish_export_budget()
```

- [ ] **Step 4: Run the tests**

Run: `venv/bin/python ../apps/predbat/unit_test.py --test export_budget > /tmp/eb_t5.log 2>&1; grep -E "ERROR|PASS|capped manual" /tmp/eb_t5.log | head`
Expected: `PASS` and one `Export energy budget capped manual export` line.

- [ ] **Step 5: Commit**

```bash
git add apps/predbat/output.py apps/predbat/plan.py apps/predbat/tests/test_export_budget.py
git commit -m "feat(export-budget): publish predbat.export_budget and log capped manual exports

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Docs, quality gates, off = unchanged, mutation check

**Files:**
- Modify: `docs/energy-rates.md` (new section at the end)
- Modify: `.cspell/custom-dictionary-workspace.txt` (only words CSpell flags)

- [ ] **Step 1: Write the docs section**

Append to `docs/energy-rates.md`:

```markdown
## Export energy budget

Some prosumer schemes only let a household sell energy its own PV produced - for example Poland,
where energy bought from the grid to be stored may not be resold without a licence. Predbat can plan
battery exports within such a rule. Set in `apps.yaml`:

```yaml
  export_budget_mode: pv_origin   # off (default) | pv_origin | pv_equivalent
  # export_budget_cap_kwh: 7.1    # pv_equivalent only, defaults to the battery size
```

- **pv_origin** (recommended): Predbat tracks how much of the stored energy came from PV and how much
  from the grid. Charging counts as PV up to the PV produced at the time, the rest as grid. Energy the
  house (and car, iBoost) uses comes from the grid part first; only the PV part may be force exported.
- **pv_equivalent**: a bucket that PV production fills and every export (direct PV included) drains,
  capped at the battery size. The battery may force export while the bucket has energy. This can sell
  grid-charged energy when the bucket has credit, so it is the less strict reading.

Only battery-to-grid export is limited; PV surplus export and grid charging for your own use are not.
When the budget runs out during an export window the battery keeps covering the house and only the
export stops. Manual forced exports are limited too; set the mode to `off` to export without it.

Each cycle Predbat replays the last 7 days of `pv_today`, `export_today`, `import_today` and
`load_today` history to find where the budget stands, and publishes `predbat.export_budget`
(exportable kWh now, with `planned_battery_export_kwh` and `noncompliant_export_kwh` - export in the
last 7 days the rule would not have allowed).

This is a planning aid, not legal advice. Check the rules that apply to you.
```

- [ ] **Step 2: Off = unchanged against the base dump**

```bash
cd ~/Dev/batpred/.worktrees/export-energy-budget/coverage
venv/bin/python /tmp/export-budget-replay/offcheck.py /tmp/export-budget-replay/off_new.txt > /tmp/eb_offnew.log 2>&1; tail -1 /tmp/eb_offnew.log
cmp /tmp/export-budget-replay/off_base.txt /tmp/export-budget-replay/off_new.txt && echo "OFF IDENTICAL"
```
Expected: `wrote 450 scenarios` and `OFF IDENTICAL`. Any difference is a bug in an un-guarded code path; find it with `diff <(head -c 2000 ...)` per line, not by relaxing the check.

- [ ] **Step 3: Mutation check**

Temporarily make `export_budget_battery_export_allowed` return `1e9` (cap disabled), run `--test export_budget`, confirm it FAILS, revert with `git checkout -- apps/predbat/export_budget.py`. Then temporarily change `budget_seed = self.export_budget_seed if budget_mode else None` to `budget_seed = None` in `prediction.py`, run `--test export_budget`, confirm it FAILS (cases with a seed), revert with `git checkout -- apps/predbat/prediction.py`. Record both outcomes in the commit message body.

- [ ] **Step 4: Full suite and pre-commit**

```bash
./run_all --quick > /tmp/eb_runall_quick.log 2>&1; grep -E "All tests passed|FAILED|Error" /tmp/eb_runall_quick.log | tail -5
./run_all > /tmp/eb_runall_full.log 2>&1; grep -E "All tests passed|FAILED" /tmp/eb_runall_full.log | tail -5
cd .. && ./coverage/run_pre_commit > /tmp/eb_precommit.log 2>&1; tail -30 /tmp/eb_precommit.log
```
Expected: `All tests passed` for both; pre-commit clean. For CSpell failures add the flagged words (e.g. `noncompliant`) to `.cspell/custom-dictionary-workspace.txt`, re-run pre-commit and re-stage (it sorts the file). For `interrogate` failures, add the missing docstring rather than excluding. If a test unrelated to this work fails, re-run it alone on the base (`git stash` is shared — use a fresh worktree of `local/v9.3.4-deployed` instead) to prove it was already failing before blaming or fixing anything.

- [ ] **Step 5: Commit**

```bash
git add docs/energy-rates.md .cspell/custom-dictionary-workspace.txt
git commit -m "docs(export-budget): document export_budget_mode

Off = unchanged: 450 seeded scenarios identical to the base (Python, save=best, kernel).
Mutation check: disabling the cap and ignoring the seed both fail test export_budget.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Real-world check and local deployment (needs the user's go-ahead before Step 4)

**Files:**
- Create: `~/Dev/home-assistant-raspberry4/predbat/patches/export-budget.patch`, `local-patches-on-v9.3.4.patch` (the deployed base, copied from the Pi)
- Modify: `~/Dev/home-assistant-raspberry4/predbat/patches/README.md`, `~/Dev/home-assistant-raspberry4/predbat/config/apps.yaml`, `~/Dev/home-assistant-raspberry4/CLAUDE.md` (short note)

- [ ] **Step 1: Replay the 2026-10-03 snapshots**

```bash
scp raspberry4.local:/home/piomar/predbat-netsettle/snap_20261003_*.yaml /tmp/export-budget-replay/
cd ~/Dev/batpred/.worktrees/export-energy-budget/coverage
for f in /tmp/export-budget-replay/snap_20261003_*.yaml; do
  for mode in off pv_origin pv_equivalent; do
    cp "$f" /tmp/export-budget-replay/case_$mode.yaml   # then inject the mode, see below
    venv/bin/python ../apps/predbat/unit_test.py --debug_file /tmp/export-budget-replay/case_$mode.yaml > /tmp/eb_replay_$(basename $f .yaml)_$mode.log 2>&1
  done
done
```

The debug dump embeds `apps.yaml` args; inject `export_budget_mode: <mode>` into its args section before each run (find the args key with `grep -n "^[a-z_]*:" case.yaml | head` and add the line under it). Compare the `Best export window` lines across modes:

```bash
grep -h "Best export window" /tmp/eb_replay_snap_20261003_2245_*.log
```
Expected (spec): with `pv_origin` the 23:15–00:00 export of grid-charged energy shrinks to what the PV part allows (likely disappears), and the 20:00–21:00 PV export in the 20:21 snapshot stays. Record the three windows lines per snapshot in the deployment notes.

- [ ] **Step 2: Build the aarch64 kernel on the Pi and run the suite there**

```bash
cd ~/Dev/batpred/.worktrees/export-energy-budget
git diff local/v9.3.4-deployed -- apps/predbat ':!apps/predbat/prediction_kernel_lib*' > /tmp/export-budget-replay/export-budget.patch
scp /tmp/export-budget-replay/export-budget.patch raspberry4.local:/home/piomar/predbat-netsettle/
ssh raspberry4.local bash -s <<'EOF'
set -e
cd /home/piomar/predbat-netsettle
rm -rf v934-budget && cp -a v934-patched v934-budget
cd v934-budget && patch -p1 < ../export-budget.patch
cd apps/predbat && bash build_kernel.sh | tail -1
cd /home/piomar/predbat-netsettle
docker run --rm -v $PWD/v934-budget:/work -w /work/coverage --entrypoint sh nipar44/predbat_addon:latest -c \
  "pip install -q --break-system-packages -r ../requirements.txt > /work/pip.log 2>&1 || echo PIP_FAILED; PREDBAT_KERNEL_REQUIRED=1 python3 ../apps/predbat/unit_test.py --quick" > v934-budget.quick.log 2>&1; echo exit=$?
grep -E "All tests passed|FAILED" v934-budget.quick.log | tail -3
EOF
```
Expected: kernel built, `All tests passed`.

- [ ] **Step 3: Save the patches in the HA repo**

```bash
scp raspberry4.local:/home/piomar/predbat-netsettle/local-patches-on-v9.3.4.patch ~/Dev/home-assistant-raspberry4/predbat/patches/
cp /tmp/export-budget-replay/export-budget.patch ~/Dev/home-assistant-raspberry4/predbat/patches/
```
Add an `## export-budget.patch` section to `predbat/patches/README.md`: base (v9.3.4 + `local-patches-on-v9.3.4.patch`), apps.yaml keys, ABI 1010 / parity 1018, build/verify (Step 2 commands), deploy/rollback (Step 4), the replay findings from Step 1. Also note that `local-patches-on-v9.3.4.patch` replaces the v9.1.0 patches as the deployed base. Commit in `home-assistant-raspberry4` (local-only repo) with the trailer.

- [ ] **Step 4: Deploy (ask the user first — this changes the live controller)**

```bash
ssh raspberry4.local bash -s <<'EOF'
set -e
cd /home/piomar/predbat-netsettle
B=backup-v934-live-$(date +%Y%m%d); mkdir -p $B
F="annual.py compare.py config.py fetch.py output.py plan.py predbat.py prediction.py prediction_kernel.py prediction_kernel.cpp export_budget.py prediction_kernel_lib.so"
for f in $F; do docker cp predbat:/config/$f $B/$f 2>/dev/null || echo "no live $f (new file)"; done
for f in $F; do docker cp v934-budget/apps/predbat/$f predbat:/config/$f; docker exec predbat cat /config/$f | cmp - v934-budget/apps/predbat/$f; done
echo deployed
EOF
```
Then add `export_budget_mode: pv_origin` to `predbat/config/apps.yaml` (local repo and `/home/piomar/home-assistant-raspberry4/predbat/config/apps.yaml` on the Pi), restart with `cd /home/piomar/home-assistant-raspberry4 && docker compose restart predbat`, and verify:

```bash
ssh raspberry4.local 'tail -c 300000 /home/piomar/home-assistant-raspberry4/predbat/config/predbat.log | grep -a -E "Export energy budget|Prediction kernel: enabled|Warn: export_budget|stale" | tail -8'
```
Expected: `Export energy budget enabled in pv_origin mode`, `Prediction kernel: enabled and active`, an `Export energy budget (pv_origin): ...` line each cycle, no `stale` kernel warning. Rollback: copy `$B/*` back into `/config`, delete `/config/export_budget.py`, remove the apps.yaml key, restart.
