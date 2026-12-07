"""Compare four 1 kg packaged-payload concepts over identical one-way routes."""

import argparse
import csv
import json
import math
from dataclasses import asdict, dataclass, replace
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt


REPO = Path(__file__).resolve().parents[2]
DEFAULT_OUT = REPO.parent / "outputs" / "tilt_v2"
RHO = 1.225
G = 9.80665
DISTANCES_M = (500, 2000, 5000)
SOC_START = 0.95
SOC_MIN = 0.20
BATTERY_WH = 22.2 * 5.0
USABLE_WH = BATTERY_WH * (SOC_START - SOC_MIN)
CLEARANCE_PER_SIDE_M = 0.25
AVIONICS_W = 12.0
PLANNED_CRUISE_MPS = 18.0
TRANSITION_SECONDS = 8.0
ALTITUDE_M = 30.0


@dataclass(frozen=True)
class Aircraft:
    key: str
    name: str
    mass_kg: float
    rotors: int
    diameter_m: float
    lateral_envelope_m: float
    cda_m2: float
    interference_factor: float
    shaft_to_bus_efficiency: float
    hover_profile_w: float
    planned_body_lift_fraction: float = 0.0

    @property
    def disk_area_m2(self):
        return self.rotors * math.pi * (self.diameter_m / 2) ** 2


def load_aircraft():
    source = REPO / "sim" / "b0" / "selection_results.json"
    b0 = json.loads(source.read_text(encoding="utf-8"))
    hover = next(row for row in b0["references"]["diameter"] if row["d_m"] == 1.02)
    drive = next(row for row in b0["drive"] if row["motor"] == "X2820-III-570"
                 and row["ratio"] == 4.5 and row["tip_mps"] == 88)
    mass, diameter = hover["mass_kg"], hover["d_m"]
    eta = hover["shaft_w"] / (drive["nominal_w"] - AVIONICS_W)
    rotor_area = 2 * math.pi * (diameter / 2) ** 2
    weight = mass * G
    k_b0 = 1.15
    profile_w = hover["shaft_w"] - k_b0 * weight * math.sqrt(weight / (2 * RHO * rotor_area))
    aircraft = [
        Aircraft("b0_fixed", "B0 fixed-axis", mass, 2, diameter, hover["span_m"],
                 0.115, k_b0, eta, profile_w),
        Aircraft("quad", "Conventional quad", 4.3, 4, 0.61, 0.64 + 0.61,
                 0.125, 1.11, 0.84, 102.0),
        Aircraft("scaled_tandem", "Scaled conventional tandem", 4.6, 2, 1.12, 1.12,
                 0.145, 1.18, 0.80, 123.0),
        Aircraft("tilt_body", "Tilt + lifting body", mass, 2, diameter, diameter,
                 0.100, 1.15, eta, profile_w, 0.12),
    ]
    source_notes = {
        "b0_hover": {
            "source": str(source.relative_to(REPO)),
            "selection": "references.diameter[D=1.02 m]; drive[X2820-III-570, ratio=4.5, tip=88 m/s]",
            "shaft_w": hover["shaft_w"],
            "electrical_w": drive["nominal_w"],
            "evidence": "B0 selection simulation",
        },
        "b0_cruise": "Scenario model with calibrated B0 hover. No measured cruise data.",
        "quad": "Generic four 0.61 m disks on a 0.64 m wide square center pattern, parallel aisle heading.",
        "scaled_tandem": "Generic 1 kg-class tandem concept inspired by conventional tandem helicopters."
                           " No full-size aircraft measurements or performance scaling law are used.",
        "tilt_body": "4.30 kg matched-mass concept for aerodynamic comparison."
                     " A separate mass sensitivity estimates +0.35/+0.70 kg for integration."
                     " The 12% lift fraction is a planning input, with 0% also tested.",
    }
    return aircraft, source_notes


