"""Signed Cardan geometry, ideal 2/rev ripple, and tilt-path screening."""

import argparse
import csv
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib import font_manager
import numpy as np


DEFAULT_OUT = Path(__file__).resolve().parents[3] / "outputs" / "tilt_v2"
MOUNTS = np.arange(0, 50.01, 0.25)
ELIGIBLE = (15.0, 45.0)
HUBS = {"front": [0.30, 0.0, 0.51], "rear": [1.00, 0.0, 0.67]}
CG = [0.65, 0.0, 0.22]
OUTBOARD = {"front": -1, "rear": 1}
TRAVEL = (-45.0, 90.0)
FORWARD = (-15.0, -25.0, -35.0, -45.0)
STAGE_LIMITS = (25, 30, 35, 40)
LOSS_CASES = {"low": (0.002, 0.004), "mid": (0.006, 0.010), "high": (0.012, 0.020)}
PHASES = np.arange(1024) * (2 * np.pi / 1024)


def cardan_ratios(phase, net_deg, split_error_deg=2.0, phase_error_deg=5.0):
    """First map atan2(sin φ, cos β cos φ), and inverse-phased second map.

    The split error adds to one stage and subtracts from the other. Crossing
    90 degrees on a single joint cannot deliver continuous forward rotation.
    """
    phase = np.asarray(phase)
    single_beta = np.deg2rad(net_deg)
    half = net_deg / 2
    single = np.full(phase.shape, np.nan)
    if abs(net_deg) < 90:
        single = np.cos(single_beta) / (
            1 - np.sin(single_beta) ** 2 * np.cos(phase) ** 2
        )

    def two_stage(first_deg, second_deg, error_deg):
        if max(abs(first_deg), abs(second_deg)) >= 90:
            return np.full(phase.shape, np.nan)
        first, second, error = np.deg2rad([first_deg, second_deg, error_deg])
        c_first, c_second = np.cos([first, second])
        middle_phase = np.arctan2(np.sin(phase), c_first * np.cos(phase))
        first_ratio = c_first / (np.sin(phase) ** 2 + c_first**2 * np.cos(phase) ** 2)
        second_phase = middle_phase + error
        second_ratio = c_second / (
            np.cos(second_phase) ** 2 + c_second**2 * np.sin(second_phase) ** 2
        )
        return first_ratio * second_ratio

    return {
        "single": single,
        "double_ideal": two_stage(half, half, 0),
        "double_unequal": two_stage(half + split_error_deg, half - split_error_deg, 0),
        "double_misphased": two_stage(half, half, phase_error_deg),
        "double_combined": two_stage(half + split_error_deg, half - split_error_deg, phase_error_deg),
        "coaxial": np.ones(phase.shape),
    }


def axis(angle_deg):
    angle = np.deg2rad(angle_deg)
    return np.array([np.sin(angle), 0.0, np.cos(angle)])


def alignment(hub, cg, side):
    offset = np.asarray(hub) - np.asarray(cg)
    magnitude = np.linalg.norm(offset[[0, 2]])
    if magnitude < 1e-12:
        outward = float(side * 90)
    else:
        outward_vector = offset if side * offset[0] >= 0 else -offset
        outward = float(np.rad2deg(np.arctan2(outward_vector[0], outward_vector[2])))
    opposite = (outward + 360) % 360 - 180
    return outward, opposite, abs(float(offset[1]))


def arm_m(hub, cg, angle_deg):
    return float(np.linalg.norm(np.cross(np.asarray(hub) - cg, axis(angle_deg))))


def speed_metrics(ratios):
    if not np.isfinite(ratios).all():
        return (None,) * 4
    n = ratios.size
    harmonic = np.fft.rfft(ratios - 1)
    return (
        float(np.min(ratios)),
        float(np.max(ratios)),
        float(2 * abs(harmonic[2]) / n),
        float(np.sqrt(np.mean((ratios - 1) ** 2))),
    )


def load_geometry(geometry_file):
    if not geometry_file.exists():
        return "nominal task specification", CG, {"nominal": {
            rotor: {"hub_m": hub, "safe_interval_deg": None, "oe_clear": None}
            for rotor, hub in HUBS.items()
        }}
    geometry = json.loads(geometry_file.read_text(encoding="utf-8-sig"))
    return geometry_file.name, geometry["cg_m"], geometry["configurations"]


