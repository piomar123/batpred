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