def planned_power(aircraft, speed_mps):
    """Use uniform induced momentum, a profile correction, and drag power."""
    weight = aircraft.mass_kg * G
    drag = 0.5 * RHO * speed_mps**2 * aircraft.cda_m2
    body_lift = weight * aircraft.planned_body_lift_fraction if speed_mps else 0.0
    thrust = math.hypot(weight - body_lift, drag)
    # Axial freestream is the component along the net rotor thrust vector.
    axial = speed_mps * drag / thrust
    in_plane = math.sqrt(speed_mps**2 - axial**2)
    v_hover = math.sqrt(thrust / (2 * RHO * aircraft.disk_area_m2))
    low, high = 0.0, v_hover
    for _ in range(40):
        mid = (low + high) / 2
        if mid * math.hypot(in_plane, axial + mid) > v_hover**2:
            high = mid
        else:
            low = mid
    induced = aircraft.interference_factor * thrust * (low + high) / 2
    profile = aircraft.hover_profile_w * (1 + 3 * (in_plane / 88.0) ** 2)
    shaft = induced + profile + drag * speed_mps
    return (shaft / aircraft.shaft_to_bus_efficiency) + AVIONICS_W


def read_trim(path):
    if not path.is_file():
        return {"source": str(path), "status": "not_available", "reason": "no trim CSV"}, {}
    required = {"configuration", "speed_mps", "electrical_power_w", "geometry_pass", "trim_pass"}
    selected = {}
    with path.open(encoding="utf-8-sig", newline="") as handle:
        rows = csv.DictReader(handle)
        missing = required - set(rows.fieldnames or ())
        if missing:
            raise ValueError(f"{path} is missing fields: {', '.join(sorted(missing))}")
        for row in rows:
            key = row["configuration"].strip()
            if key not in {"tilt_body", "fixed_axis"}:
                continue
            if any(row[field].strip().lower() not in {"true", "1", "yes"}
                   for field in ("geometry_pass", "trim_pass")):
                continue
            try:
                speed, power = float(row["speed_mps"]), float(row["electrical_power_w"])
            except (TypeError, ValueError):
                continue
            if not all(math.isfinite(value) and value > 0 for value in (speed, power)):
                continue
            if key not in selected or power / speed < selected[key]["power_w"] / selected[key]["speed_mps"]:
                selected[key] = {"speed_mps": speed, "power_w": power, "row": row}
    return {
        "source": str(path),
        "status": "model_predictions_available" if selected else "not_available",
        "reason": "minimum electrical Wh/km among geometry and trim passes" if selected
                  else "no geometry-and-trim passing rows with positive electrical power",
    }, selected


def route_phases(aircraft, cruise_speed, cruise_w, distance_m):
    hover = planned_power(aircraft, 0)
    climb_speed = 1.5
    ramp_distance = TRANSITION_SECONDS * cruise_speed / 2
    cruise_distance = distance_m - 2 * ramp_distance
    if cruise_distance < 0:
        raise ValueError("Route is shorter than both acceleration and braking ramps.")
    transition_power = 1.1 * (hover + cruise_w) / 2
    phases = (
        ("launch_hover", 15.0, 0.0, hover),
        ("climb", ALTITUDE_M / climb_speed, 0.0,
         hover + aircraft.mass_kg * G * climb_speed / aircraft.shaft_to_bus_efficiency),
        ("acceleration", TRANSITION_SECONDS, ramp_distance, transition_power),
        ("cruise", cruise_distance / cruise_speed, cruise_distance, cruise_w),
        ("deceleration", TRANSITION_SECONDS, ramp_distance, transition_power),
        ("descent", ALTITUDE_M / climb_speed, 0.0, 0.85 * hover),
        ("landing_hover", 15.0, 0.0, hover),
    )
    return [{"phase": name, "time_s": seconds, "distance_m": travelled, "mean_power_w": power,
             "energy_wh": seconds * power / 3600} for name, seconds, travelled, power in phases]


