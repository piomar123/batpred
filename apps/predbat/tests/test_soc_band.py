# -----------------------------------------------------------------------------
# Predbat Home Battery System
# Copyright Trefor Southwell 2026 - All Rights Reserved
# This application maybe used for personal use only and not for commercial use
# -----------------------------------------------------------------------------
# fmt off
# pylint: disable=consider-using-f-string
# pylint: disable=line-too-long
# pylint: disable=attribute-defined-outside-init
"""Tests for the SoC band, the tiny score-only nudge towards a band of SoC (soc_band_*)."""

from const import PV_SCENARIO_NOMINAL
from prediction import Prediction
from prediction_kernel import create_kernel_context
from tests.test_infra import reset_inverter, reset_rates
from tests.test_kernel_parity import kernel_available, make_step_data, restore_scenario_state, snapshot_scenario_state

METRIC_KEEP = 8  # index of metric_keep in a run_prediction result
FINAL_METRIC = 0  # index of the cost metric in a run_prediction result
BAND_ATTRS = ["soc_band_low_percent", "soc_band_high_percent", "soc_band_weight", "soc_band_cheap_only", "soc_band_peak_scale", "soc_band_margin_hours"]


def set_two_rates(my_predbat, cheap_minutes, cheap, dear):
    """Import at cheap for the first cheap_minutes from now and dear after, export 5, then rescan so rate_min is cheap"""
    reset_rates(my_predbat, cheap, 5.0)
    for minute in range(my_predbat.minutes_now + cheap_minutes, my_predbat.forecast_minutes + my_predbat.minutes_now):
        my_predbat.rate_import[minute] = dear
    my_predbat.rate_scan(my_predbat.rate_import, print=False)


def set_dear_then_cheap(my_predbat, dear_minutes, dear, cheap):
    """Import at dear for the first dear_minutes from now and cheap after, export 5, then rescan so rate_min is cheap"""
    reset_rates(my_predbat, cheap, 5.0)
    for minute in range(my_predbat.minutes_now, my_predbat.minutes_now + dear_minutes):
        my_predbat.rate_import[minute] = dear
    my_predbat.rate_scan(my_predbat.rate_import, print=False)


def band_run(my_predbat, weight, soc_kw, end_record, low=75, high=75, cheap_only=False, peak_scale=0.0, rates=None, charge_window=None, charge_limit=None, kernel=False, soc_max=100.0, band=True, margin=0.0, keep=0.0):
    """Run one nominal prediction with the given band, returns the run_prediction result

    rates: None for a flat import of 10, a number for a flat import at that rate, (cheap_minutes, cheap, dear), or
    ("dear_first", dear_minutes, dear, cheap). band False leaves the soc_band_* attributes as they are (the defaults),
    to compare against an untouched instance. margin is soc_band_margin_hours, keep best_soc_keep.
    """
    reset_inverter(my_predbat)
    if rates is None or isinstance(rates, (int, float)):
        reset_rates(my_predbat, 10.0 if rates is None else rates, 5.0)
    elif rates[0] == "dear_first":
        set_dear_then_cheap(my_predbat, *rates[1:])
    else:
        set_two_rates(my_predbat, *rates)
    my_predbat.io_confirmed_credit = {}
    my_predbat.soc_max = soc_max
    my_predbat.best_soc_keep = keep
    my_predbat.reserve = 0.0
    my_predbat.best_soc_min = 0.0
    my_predbat.soc_kw = soc_kw
    my_predbat.set_charge_freeze = True
    my_predbat.set_reserve_enable = True
    if band:
        my_predbat.soc_band_low_percent = low
        my_predbat.soc_band_high_percent = high
        my_predbat.soc_band_weight = weight
        my_predbat.soc_band_cheap_only = cheap_only
        my_predbat.soc_band_peak_scale = peak_scale
        my_predbat.soc_band_margin_hours = margin
    pv_step, pv10_step, load_step, load10_step = make_step_data(my_predbat, pv_kw=0.0, load_kw=0.0)
    my_predbat.prediction_kernel_enable = False
    prediction = Prediction(my_predbat, pv_step, pv10_step, load_step, load10_step)
    if kernel:
        prediction.kernel_handle = create_kernel_context(prediction)
        prediction.prediction_kernel_enable = True
    return prediction.run_prediction(charge_limit or [], charge_window or [], [], [], PV_SCENARIO_NOMINAL, end_record, save=None, cache=False, export_floor=False)


def check(name, condition, detail):
    """Print an error for a failed check, returns True on failure"""
    if not condition:
        print("ERROR: soc band {}: {}".format(name, detail))
        return True
    return False


def check_keep(name, result, expected):
    """metric_keep of a result equals expected (abs 1e-6), returns True on failure"""
    return check(name, abs(result[METRIC_KEEP] - expected) < 1e-6, "metric_keep {} expected {}".format(result[METRIC_KEEP], expected))


