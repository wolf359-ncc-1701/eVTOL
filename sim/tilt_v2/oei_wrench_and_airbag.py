"""Screen both one-engine-inoperative cases for a 1 kg cargo concept."""

import argparse
import csv
import json
import math
from dataclasses import dataclass
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from scipy.integrate import solve_ivp
from scipy.optimize import brentq


REPO = Path(__file__).resolve().parents[2]
DEFAULT_OUT = REPO.parent / "outputs" / "tilt_v2"
G = 9.80665
MASS = 4.30
WEIGHT = MASS * G
RHO = 1.225
CG = (0.65, 0.0, 0.22)
NOMINAL_RANGE = (-45.0, 90.0)
RESERVE = 0.65
DRAG_AREAS = (0.08, 0.18, 0.30)
DROP_M = 15.0
TRIGGER_M = 0.80
REACTION_DELAY_S = 0.08
PITCH_INERTIA = 0.46
TILT_INERTIA = 0.018
ACTUATOR_TORQUE_NM = 3.0
ACTUATOR_RATE_RAD_S = math.radians(120)
HINGE_OFFSET_M = 0.04
HINGE_FRICTION_NM = 0.15
ROTOR_POLAR_INERTIA = 0.015
BAG_STROKE_M = 0.10
BAG_EFFECTIVE_AREA = 0.075
BAG_VOLUME_LENGTH = 0.14
BAG_INITIAL_GAUGE_KPA = 0.20
ATM_KPA = 101.325
ADIABATIC_INDEX = 1.4


@dataclass(frozen=True)
class Rotor:
    name: str
    hub: tuple
    cg: tuple
    q_per_t_m: float
    rpm: float
    safe_range: tuple | None = None
    geometry_status: str = "nominal_conditional"

    @property
    def arm(self):
        return np.subtract(self.hub, self.cg)

    @property
    def alignment(self):
        x, _, z = self.arm
        return math.atan2(x, z)

    @property
    def limits(self):
        return np.radians(self.safe_range if self.safe_range is not None else NOMINAL_RANGE)


def load_rotors(geometry_file):
    b0 = json.loads((REPO / "sim" / "b0" / "selection_results.json").read_text(encoding="utf-8"))
    case = next(row for row in b0["references"]["diameter"] if row["d_m"] == 1.02)
    omega = case["rpm"] * 2 * math.pi / 60
    names = ("front", "rear")
    hubs = ((0.30, 0.0, 0.51), (1.00, 0.0, 0.67))
    reactions = (case["front_w"] / (omega * case["front_n"]),
                 -case["rear_w"] / (omega * case["rear_n"]))
    nominal = [Rotor(name, hub, CG, reaction, case["rpm"])
               for name, hub, reaction in zip(names, hubs, reactions)]
    if not geometry_file.is_file():
        return nominal, nominal, {"status": "nominal_conditional", "source": str(geometry_file),
                                  "reason": "Geometry summary missing"}
    summary = json.loads(geometry_file.read_text(encoding="utf-8-sig"))
    cg = tuple(summary.get("cg_m", CG))
    options = summary.get("configurations", {})
    for label in ("revision", "original"):
        config = options.get(label, {})
        overall_pass = config.get("geometry_pass") is True
        if label == "revision" and not overall_pass:
            continue
        rotors = []
        for name, reaction in zip(names, reactions):
            row = config.get(name, {})
            span = row.get("safe_interval_deg")
            if not (row.get("hover_clear") is True and span and len(span) == 2 and span[0] <= 0 <= span[1]):
                break
            limits = (max(span[0], NOMINAL_RANGE[0]), min(span[1], NOMINAL_RANGE[1]))
            rotors.append(Rotor(name, tuple(row["hub_m"]), cg, reaction, case["rpm"], limits,
                                f"{label}_survivor_interval"))
        if len(rotors) == 2:
            return nominal, rotors, {"status": f"{label}_hover_connected_intervals", "source": str(geometry_file),
                                     "overall_configuration_geometry_pass": overall_pass,
                                     "reason": "Both local hover-connected survivor intervals supplied",
                                     "scope": "Dependency summary, including stopped-rotor treatment of its geometry sweep."}
    availability = {label: {name: options.get(label, {}).get(name, {}).get("safe_interval_deg")
                            for name in names} for label in ("original", "revision")}
    return nominal, nominal, {"status": "nominal_conditional", "source": str(geometry_file),
                              "available_intervals_deg": availability,
                              "reason": "No eligible configuration with both local survivor intervals supplied"}


