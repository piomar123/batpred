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