def run_soc_band_engine_tests(my_predbat, kernel):
    """The band's size, gating and independence from cost in one engine, returns True on failure"""
    failed = False
    engine = "kernel" if kernel else "python"
    end = 240  # 4 hours
    two = (120, 10.0, 20.0)  # import 10 for 2 h, then 20

    # Off: weight 0 is identical to an instance whose soc_band_* were never touched
    snapshot = {name: getattr(my_predbat, name) for name in BAND_ATTRS}
    untouched = band_run(my_predbat, 0, 50.0, end, kernel=kernel, band=False)
    off = band_run(my_predbat, 0.0, 50.0, end, kernel=kernel)
    for name, value in snapshot.items():
        setattr(my_predbat, name, value)
    failed |= check("{} test_off_identical".format(engine), tuple(off) == tuple(untouched), "scalars {} vs {}".format(off[:11], untouched[:11]))

    # Sizes: 25 kWh off the 75 kWh band edge x 10p x 0.04 x 4 h
    failed |= check_keep("{} test_low_side".format(engine), band_run(my_predbat, 0.04, 50.0, end, kernel=kernel), 40.0)
    failed |= check_keep("{} test_high_side".format(engine), band_run(my_predbat, 0.04, 100.0, end, kernel=kernel), 40.0)
    failed |= check_keep("{} test_inside".format(engine), band_run(my_predbat, 0.04, 75.0, end, kernel=kernel), 0.0)

    # Score only: the cost metric does not move
    on = band_run(my_predbat, 0.04, 50.0, end, kernel=kernel)
    off = band_run(my_predbat, 0.0, 50.0, end, kernel=kernel)
    failed |= check("{} test_score_only".format(engine), abs(on[FINAL_METRIC] - off[FINAL_METRIC]) < 1e-6, "cost {} vs {}".format(on[FINAL_METRIC], off[FINAL_METRIC]))

    # A free import rate still nudges, at 1p
    failed |= check_keep("{} test_rate_floor".format(engine), band_run(my_predbat, 0.04, 50.0, end, rates=0.0, kernel=kernel), 4.0)

    # Cheap only: both sides count only at the cheapest rate (the first 2 h here)
    failed |= check_keep("{} test_cheap_only low".format(engine), band_run(my_predbat, 0.04, 50.0, end, cheap_only=True, rates=two, kernel=kernel), 20.0)
    failed |= check_keep("{} test_cheap_only low off".format(engine), band_run(my_predbat, 0.04, 50.0, end, cheap_only=False, rates=two, kernel=kernel), 60.0)
    failed |= check_keep("{} test_cheap_only high".format(engine), band_run(my_predbat, 0.04, 100.0, end, cheap_only=True, rates=two, kernel=kernel), 20.0)
    failed |= check_keep("{} test_cheap_only high off".format(engine), band_run(my_predbat, 0.04, 100.0, end, cheap_only=False, rates=two, kernel=kernel), 60.0)

    # The peak dial scales the low side outside the cheapest rate, only with cheap-only, never the high side
    failed |= check_keep("{} test_peak_scale low".format(engine), band_run(my_predbat, 0.04, 50.0, end, cheap_only=True, peak_scale=0.25, rates=two, kernel=kernel), 30.0)
    failed |= check_keep("{} test_peak_scale high".format(engine), band_run(my_predbat, 0.04, 100.0, end, cheap_only=True, peak_scale=0.25, rates=two, kernel=kernel), 20.0)
    failed |= check_keep("{} test_peak_scale no cheap_only".format(engine), band_run(my_predbat, 0.04, 50.0, end, cheap_only=False, peak_scale=0.25, rates=two, kernel=kernel), 60.0)

    # A flat horizon is all cheapest: both sides count everywhere
    failed |= check_keep("{} test_cheap_only_flat low".format(engine), band_run(my_predbat, 0.04, 50.0, end, cheap_only=True, peak_scale=0.25, kernel=kernel), 40.0)
    failed |= check_keep("{} test_cheap_only_flat high".format(engine), band_run(my_predbat, 0.04, 100.0, end, cheap_only=True, peak_scale=0.25, kernel=kernel), 40.0)

    # Low above high: the band is a point at the low edge
    failed |= check_keep("{} test_low_above_high below".format(engine), band_run(my_predbat, 0.04, 75.0, end, low=80, high=70, kernel=kernel), 8.0)
    failed |= check_keep("{} test_low_above_high above".format(engine), band_run(my_predbat, 0.04, 90.0, end, low=80, high=70, kernel=kernel), 16.0)

    # The margin: in the last soc_band_margin_hours before the cheapest rate starts, every kWh above best_soc_keep costs
    # weight x rate per hour instead of the band. Import 20 for 2 h, then 10 (the cheapest)
    dear = ("dear_first", 120, 20.0, 10.0)
    failed |= check_keep("{} test_margin_off".format(engine), band_run(my_predbat, 0.04, 100.0, end, cheap_only=True, peak_scale=0.25, rates=dear, kernel=kernel), 20.0)
    failed |= check_keep("{} test_margin_full".format(engine), band_run(my_predbat, 0.04, 100.0, end, cheap_only=True, peak_scale=0.25, rates=dear, margin=1, kernel=kernel), 100.0)
    failed |= check_keep("{} test_margin_low_off".format(engine), band_run(my_predbat, 0.04, 50.0, end, cheap_only=True, peak_scale=0.25, rates=dear, kernel=kernel), 30.0)
    failed |= check_keep("{} test_margin_low".format(engine), band_run(my_predbat, 0.04, 50.0, end, cheap_only=True, peak_scale=0.25, rates=dear, margin=1, kernel=kernel), 65.0)
    failed |= check_keep("{} test_margin_keep".format(engine), band_run(my_predbat, 0.04, 50.0, end, cheap_only=True, peak_scale=0.25, rates=dear, margin=1, keep=40.0, kernel=kernel), 33.0)
    failed |= check_keep("{} test_margin_longer".format(engine), band_run(my_predbat, 0.04, 50.0, end, cheap_only=True, peak_scale=0.25, rates=dear, margin=3, kernel=kernel), 100.0)
    # Cheap first, then dear to the end: no refill follows, so no margin (cheap 20 plus the dear low side x 0.25, 10)
    failed |= check_keep("{} test_margin_no_refill".format(engine), band_run(my_predbat, 0.04, 50.0, end, cheap_only=True, peak_scale=0.25, rates=two, margin=1, kernel=kernel), 30.0)
    failed |= check_keep("{} test_margin_flat".format(engine), band_run(my_predbat, 0.04, 50.0, end, cheap_only=True, peak_scale=0.25, margin=1, kernel=kernel), 40.0)
    failed |= check_keep("{} test_margin_weight_zero".format(engine), band_run(my_predbat, 0.0, 50.0, end, cheap_only=True, peak_scale=0.25, rates=dear, margin=1, kernel=kernel), 0.0)
    on = band_run(my_predbat, 0.04, 50.0, end, cheap_only=True, peak_scale=0.25, rates=dear, margin=1, kernel=kernel)
    off = band_run(my_predbat, 0.0, 50.0, end, cheap_only=True, peak_scale=0.25, rates=dear, kernel=kernel)
    failed |= check("{} test_margin_score_only".format(engine), abs(on[FINAL_METRIC] - off[FINAL_METRIC]) < 1e-6, "cost {} vs {}".format(on[FINAL_METRIC], off[FINAL_METRIC]))

    # No battery: nothing to nudge
    failed |= check_keep("{} test_no_battery".format(engine), band_run(my_predbat, 0.04, 0.0, end, soc_max=0.0, kernel=kernel), 0.0)

    # A flat rate: charging to the band early scores better than charging late, at the same cost
    end_long = 480
    my_predbat.battery_rate_max_charge = 50 / 60.0
    now = my_predbat.minutes_now
    early = band_run(my_predbat, 0.04, 20.0, end_long, charge_window=[{"start": now, "end": now + 120, "average": 10}], charge_limit=[75.0], kernel=kernel)
    my_predbat.battery_rate_max_charge = 50 / 60.0
    late = band_run(my_predbat, 0.04, 20.0, end_long, charge_window=[{"start": now + 360, "end": now + 480, "average": 10}], charge_limit=[75.0], kernel=kernel)
    failed |= check("{} test_prefers_band cost".format(engine), abs(early[FINAL_METRIC] - late[FINAL_METRIC]) < 1e-6, "cost early {} late {}".format(early[FINAL_METRIC], late[FINAL_METRIC]))
    failed |= check("{} test_prefers_band keep".format(engine), early[METRIC_KEEP] < late[METRIC_KEEP], "metric_keep early {} late {}".format(early[METRIC_KEEP], late[METRIC_KEEP]))
    return failed


def run_soc_band_tests(my_predbat):
    """Run the SoC band tests in the Python engine (and the kernel when it is built). Returns True on failure."""
    print("**** Running SoC band tests ****")
    failed = False
    state = snapshot_scenario_state(my_predbat)
    saved = {name: getattr(my_predbat, name, None) for name in BAND_ATTRS}
    saved_kernel = my_predbat.prediction_kernel_enable
    try:
        failed |= run_soc_band_engine_tests(my_predbat, kernel=False)
        available, required_failure = kernel_available()
        if available:
            # The off check compares against the band as the caller left it, so start the kernel pass from the defaults again
            for name, value in saved.items():
                setattr(my_predbat, name, value)
            failed |= run_soc_band_engine_tests(my_predbat, kernel=True)
        elif required_failure:
            print("ERROR: soc band: the prediction kernel is required but not available")
            failed = True
    finally:
        restore_scenario_state(my_predbat, state)
        for name, value in saved.items():
            setattr(my_predbat, name, value)
        my_predbat.prediction_kernel_enable = saved_kernel
    return failed