def direction(tilt_rad):
    return np.array((math.sin(tilt_rad), 0.0, math.cos(tilt_rad)))


def wrench(rotor, tilt_rad, thrust):
    """Body-frame [Mx, My, Mz, Fx, Fy, Fz] about CG, including rotor reaction."""
    force = thrust * direction(tilt_rad)
    moment = np.cross(rotor.arm, force) + rotor.q_per_t_m * force
    return np.concatenate((moment, force))


def offset_from_cg(rotor, tilt_rad):
    return float(np.linalg.norm(np.cross(rotor.arm, direction(tilt_rad))))


def descent_speed(ratio, cda, drop_m=None):
    """Ideal collinear vertical thrust, quadratic up-drag, zero initial velocity."""
    if ratio >= 1:
        return 0.0 if ratio == 1 else None
    terminal = math.sqrt(2 * WEIGHT * (1 - ratio) / (RHO * cda))
    if drop_m is None:
        return terminal
    return terminal * math.sqrt(-math.expm1(-RHO * cda * drop_m / MASS))


def available_tilt_acceleration(thrust):
    return max(0.0, (ACTUATOR_TORQUE_NM - HINGE_OFFSET_M * thrust - HINGE_FRICTION_NM) / TILT_INERTIA)


def min_slew_time(angle, thrust):
    acceleration = available_tilt_acceleration(thrust)
    angle = abs(angle)
    if angle <= ACTUATOR_RATE_RAD_S**2 / acceleration:
        return 2 * math.sqrt(angle / acceleration)
    return angle / ACTUATOR_RATE_RAD_S + ACTUATOR_RATE_RAD_S / acceleration


def contact_clearance(belly_height, pitch):
    """Approximate lower support from belly bag and body ends in the pitch plane."""
    sin_abs, cos_pitch = abs(math.sin(pitch)), math.cos(pitch)
    body = belly_height + 0.22 - 0.65 * sin_abs - 0.11 * cos_pitch
    bag = belly_height + 0.22 - 0.42 * sin_abs - 0.22 * cos_pitch
    return min(body, bag), "body" if body < bag else "airbag_edge"