def stations(cg, configurations):
    for config, rotors in configurations.items():
        for rotor, sign in OUTBOARD.items():
            geometry = rotors[rotor]
            hub = geometry["hub_m"]
            outward, inward, lateral = alignment(hub, cg, sign)
            # The alternate branch has the same line but reverses thrust and
            # changes the implied body attitude during vertical descent.
            requested = {
                "hover": 0.0,
                **{f"forward_{abs(int(angle))}": angle for angle in FORWARD},
                "oei_outward_90": sign * 90.0,
                "oei_aligned_outward": outward,
                "oei_aligned_inward": inward,
            }
            for condition, target in requested.items():
                travel_ok = TRAVEL[0] - 1e-9 <= target <= TRAVEL[1] + 1e-9
                interval = geometry.get("safe_interval_deg")
                path_clear = (
                    interval[0] - 1e-9 <= min(0, target)
                    and max(0, target) <= interval[1] + 1e-9
                ) if interval else None
                if condition == "oei_aligned_outward" and geometry.get("oe_clear") is False:
                    path_clear = False
                if not travel_ok:
                    path_clear = False
                yield {
                    "configuration": config, "rotor": rotor, "condition": condition,
                    "rotor_target_deg": target, "outward_sign": sign,
                    "in_declared_travel": travel_ok, "contiguous_path_clear": path_clear,
                    "axis_x": float(axis(target)[0]), "axis_z": float(axis(target)[2]),
                    "cg_arm_m": arm_m(hub, cg, target),
                    "minimum_possible_cg_arm_m": lateral,
                }


def loss_percent(stage_angles, base, load):
    eta_stage = [1 - (base + load * np.sin(np.deg2rad(angle)) ** 2)
                 for angle in stage_angles]
    return 100 * (1 - float(np.prod(eta_stage)))


def collapse_conditions(rows, config, conditions):
    return [
        row for row in rows if row["configuration"] == config and row["condition"] in conditions
    ]


def optimize(rows, config, conditions):
    result = {}
    eligible = [mount for mount in MOUNTS if ELIGIBLE[0] <= mount <= ELIGIBLE[1]]
    by_mount = {}
    for row in collapse_conditions(rows, config, conditions):
        by_mount.setdefault(row["mount_deg"], []).append(row)
    mount = min(eligible, key=lambda m: max(row["joint_total_deg"] for row in by_mount[m]))
    critical = by_mount[mount]
    worst = max(critical, key=lambda row: row["joint_total_deg"])
    clear = all(row["contiguous_path_clear"] is True for row in critical)
    travel_ok = all(row["in_declared_travel"] for row in critical)
    min_stage = float(worst["joint_total_deg"] / 2)
    stage_limit_pass = {
        str(limit): int(sum(
            max(row["joint_stage_deg"] for row in by_mount[m]) <= limit + 1e-9 for m in eligible
        )) for limit in STAGE_LIMITS
    }
    result.update({
        "kinematic_minimax_mount_deg": float(mount),
        "worst_total_joint_deg": worst["joint_total_deg"],
        "worst_stage_deg": min_stage,
        "limiting_conditions": [
            f'{row["rotor"]}:{row["condition"]}'
            for row in critical if abs(row["joint_total_deg"] - worst["joint_total_deg"]) < 1e-9
        ],
        "declared_travel_pass": travel_ok,
        "all_paths_geometry_clear": clear,
        "stage_limit_sensitivity_number_eligible_mounts": stage_limit_pass,
        "status": "kinematic candidate; hardware joint and torsional limits unverified" if clear else
                  "no demonstrated physical feasibility",
        "physical_optimum_deg": None,
    })
    if clear:
        result["geometry_screened_candidate_deg"] = float(mount)
    return result, by_mount


def simulate(cg, configurations):
    rows = []
    for station in stations(cg, configurations):
        for mount in MOUNTS:
            motor = float(station["outward_sign"] * mount)
            delta = float(station["rotor_target_deg"] - motor)
            fold = abs(delta)
            row = dict(station, mount_deg=float(mount), eligible=bool(ELIGIBLE[0] <= mount <= ELIGIBLE[1]),
                       motor_deg=motor, rotor_rel_motor_deg=delta, joint_total_deg=fold,
                       joint_stage_deg=fold / 2, nacelle_joint_deg=0.0)
            for method, ratios in cardan_ratios(PHASES, fold).items():
                low, high, harmonic, rms = speed_metrics(ratios)
                prefix = f"{method}_"
                row.update({prefix + "speed_min": low, prefix + "speed_max": high,
                            prefix + "speed_2rev_pct": None if harmonic is None else harmonic * 100,
                            prefix + "speed_rms_pct": None if rms is None else rms * 100})
            for case, (base, load) in LOSS_CASES.items():
                row[f"double_loss_{case}_pct"] = loss_percent((fold / 2, fold / 2), base, load)
                row[f"single_loss_{case}_pct"] = (
                    loss_percent((fold,), base, load) if fold < 90 else None
                )
            rows.append(row)
    return rows