def route_result(aircraft, scenario, status, cruise_speed, cruise_power, distance_m):
    aircraft_labels = {"configuration": aircraft.key, "label": aircraft.name, "scenario": scenario,
                       "evidence_status": status, "route_distance_m": distance_m}
    phases = [aircraft_labels | row for row in route_phases(aircraft, cruise_speed, cruise_power, distance_m)]
    energy = sum(row["energy_wh"] for row in phases)
    end_soc = SOC_START - energy / BATTERY_WH
    summary = aircraft_labels | {
        "packaged_payload_kg": 1.0,
        "gross_mass_kg": aircraft.mass_kg,
        "cruise_speed_mps": cruise_speed,
        "cruise_power_w": cruise_power,
        "cruise_wh_per_km": cruise_power / cruise_speed / 3.6,
        "hover_power_w": planned_power(aircraft, 0),
        "total_time_s": sum(row["time_s"] for row in phases),
        "mission_energy_wh": energy,
        "mission_wh_per_km": energy / (distance_m / 1000),
        "start_soc_pct": 100 * SOC_START,
        "end_soc_pct": 100 * end_soc,
        "minimum_soc_pct": 100 * SOC_MIN,
        "available_wh_above_min_soc": USABLE_WH,
        "within_assumed_energy_budget": end_soc >= SOC_MIN,
        "lateral_rotor_envelope_m": aircraft.lateral_envelope_m,
        "lateral_planning_clearance_m": aircraft.lateral_envelope_m + 2 * CLEARANCE_PER_SIDE_M,
        "measured_status": "not_available",
    }
    return summary, phases


def write_csv(path, rows):
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=rows[0].keys())
        writer.writeheader()
        writer.writerows(rows)