def maneuver(rotor, thrust, initial_down_speed, available_drag, delay=REACTION_DELAY_S):
    """Prescribe a descent entry, then integrate coupled longitudinal motion until first contact."""
    min_angle, max_angle = rotor.limits
    tilt0 = float(np.clip(rotor.alignment, min_angle, max_angle))
    angular_accel = available_tilt_acceleration(thrust)
    arm_length = float(np.linalg.norm(rotor.arm))
    angle_interval = np.linspace(min_angle, max_angle, 361)
    moment_per_newton = np.array([wrench(rotor, ang, 1)[1] for ang in angle_interval])
    max_pitch_accel = thrust * np.max(np.abs(moment_per_newton)) / PITCH_INERTIA
    if max_pitch_accel:
        ideal_min_time = 2 * math.sqrt(abs(tilt0) / max_pitch_accel)
    else:
        ideal_min_time = math.inf

    def state_derivative(t, state):
        _, vx, _, down, pitch, body_rate, tilt, tilt_rate = state
        tilt_limited = float(np.clip(tilt, min_angle, max_angle))
        world_angle = pitch + tilt_limited
        relative_speed = math.hypot(vx, down)
        drag_per_speed = 0.5 * RHO * available_drag * relative_speed
        moment = wrench(rotor, tilt_limited, thrust)[1]
        pitch_pd_target_nm = -12.0 * pitch - 3.5 * body_rate
        command = rotor.alignment + math.asin(float(np.clip(pitch_pd_target_nm / (thrust * arm_length), -1, 1)))
        command = tilt0 if t < delay else float(np.clip(command, min_angle, max_angle))
        error = command - tilt_limited
        braking_rate = math.sqrt(2 * angular_accel * abs(error))
        desired_rate = math.copysign(min(ACTUATOR_RATE_RAD_S, braking_rate, 20 * abs(error)), error)
        acceleration = float(np.clip((desired_rate - tilt_rate) * 45, -angular_accel, angular_accel))
        tilt_motion = tilt_rate
        if (tilt_limited <= min_angle and tilt_rate < 0) or (tilt_limited >= max_angle and tilt_rate > 0):
            tilt_motion = 0.0
        return (vx, (thrust * math.sin(world_angle) - drag_per_speed * vx) / MASS,
                -down, G - (thrust * math.cos(world_angle) + drag_per_speed * down) / MASS,
                body_rate, moment / PITCH_INERTIA, tilt_motion, acceleration)

    def contact(_t, state):
        return contact_clearance(state[2], state[4])[0]

    contact.terminal = True
    contact.direction = -1
    initial = (0, 0, TRIGGER_M, initial_down_speed, -tilt0, 0, tilt0, 0)
    result = solve_ivp(state_derivative, (0.0, 2.0), initial, events=contact,
                       rtol=2e-6, atol=1e-8, max_step=0.002, dense_output=True)
    if not result.success:
        raise RuntimeError(result.message)
    times = np.linspace(0, result.t[-1], 101)
    trace = []
    for t, state in zip(times, result.sol(times).T):
        x, vx, h, down, pitch, body_rate, tilt, rate = state
        clearance, surface = contact_clearance(h, pitch)
        tilt = float(np.clip(tilt, min_angle, max_angle))
        acceleration = state_derivative(t, state)[-1]
        trace.append({"case": "prescribed_tilt_entry", "survivor": rotor.name,
                      "geometry_status": rotor.geometry_status, "time_s": t, "x_m": x, "vx_mps": vx,
                      "belly_reference_m": h, "contact_clearance_m": clearance,
                      "nearest_contact_surface": surface, "down_speed_mps": down,
                      "body_pitch_deg": math.degrees(pitch), "body_pitch_rate_deg_s": math.degrees(body_rate),
                      "tilt_deg": math.degrees(tilt), "tilt_rate_deg_s": math.degrees(rate),
                      "pitch_moment_nm": wrench(rotor, tilt, thrust)[1],
                      "actuator_load_bound_nm": HINGE_OFFSET_M * thrust + HINGE_FRICTION_NM + abs(acceleration) * TILT_INERTIA,
                      "bearing_gyro_moment_nm": ROTOR_POLAR_INERTIA * rotor.rpm * 2 * math.pi / 60 * abs(rate)})
    hit = trace[-1]
    landed_level = (hit["nearest_contact_surface"] == "airbag_edge" and abs(hit["body_pitch_deg"]) <= 10
                    and abs(hit["body_pitch_rate_deg_s"]) <= 20)
    summary = {"time_to_first_contact_s": hit["time_s"], "contact_surface": hit["nearest_contact_surface"],
               "body_pitch_at_contact_deg": hit["body_pitch_deg"], "down_speed_at_contact_mps": hit["down_speed_mps"],
               "body_pitch_rate_at_contact_deg_s": hit["body_pitch_rate_deg_s"], "belly_attitude_screen": landed_level,
               "max_actuator_load_bound_nm": max(row["actuator_load_bound_nm"] for row in trace),
               "max_abs_tilt_rate_deg_s": max(abs(row["tilt_rate_deg_s"]) for row in trace),
               "max_bearing_gyro_moment_nm": max(row["bearing_gyro_moment_nm"] for row in trace),
               "optimistic_min_rest_to_rest_pitch_time_s": ideal_min_time if math.isfinite(ideal_min_time) else None,
               "time_after_delay_s": max(hit["time_s"] - delay, 0.0),
               "screen_from_prescribed_entry_only": True}
    return summary, trace