def write_csv(path, rows):
    with path.open("w", encoding="utf-8-sig", newline="") as file:
        writer = csv.DictWriter(file, fieldnames=rows[0].keys())
        writer.writeheader()
        writer.writerows(rows)


def figure(path, fixed, aligned, nominal_choice, choice):
    windows_font = Path("C:/Windows/Fonts/msyh.ttc")
    if windows_font.exists():
        font_manager.fontManager.addfont(str(windows_font))
        plt.rcParams["font.family"] = font_manager.FontProperties(fname=windows_font).get_name()
    plt.rcParams["axes.unicode_minus"] = False
    fig, axes = plt.subplots(2, 2, figsize=(12.2, 7.5), layout="constrained")
    fig.set_facecolor("#f7fafc")
    fig.suptitle("倾转传动 · 安装角与转速波动", fontsize=18, fontweight="semibold", x=0.03, ha="left")
    colors = ("#146585", "#aa532b", "#548180", "#717683")
    ax = axes[0, 0]
    for family, label, color, style, width in [
        (aligned, "实际重心线 · 外向支路", colors[0], "-", 2.8),
        (fixed, "标称外偏 ±90°", colors[1], "--", 1.6),
    ]:
        maximums = [max(row["joint_stage_deg"] for row in family[m]) for m in MOUNTS]
        ax.plot(MOUNTS, maximums, label=label, color=color, linewidth=width, linestyle=style)
    ax.axvspan(*ELIGIBLE, color="#c7dfec", alpha=.45, zorder=-2)
    ax.axhline(30, color=colors[3], linestyle="--", linewidth=1, label="30° 单节假设限值")
    ax.set_title("全工况最大折角", loc="left", fontweight="semibold", pad=9)
    ax.set(xlabel="电机座外倾角 (°)", ylabel="双节等分后每节折角 (°)")
    for optimum, color in [(nominal_choice, colors[1]), (choice, colors[0])]:
        ax.scatter(optimum["kinematic_minimax_mount_deg"], optimum["worst_stage_deg"],
                   color=color, marker="o", s=28, zorder=5)
    ax.legend(fontsize=8, loc="upper center")

    ax = axes[0, 1]
    ratios = cardan_ratios(PHASES, 45)
    for name, label, color in [
        ("single", "单节", colors[1]), ("double_combined", "双节 · 分角偏差与相位误差", colors[0]),
        ("double_ideal", "双节理想 / 短舱共轴", colors[2])
    ]:
        ax.plot(np.rad2deg(PHASES), ratios[name], label=label, color=color, linewidth=2.2)
    ax.set_title("45° 总折角 · 单节峰谷比 2:1", loc="left", fontweight="semibold", pad=9)
    ax.set(xlabel="输入轴转角 (°)", ylabel="瞬时输出 / 输入转速")
    ax.set_xlim(0, 360)
    ax.set_xticks([0, 90, 180, 270, 360])
    ax.legend(fontsize=8, loc="upper right")

    ax = axes[1, 0]
    for name, label, color in [
        ("double_unequal", "分角 ±2°", colors[1]), ("double_misphased", "错相 5°", colors[2]),
        ("double_combined", "叠加误差", colors[0])
    ]:
        peak_2rev = [
            max(row[f"{name}_speed_2rev_pct"] for row in aligned[m]) for m in MOUNTS
        ]
        ax.plot(MOUNTS, peak_2rev, label=label, color=color, linewidth=2.0)
    ax.axvspan(*ELIGIBLE, color="#c7dfec", alpha=.45, zorder=-2)
    ax.set_title("双节加工与装配误差敏感性", loc="left", fontweight="semibold", pad=9)
    ax.set(xlabel="电机座外倾角 (°)", ylabel="最差 2/rev 振幅 (% 平均转速)")
    ax.legend(fontsize=8)

    ax = axes[1, 1]
    for case, label, color in zip(LOSS_CASES, ("低", "中", "高"), colors):
        maximums = [max(row[f"double_loss_{case}_pct"] for row in aligned[m]) for m in MOUNTS]
        ax.plot(MOUNTS, maximums, color=color, label=f"{label}损耗假设", linewidth=2.0)
    ax.axvspan(*ELIGIBLE, color="#c7dfec", alpha=.45, zorder=-2)
    candidate = choice["kinematic_minimax_mount_deg"]
    ax.axvline(candidate, color=colors[3], linestyle="--", linewidth=1, label=f"折角最小候选 {candidate:g}°")
    ax.set_title("两节串联效率敏感性", loc="left", fontweight="semibold", pad=9)
    ax.set(xlabel="电机座外倾角 (°)", ylabel="最大传动损耗 (%)")
    ax.legend(fontsize=8)
    for ax in axes.flat:
        ax.grid(color="#dce5ec", linewidth=.65, alpha=.8)
        ax.set_axisbelow(True)
        for spine in ("top", "right"):
            ax.spines[spine].set_visible(False)
    fig.savefig(path, dpi=240, facecolor=fig.get_facecolor())
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--geometry", type=Path, help="Optional geometry_summary.json input.")
    args = parser.parse_args()
    data = args.out / "data"
    figures = args.out / "figures"
    for directory in (data, figures):
        directory.mkdir(parents=True, exist_ok=True)
    source, cg, configurations = load_geometry(args.geometry or data / "geometry_summary.json")
    rows = simulate(cg, configurations)
    normal = {"hover", *(f"forward_{abs(int(angle))}" for angle in FORWARD)}
    scenarios = {"nominal_90": normal | {"oei_outward_90"},
                 "cg_outward": normal | {"oei_aligned_outward"},
                 "cg_alternative_inward": normal | {"oei_aligned_inward"}}
    selected = "revision" if "revision" in configurations else next(iter(configurations))
    summary = {
        "geometry_source": source, "cg_m": cg, "plot_configuration": selected,
        "physical_installation_optimum_deg": None, "mount_sweep_deg": [0, 50, .25],
        "eligible_mount_deg": ELIGIBLE, "declared_signed_tilt_travel_deg": TRAVEL,
        "axis_convention": "x aft, y starboard, z up; positive rotor angle points aft; "
                           "negative angle points forward; both motor cant angles are outboard in xz",
        "joint_assumptions": {
            "split_error_deg_per_stage": 2, "fork_phase_error_deg": 5,
            "coaxial_joint_ripple_pct": 0, "coaxial_articulated_joint_loss_pct": 0,
            "note": "Coaxial result covers the transmission joint only and requires nacelle travel "
                    "and obstruction clearance. No component ratings or measured efficiency were supplied.",
            "loss_expression_by_stage": "1 - eta = base + angle_multiplier * sin(stage_angle)^2",
            "loss_sensitivity_base_and_angle_multiplier": LOSS_CASES,
            "torsion": "speed harmonic is a kinematic excitation; no stiffness, modal or fatigue prediction",
        },
        "single_joint_at_45_deg": {
            "speed_ratio_min": float(1 / np.sqrt(2)), "speed_ratio_max": float(np.sqrt(2)),
            "max_min_ratio": 2.0, "two_per_rev_amplitude_pct":
                100 * speed_metrics(cardan_ratios(PHASES, 45)["single"])[2],
            "ripple_frequency_hz_at_b0": float(2 * 172.6 / (2 * np.pi)),
        },
        "cases": {},
    }
    curves = {}
    for config in configurations:
        curve_families = {name: optimize(rows, config, conditions) for name, conditions in scenarios.items()}
        summary["cases"][config] = {
            "sweeps": {name: result for name, (result, _) in curve_families.items()},
            "rotors": {
                rotor: [
                    {k: row[k] for k in ("condition", "rotor_target_deg", "in_declared_travel",
                                         "contiguous_path_clear", "cg_arm_m")}
                    for row in stations(cg, {config: configurations[config]}) if row["rotor"] == rotor
                ] for rotor in OUTBOARD
            },
        }
        curves[config] = curve_families
    write_csv(data / "gimbal_and_mount.csv", rows)
    (data / "gimbal_and_mount_summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8"
    )
    nominal_choice, fixed = curves[selected]["nominal_90"]
    choice, aligned = curves[selected]["cg_outward"]
    figure(figures / "gimbal_and_mount.png", fixed, aligned, nominal_choice, choice)
    print(f"Cardan: {len(rows)} cases; {selected} CG-aligned kinematic candidate "
          f"{choice['kinematic_minimax_mount_deg']:.2f} deg, "
          f"{choice['worst_stage_deg']:.2f} deg maximum per joint; {choice['status']}.")


if __name__ == "__main__":
    main()