def plot(out, aircraft, rows, trim_rows):
    fig, axes = plt.subplots(1, 3, figsize=(13.6, 5.05), layout="constrained",
                             gridspec_kw={"width_ratios": [1, 1, 1.08]})
    colors = ("#264e70", "#a95e24", "#77618c", "#137c6b")
    common = [row for row in rows if row["configuration"] == aircraft[0].key]
    axes[0].plot([row["route_distance_m"] / 1000 for row in common],
                 [row["total_time_s"] / 60 for row in common], "o-", color="#475569", lw=1.8)
    for spec, color in zip(aircraft, colors):
        series = [row for row in rows if row["configuration"] == spec.key]
        x = [row["route_distance_m"] / 1000 for row in series]
        axes[1].plot(x, [row["mission_energy_wh"] for row in series], "o-", color=color, lw=1.6)
        model = [row for row in trim_rows if row["configuration"] == spec.key]
        if model:
            axes[0].plot(x, [row["total_time_s"] / 60 for row in model], "D--", color=color, lw=1.25)
            axes[1].plot(x, [row["mission_energy_wh"] for row in model], "D--", color=color, lw=1.25)
    axes[0].set(title="One-way airborne time", ylabel="Time (min)")
    axes[0].text(0.05, 0.93, "Common 18 m/s for all four", transform=axes[0].transAxes,
                 fontsize=9, va="top", color="#334155")
    if trim_rows:
        axes[0].text(0.05, 0.86, "Dashed lines use passing trim rows", transform=axes[0].transAxes,
                     fontsize=8.5, va="top", color="#334155")
    axes[1].set(title="Battery-side energy", ylabel="Energy (Wh)")
    axes[1].axhline(USABLE_WH, color="#64748b", ls=":", linewidth=1.3)
    axes[1].text(0.98, USABLE_WH - 3, f"{USABLE_WH:.2f} Wh usable", ha="right", va="top", fontsize=8,
                 transform=axes[1].get_yaxis_transform(), color="#475569")
    for ax in axes[:2]:
        ax.set(xlabel="Route length (km)", xticks=[0.5, 2, 5])
        ax.grid(alpha=0.25)
    y = list(range(len(aircraft)))
    widths = [spec.lateral_envelope_m for spec in aircraft]
    axes[2].barh(y, [width + 2 * CLEARANCE_PER_SIDE_M for width in widths], color="#dce5ed",
                 label="With 0.25 m each side")
    axes[2].barh(y, widths, color=colors, label="Rotor envelope")
    for position, width in zip(y, widths):
        axes[2].text(width - 0.04, position, f"{width:.2f}", ha="right", va="center", fontsize=8,
                     color="white", fontweight="bold")
        axes[2].text(width + 0.25, position, f"{width + 0.5:.2f}", ha="center", va="center", fontsize=8)
    axes[2].set(yticks=y, yticklabels=[spec.name for spec in aircraft], xlabel="Width (m)",
                title="Straight approach clearance", xlim=(0, 1.9))
    axes[2].invert_yaxis()
    axes[2].legend(loc="upper center", bbox_to_anchor=(0.52, -0.18), fontsize=8, frameon=False)
    fig.suptitle("1 kg cargo mission comparison | planning estimates", fontsize=15, fontweight="bold")
    fig.savefig(out / "figures" / "mission_benchmark.png", dpi=240, facecolor="white")
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--aero-trim", type=Path, help="Structured cruise.csv (defaults to output data folder).")
    args = parser.parse_args()
    out = args.out
    data = out / "data"
    data.mkdir(parents=True, exist_ok=True)
    (out / "figures").mkdir(parents=True, exist_ok=True)
    aircraft, source_notes = load_aircraft()
    trim_status, trim_selected = read_trim(args.aero_trim or (data / "cruise.csv"))
    rows, phases, sensitivity, trim_rows = [], [], [], []
    for spec in aircraft:
        for distance in DISTANCES_M:
            row, phase_series = route_result(spec, "common_speed_planning", "scenario_prediction",
                                             PLANNED_CRUISE_MPS, planned_power(spec, PLANNED_CRUISE_MPS), distance)
            rows.append(row)
            phases.extend(phase_series)
            match = {"b0_fixed": "fixed_axis", "tilt_body": "tilt_body"}.get(spec.key)
            if match in trim_selected:
                trim = trim_selected[match]
                row, phase_series = route_result(spec, "aero_trim_cruise", "solver_cruise_and_scenario_phases",
                                                 trim["speed_mps"], trim["power_w"], distance)
                trim_rows.append(row)
                phases.extend(phase_series)
    tilt = aircraft[-1]
    for delta in (0.0, 0.35, 0.70):
        for lift_fraction in (0.0, tilt.planned_body_lift_fraction):
            case = replace(tilt, mass_kg=tilt.mass_kg + delta, planned_body_lift_fraction=lift_fraction)
            for distance in DISTANCES_M:
                row, _ = route_result(case, "tilt_mass_and_unloading", "scenario_prediction",
                                      PLANNED_CRUISE_MPS, planned_power(case, PLANNED_CRUISE_MPS), distance)
                sensitivity.append(row | {"added_mass_kg": delta, "body_lift_fraction": lift_fraction})
    write_csv(data / "mission_benchmark.csv", rows + trim_rows)
    write_csv(data / "mission_phases.csv", phases)
    write_csv(data / "mission_mass_sensitivity.csv", sensitivity)
    assumptions = {
        "source_notes": source_notes,
        "aircraft_inputs": [asdict(spec) for spec in aircraft],
        "evidence": {
            "measured": "No payload-matched test runs supplied for any of the four concepts.",
            "planning": "Common 18 m/s, 30 m altitude, no wind, one-way loaded route."
                        " Both speed ramps count toward the route length. Ground handling and return are outside the route.",
            "solver_backed": "Separate scenarios change cruise conditions only. A passing fixed-axis row is a"
                             " same-model cruise comparator for B0, with B0 hover phases retained."
                             " Electrical power from the input is treated as battery-side total including avionics.",
        },
        "battery": {"nominal_wh": BATTERY_WH, "start_soc": SOC_START, "min_soc": SOC_MIN,
                    "usable_wh": USABLE_WH, "meaning": "Common nominal budget, no capacity or C-rate test."},
        "clearance": "Heading aligned with aisle at takeoff/landing, planform only. The 0.25 m each-side"
                     " allowance is a common planning dimension. Tilt rotor disks still set the hover width.",
        "trim_input": trim_status | {"selected": trim_selected,
                                      "tilt_body_status": ("solver_prediction" if "tilt_body" in trim_selected
                                                           else "not_available"),
                                      "fixed_axis_status": ("solver_prediction" if "fixed_axis" in trim_selected
                                                             else "not_available")},
    }
    (data / "mission_assumptions.json").write_text(json.dumps(assumptions, indent=2), encoding="utf-8")
    plot(out, aircraft, rows, trim_rows)
    print(f"Mission: {len(rows)} planning rows, {len(trim_rows)} trim-based rows. {trim_status['reason']}.")


if __name__ == "__main__":
    main()