def airbag_result(speed, relief_kpa):
    """First compression with an ideal pressure cap and a finite usable stroke."""
    p0 = ATM_KPA + BAG_INITIAL_GAUGE_KPA
    length = BAG_VOLUME_LENGTH
    exponent = ADIABATIC_INDEX
    relief_stroke = (length * (1 - (p0 / (ATM_KPA + relief_kpa)) ** (1 / exponent))
                     if math.isfinite(relief_kpa) else BAG_STROKE_M)

    def spring_work(x):
        before_vent = min(x, relief_stroke)
        integral = (p0 * length / (exponent - 1) * ((1 - before_vent / length) ** (1 - exponent) - 1)
                    - ATM_KPA * before_vent)
        if x > relief_stroke:
            integral += relief_kpa * (x - relief_stroke)
        return 1000 * BAG_EFFECTIVE_AREA * integral

    impact_energy = 0.5 * MASS * speed**2

    def energy_left(x):
        return impact_energy + WEIGHT * x - spring_work(x)

    residual = max(0.0, energy_left(BAG_STROKE_M))
    bottom_out = residual > 0
    stopping_stroke = BAG_STROKE_M if bottom_out else brentq(energy_left, 0.0, BAG_STROKE_M)
    peak_gauge_kpa = min(relief_kpa, p0 * (1 - stopping_stroke / length) ** -exponent - ATM_KPA)
    bag_g = 1000 * peak_gauge_kpa * BAG_EFFECTIVE_AREA / WEIGHT
    return {"impact_speed_mps": speed, "relief_gauge_kpa": relief_kpa if math.isfinite(relief_kpa) else "sealed",
            "stroke_used_m": stopping_stroke, "bottom_out": bottom_out,
            "bottom_out_speed_mps": math.sqrt(2 * residual / MASS), "bottom_out_residual_j": residual,
            "bag_load_g": bag_g, "peak_supported_load_g": None if bottom_out else bag_g,
            "peak_net_deceleration_g": None if bottom_out else max(0.0, bag_g - 1),
            "meets_6g_target": not bottom_out and bag_g <= 6, "meets_8g_upper": not bottom_out and bag_g <= 8}


def write_rows(path, rows):
    with path.open("w", newline="", encoding="utf-8-sig") as handle:
        writer = csv.DictWriter(handle, fieldnames=rows[0].keys())
        writer.writeheader()
        writer.writerows(rows)


def make_plot(out, summary, descent, traces, bags):
    fig, axes = plt.subplots(2, 2, figsize=(11.8, 9.0), layout="constrained")
    colors = ("#1e5b85", "#b65d22", "#25705b", "#73428c")
    ax = axes[0, 0]
    cases = summary["survivors"]
    x = np.arange(len(cases))
    entry_label = ("Best nominal angle" if summary["geometry"]["status"] == "nominal_conditional"
                   else "Best geometry-screened angle")
    for idx, (field, label) in enumerate((("fixed_offset_m", "Fixed axis"), ("plus90_offset_m", "+90° reference"),
                                         ("entry_offset_m", entry_label))):
        ax.bar(x + (idx - 1) * 0.24, [case[field] for case in cases], width=0.22, label=label, color=colors[idx])
    ax.set(xticks=x, xticklabels=[case["survivor"].capitalize() for case in cases], ylabel="Pitch moment arm (m)",
           title="Thrust-line distance from CG")
    ax.legend(fontsize=8, frameon=False)
    ax = axes[0, 1]
    for cda, color in zip(DRAG_AREAS, colors):
        rows = [row for row in descent if row["cda_m2"] == cda and row["terminal_speed_mps"] is not None]
        ratio = [row["vertical_thrust_to_weight"] for row in rows]
        ax.plot(ratio, [row["terminal_speed_mps"] for row in rows], "--", color=color, lw=1.2)
        ax.plot(ratio, [row["speed_after_15m_mps"] for row in rows], color=color, lw=1.8, label=f"{cda:.2f} m²")
    ax.axvline(RESERVE, color="#566270", alpha=0.6, ls=":")
    ax.set(xlabel="Assumed vertical thrust / weight", ylabel="Downward speed (m/s)",
           title="Ideal descent | solid 15 m, dashed terminal")
    ax.legend(title="Drag area", fontsize=8, title_fontsize=8, frameon=False)
    ax = axes[1, 0]
    for case, color in zip(cases, colors):
        name = case["survivor"]
        for run, line in (("prescribed_tilt_entry", "-"), ("fixed_axis_initial_departure", "--")):
            rows = [row for row in traces if row["survivor"] == name and row["case"] == run]
            ax.plot([row["time_s"] for row in rows], [row["body_pitch_deg"] for row in rows],
                    line, color=color, lw=1.8, label=f"{name.capitalize()} | {'0.8 m' if line == '-' else 'fixed'}")
        contact = case["maneuver"]
        ax.scatter(contact["time_to_first_contact_s"], contact["body_pitch_at_contact_deg"], color=color, zorder=3)
    ax.axvline(REACTION_DELAY_S, color="#64748b", ls=":", lw=1.1, label="Response starts")
    ax.axhspan(-10, 10, color="#cae7d8", alpha=0.55)
    ax.set(xlabel="Time from trigger or thrust loss (s)", ylabel="Body pitch (deg)",
           title="Prescribed 0.8 m entry vs fixed-axis departure")
    ax.legend(fontsize=7.5, frameon=False, ncols=2)
    ax = axes[1, 1]
    vented = [row for row in bags if row["relief_gauge_kpa"] != "sealed"]
    pressures = sorted({row["relief_gauge_kpa"] for row in vented})
    speeds = sorted({row["impact_speed_mps"] for row in vented})
    loads = np.array([row["peak_supported_load_g"] if not row["bottom_out"] else np.nan for row in vented])
    loads = loads.reshape(len(speeds), len(pressures))
    ax.set_facecolor("#e7e9ee")
    contours = ax.contourf(pressures, speeds, loads, levels=[1, 4, 6, 8, 12, 20, 30], cmap="YlGnBu")
    limits = ax.contour(pressures, speeds, loads, levels=[6, 8], colors=["#22735d", "#a44232"], linewidths=1.1)
    ax.clabel(limits, fmt={6: "6g", 8: "8g"}, fontsize=8)
    ax.text(0.05, 0.94, "Gray area | bottom-out", transform=ax.transAxes, va="top", fontsize=9, color="#334155")
    ax.axhline(summary["precontact_entry_speed_mps"], color="#a44232", ls="--", lw=1.1)
    ax.text(0.98, summary["precontact_entry_speed_mps"] - 0.15, "Prescribed entry speed",
            transform=ax.get_yaxis_transform(), ha="right", va="top", fontsize=8, color="#a44232")
    ax.set(xlabel="Relief threshold (gauge kPa)", ylabel="Level impact speed (m/s)",
           title="0.10 m airbag | peak load where stroke suffices")
    fig.colorbar(contours, ax=ax, label="Supported load (g)", shrink=0.85)
    for ax in axes.flat:
        ax.grid(alpha=0.24)
        ax.set_axisbelow(True)
    fig.suptitle("Single-rotor failure | conditional screening estimates", fontsize=15, fontweight="bold")
    fig.savefig(out / "figures" / "oei_wrench_and_airbag.png", dpi=240, facecolor="white")
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--geometry", type=Path, help="Geometry summary (defaults to output data folder).")
    args = parser.parse_args()
    out = args.out
    data = out / "data"
    data.mkdir(parents=True, exist_ok=True)
    (out / "figures").mkdir(parents=True, exist_ok=True)
    nominal, rotors, geometry = load_rotors(args.geometry or (data / "geometry_summary.json"))
    thrust = RESERVE * WEIGHT
    drag = DRAG_AREAS[1]
    entry_speed = descent_speed(RESERVE, drag, DROP_M - TRIGGER_M)
    cases, traces, envelope, maneuver_sensitivity = [], [], [], []
    for ref, rotor in zip(nominal, rotors):
        target = float(np.clip(rotor.alignment, *rotor.limits))
        fixed = wrench(rotor, 0, thrust)
        entry = wrench(rotor, target, thrust)
        pitch_departure_t = math.sqrt(2 * math.radians(20) * PITCH_INERTIA / abs(fixed[1]))
        fixed_trace = [{"case": "fixed_axis_initial_departure", "survivor": rotor.name,
                        "geometry_status": rotor.geometry_status, "time_s": t, "x_m": None, "vx_mps": None,
                        "belly_reference_m": None, "contact_clearance_m": None, "nearest_contact_surface": "",
                        "down_speed_mps": None, "body_pitch_deg": math.degrees(fixed[1] * t**2 / (2 * PITCH_INERTIA)),
                        "body_pitch_rate_deg_s": math.degrees(fixed[1] * t / PITCH_INERTIA), "tilt_deg": 0.0,
                        "tilt_rate_deg_s": 0.0, "pitch_moment_nm": fixed[1], "actuator_load_bound_nm": 0.0,
                        "bearing_gyro_moment_nm": 0.0} for t in np.linspace(0, pitch_departure_t, 101)]
        trial, trajectory = maneuver(rotor, thrust, entry_speed, drag)
        traces.extend(fixed_trace + trajectory)
        for speed in (1.5, 2.5, 3.5, entry_speed):
            for delay in (0.0, REACTION_DELAY_S):
                sensitivity, _ = maneuver(rotor, thrust, speed, drag, delay=delay)
                maneuver_sensitivity.append({"survivor": rotor.name, "geometry_status": rotor.geometry_status,
                                             "entry_speed_mps": speed, "delay_s": delay} | sensitivity)
        vectors = []
        for angle in np.linspace(*rotor.limits, 91):
            for ratio in np.linspace(0, RESERVE, 14):
                vec = wrench(rotor, angle, ratio * WEIGHT)
                vectors.append(vec)
                row = {"survivor": rotor.name, "geometry_status": rotor.geometry_status,
                       "tilt_deg": math.degrees(angle), "thrust_to_weight": ratio}
                row.update(dict(zip(("mx_nm", "my_nm", "mz_nm", "fx_n", "fy_n", "fz_n"), vec)))
                envelope.append(row)
        cases.append({"survivor": rotor.name, "hub_m": rotor.hub, "cg_m": rotor.cg,
                      "nominal_exact_alignment_deg": math.degrees(ref.alignment),
                      "nominal_plus90_offset_m": offset_from_cg(ref, math.pi / 2),
                      "fixed_offset_m": offset_from_cg(rotor, 0), "plus90_offset_m": offset_from_cg(rotor, math.pi / 2),
                      "exact_alignment_deg": math.degrees(rotor.alignment),
                      "available_tilt_interval_deg": np.degrees(rotor.limits).tolist(),
                      "geometry_status": rotor.geometry_status, "entry_tilt_deg": math.degrees(target),
                      "entry_offset_m": offset_from_cg(rotor, target),
                      "fixed_wrench": fixed.tolist(), "entry_wrench": entry.tolist(),
                      "entry_residual_reaction_nm": abs(rotor.q_per_t_m * thrust),
                      "sampled_linear_span_rank": int(np.linalg.matrix_rank(np.array(vectors))),
                      "fixed_time_to_20deg_initial_pitch_s": pitch_departure_t,
                      "actuator_min_slew_from_hover_s": min_slew_time(target, thrust),
                      "maneuver": trial})
    ratios = np.linspace(0, 1.10, 111)
    descent = [{"vertical_thrust_to_weight": round(float(ratio), 8), "cda_m2": cda,
                "terminal_speed_mps": descent_speed(ratio, cda), "speed_after_1m_mps": descent_speed(ratio, cda, 1),
                "speed_after_15m_mps": descent_speed(ratio, cda, DROP_M),
                "state": "descending" if ratio < 1 else ("neutral_from_rest" if ratio == 1 else "upward_from_rest")}
               for cda in DRAG_AREAS for ratio in ratios]
    bags = [airbag_result(float(speed), float(relief))
            for speed in np.linspace(1.0, 9.0, 81) for relief in np.linspace(0.75, 16.0, 123)]
    bags.extend(airbag_result(float(speed), math.inf) for speed in np.linspace(1.0, 9.0, 81))
    bag_summary = {f"{limit:g}g": {"ideal_constant_force_speed_bound_mps": math.sqrt(2 * (limit - 1) * G * BAG_STROKE_M),
                                    "best_speed_on_sweep_mps": max(row["impact_speed_mps"] for row in bags
                                                                  if row[f"meets_{limit:g}g_{label}"])}
                   for limit, label in ((6, "target"), (8, "upper"))}
    for case in bag_summary.values():
        free_fall_speed = descent_speed(0, drag, DROP_M)
        case["ideal_min_vertical_thrust_ratio_from_15m"] = max(
            0.0, 1 - (case["ideal_constant_force_speed_bound_mps"] / free_fall_speed) ** 2)
    summary = {
        "geometry": geometry, "survivors": cases, "wrench_order": ["Mx", "My", "Mz", "Fx", "Fy", "Fz"],
        "mass_kg": MASS, "packaged_payload_kg": 1.0, "screening_reserve_thrust_to_weight": RESERVE,
        "initial_drop_m": DROP_M, "precontact_trigger_m": TRIGGER_M, "precontact_entry_speed_mps": entry_speed,
        "drag_area_range_m2": DRAG_AREAS, "drag_area_central_m2": drag, "air_density_kg_m3": RHO,
        "actuator": {"torque_limit_nm": ACTUATOR_TORQUE_NM, "rate_limit_deg_s": math.degrees(ACTUATOR_RATE_RAD_S),
                     "hinge_eccentricity_m": HINGE_OFFSET_M, "hinge_friction_nm": HINGE_FRICTION_NM,
                     "tilt_inertia_kg_m2": TILT_INERTIA, "airframe_pitch_inertia_kg_m2": PITCH_INERTIA,
                     "rotor_polar_inertia_kg_m2": ROTOR_POLAR_INERTIA, "assumed_delay_s": REACTION_DELAY_S},
        "airbag": {"usable_stroke_m": BAG_STROKE_M, "effective_area_m2": BAG_EFFECTIVE_AREA,
                   "initial_pressure_gauge_kpa": BAG_INITIAL_GAUGE_KPA, "effective_volume_m3": BAG_VOLUME_LENGTH * BAG_EFFECTIVE_AREA,
                   "speed_bounds": bag_summary, "at_prescribed_entry_speed_4kpa": airbag_result(entry_speed, 4.0)},
        "flight_scope": "Wrench uses one-axis tilt and steady Q/T from the B0 modeled hover shaft power and RPM."
                        " Counterrotation signs are assumed. No measured cyclic authority, independent yaw authority,"
                        " rotor coast-down or attitude damping. A prescribed vertical entry requires independent validation."
                        " The 0.8 m model is a pitch-plane trial from an assumed entry, not a propagated failure recovery."
                        " Rate and hinge torque are model bounds. The rotating bearing gyro load is transverse to the hinge."
                        " Fixed-axis response is local initial pitch departure, stopping at 20 degrees. The 0.8 m height is"
                        " level-belly reference. First contact uses body and bag support, without the rotor/parts or rough ground.",
        "drag_scope": "Assumed vertical CdA bracket. Collinear vertical motion starts at rest and omits rotor inflow"
                      " regime changes, wind, aero moments, lift and pitch/roll dynamics. Remaining thrust is a"
                      " design sweep without motor, battery or thermal verification.",
        "airbag_scope": "Level landing, rigid point mass, no thrust credited in compression. Gauge pressure applies"
                        " across a constant effective area. Instantaneous relief caps an adiabatic pressure curve."
                        " Acceleration denotes contact force divided by vehicle weight, with net deceleration also tabulated."
                        " Landing attitude, inflation latency, flow time, oblique loading and cargo isolation require drop tests."
                        " A bottom-out leaves residual energy and the structural stopping load is unknown.",
        "method_sources": ["https://arxiv.org/abs/2205.05533", "https://ntrs.nasa.gov/citations/20090019679"],
    }
    write_rows(data / "oei_wrench_envelope.csv", envelope)
    write_rows(data / "oei_descent_sweep.csv", descent)
    write_rows(data / "oei_maneuver.csv", traces)
    write_rows(data / "oei_maneuver_sensitivity.csv", maneuver_sensitivity)
    write_rows(data / "oei_airbag_sweep.csv", bags)
    (data / "oei_summary.json").write_text(json.dumps(summary, indent=2, allow_nan=False), encoding="utf-8")
    make_plot(out, summary, descent, traces, bags)
    for case in cases:
        trial = case["maneuver"]
        print(f"{case['survivor']}: alignment {case['exact_alignment_deg']:+.2f} deg, "
              f"+90 deg offset {case['plus90_offset_m']:.3f} m, contact {trial['time_to_first_contact_s']:.3f} s, "
              f"pitch {trial['body_pitch_at_contact_deg']:+.1f} deg.")
    print(f"Geometry: {geometry['status']}. Ideal descent speed at maneuver entry: {entry_speed:.2f} m/s.")


if __name__ == "__main__":
    main()
