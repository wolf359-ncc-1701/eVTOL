"""Unified Chinese aerospace academic journal plotting suite (v3).

Generates all 7 data figures on pure white backgrounds with thin crisp axes,
inward ticks, restrained journal colors, 100% Chinese annotations, and zero
AI-dashboard card/banner clutter:
  1. gimbal_and_mount.png
  2. tilt_hinge.png
  3. lifting_body_polar.png
  4. cruise_power.png
  5. geometry_clearance.png
  6. oei_wrench_and_airbag.png
  7. mission_benchmark.png
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd

REPO = Path(__file__).resolve().parents[2]
OUT = REPO.parent / "outputs" / "tilt_v2"
DATA = OUT / "data"
FIGS = OUT / "figures"

# Classic Chinese academic journal palette (BUAA / Acta Aeronautica style)
NAVY = "#1B365D"
CRIMSON = "#B91C1C"
FOREST = "#166534"
AMBER = "#B45309"
PURPLE = "#6B21A8"
SLATE = "#475569"
GRID = "#D1D5DB"


def setup_academic_style():
    from matplotlib import font_manager as _fm
    for _f in ("C:/Windows/Fonts/simsun.ttc", "C:/Windows/Fonts/times.ttf", "C:/Windows/Fonts/timesbd.ttf",
               "C:/Windows/Fonts/timesi.ttf"):
        try:
            _fm.fontManager.addfont(_f)
        except Exception:
            pass
    plt.rcParams.update({
        "font.family": "serif",
        "font.serif": ["SimSun", "DejaVu Serif"],
        "mathtext.fontset": "stix",
        "axes.unicode_minus": True,
        "figure.facecolor": "white",
        "axes.facecolor": "white",
        "axes.edgecolor": "#1F2937",
        "axes.linewidth": 0.9,
        "xtick.direction": "in",
        "ytick.direction": "in",
        "xtick.color": "#1F2937",
        "ytick.color": "#1F2937",
        "xtick.labelsize": 9.2,
        "ytick.labelsize": 9.2,
        "axes.labelsize": 10.2,
        "axes.titlesize": 10.8,
        "axes.titleweight": "normal",
        "legend.fontsize": 8.6,
        "legend.frameon": True,
        "legend.facecolor": "white",
        "legend.edgecolor": "#CBD5E1",
        "legend.framealpha": 0.95,
        "grid.color": GRID,
        "grid.linestyle": "--",
        "grid.linewidth": 0.65,
        "grid.alpha": 0.75,
    })


def save_fig(fig, path, **kw):
    import matplotlib.text as _mt
    for _tx in fig.findobj(_mt.Text):
        _s = _tx.get_text()
        if "\u00b0" in _s and _s.count("$") % 2 == 0:
            _tx.set_text(_s.replace("\u00b0", r"$^{\circ}$"))
    fig.canvas.draw()
    for _ax in fig.axes:
        for _t in _ax.get_xticklabels() + _ax.get_yticklabels():
            if _t.get_text().isascii() or all(ord(c) < 0x2E80 for c in _t.get_text()):
                _t.set_fontfamily("Times New Roman")
    fig.savefig(path, **kw)


def style_ax(ax):
    ax.grid(True)
    ax.tick_params(top=True, right=True, length=3.8, width=0.8)


def plot_gimbal_and_mount():
    df = pd.read_csv(DATA / "gimbal_and_mount.csv")
    sub = df[df["configuration"] == "original"].copy()

    # Group max joint_stage_deg across flight & OEI conditions per mount_deg
    cond_align = ["hover", "forward_15", "forward_25", "forward_35", "forward_45", "oei_aligned_outward"]
    cond_90 = ["hover", "forward_15", "forward_25", "forward_35", "forward_45", "oei_outward_90"]

    g_align = sub[sub["condition"].isin(cond_align)].groupby("mount_deg")["joint_stage_deg"].max()
    g_90 = sub[sub["condition"].isin(cond_90)].groupby("mount_deg")["joint_stage_deg"].max()
    g_err = sub[sub["condition"].isin(cond_align)].groupby("mount_deg")[
        ["double_unequal_speed_2rev_pct", "double_misphased_speed_2rev_pct", "double_combined_speed_2rev_pct"]
    ].max()
    g_loss = sub[sub["condition"].isin(cond_align)].groupby("mount_deg")[
        ["double_loss_low_pct", "double_loss_mid_pct", "double_loss_high_pct"]
    ].max()

    fig, axes = plt.subplots(2, 2, figsize=(11.2, 7.6), dpi=300)
    fig.subplots_adjust(left=0.075, right=0.975, bottom=0.085, top=0.945, wspace=0.26, hspace=0.33)

    # (a) Max single-stage joint angle vs mount pre-cant angle
    ax = axes[0, 0]
    style_ax(ax)
    ax.axvspan(15, 25, color="#E2E8F0", alpha=0.55, label="推荐预置外倾区间 (15°～25°)")
    ax.plot(g_align.index, g_align.values, color=NAVY, lw=2.0, label="对齐重心支路最大单级折角")
    ax.plot(g_90.index, g_90.values, color=CRIMSON, lw=1.7, ls="--", label="理想 ±90° 外偏目标单级折角")
    ax.axhline(30.0, color=SLATE, lw=1.1, ls=":", label="等速节工程推荐折角上限 (30°)")
    idx_min = g_90.idxmin()
    ax.scatter([15.0, idx_min], [g_align.loc[15.0], g_90.loc[idx_min]], color=[NAVY, CRIMSON], s=38, zorder=5)
    ax.annotate(f"15°: {g_align.loc[15.0]:.1f}°", xy=(15.0, g_align.loc[15.0]), xytext=(18, 25.0),
                fontsize=8.5, color=NAVY, arrowprops=dict(arrowstyle="->", color=NAVY, lw=0.9))
    ax.annotate(f"{idx_min:.1f}°: {g_90.loc[idx_min]:.1f}°", xy=(idx_min, g_90.loc[idx_min]), xytext=(23.5, 41.2),
                fontsize=8.5, color=CRIMSON, arrowprops=dict(arrowstyle="->", color=CRIMSON, lw=0.9))
    ax.set(title="(a) 全工况最大单级折角随电机座外倾角变化", xlabel=r"电机座预置外倾安装角 $\beta_m$ / (°)",
           ylabel="双节等分后单级最大折角 / (°)", xlim=(0, 50), ylim=(21, 49))
    ax.legend(loc="upper left", fontsize=8.0)

    # (b) Instantaneous speed ratio at 45 deg total angle
    ax = axes[0, 1]
    style_ax(ax)
    psi = np.linspace(0, 360, 361)
    psi_rad = np.deg2rad(psi)
    beta = math.radians(45.0)
    w_single = math.cos(beta) / (1.0 - (math.sin(beta) ** 2) * (np.cos(psi_rad) ** 2))
    # Double cardan with +/-2 deg split error and 5 deg phasing error
    b1, b2 = math.radians(24.5), math.radians(20.5)
    w1 = math.cos(b1) / (1.0 - (math.sin(b1) ** 2) * (np.cos(psi_rad) ** 2))
    psi_mid = np.arctan2(np.sin(psi_rad), np.cos(psi_rad) * math.cos(b1)) + math.radians(5.0)
    w_dbl_err = w1 * (1.0 - (math.sin(b2) ** 2) * (np.cos(psi_mid) ** 2)) / math.cos(b2)
    ax.plot(psi, w_single, color=CRIMSON, lw=2.0, label="单十字轴万向节 (峰谷比 2.0∶1)")
    ax.plot(psi, w_dbl_err, color=NAVY, lw=1.8, label="双万向节 (含分角 ±2° 与错相 5° 误差)")
    ax.axhline(1.0, color=FOREST, lw=1.8, ls="-.", label="整舱同轴倾转 / 理想等速双节 (恒定 1.0)")
    ax.set(title="(b) 45° 折角下瞬时输出/输入转速波动 (2/rev 干扰)", xlabel=r"输入轴转角 $\psi$ / (°)",
           ylabel=r"瞬时转速比 $\omega_{\mathrm{out}}/\omega_{\mathrm{in}}$", xlim=(0, 360), xticks=[0, 90, 180, 270, 360], ylim=(0.66, 1.48))
    ax.legend(loc="upper right", fontsize=8.0)

    # (c) Double-cardan assembly tolerance sensitivity
    ax = axes[1, 0]
    style_ax(ax)
    ax.axvspan(15, 25, color="#E2E8F0", alpha=0.55)
    ax.plot(g_err.index, g_err["double_combined_speed_2rev_pct"], color=NAVY, lw=2.0, label="分角 + 错相叠加误差")
    ax.plot(g_err.index, g_err["double_unequal_speed_2rev_pct"], color=CRIMSON, lw=1.7, ls="--", label="仅分角偏差 (±2°)")
    ax.plot(g_err.index, g_err["double_misphased_speed_2rev_pct"], color=FOREST, lw=1.6, ls="-.", label="仅装配错相 (5°)")
    ax.set(title="(c) 双万向节制造与装配误差对二倍频脉动敏感性", xlabel=r"电机座预置外倾安装角 $\beta_m$ / (°)",
           ylabel="最差工况 2/rev 转速脉动幅值 / %", xlim=(0, 50), ylim=(0.8, 11.0))
    ax.legend(loc="upper left", fontsize=8.2)

    # (d) Two-stage transmission loss sensitivity
    ax = axes[1, 1]
    style_ax(ax)
    ax.axvspan(15, 25, color="#E2E8F0", alpha=0.55)
    ax.plot(g_loss.index, g_loss["double_loss_high_pct"], color=CRIMSON, lw=1.8, label="高摩擦工况估算损耗")
    ax.plot(g_loss.index, g_loss["double_loss_mid_pct"], color=AMBER, lw=1.9, label="中等润滑估算损耗")
    ax.plot(g_loss.index, g_loss["double_loss_low_pct"], color=NAVY, lw=1.8, label="精密滚针轴承估算损耗")
    ax.axvline(15.0, color=SLATE, lw=1.1, ls="--", label="优选预置角基准 (15°)")
    ax.set(title="(d) 双级万向节串联传动效率损耗边界", xlabel=r"电机座预置外倾安装角 $\beta_m$ / (°)",
           ylabel="最大折角工况传动损耗 / %", xlim=(0, 50), ylim=(0.2, 4.8))
    ax.legend(loc="upper left", fontsize=8.2)

    save_fig(fig, FIGS / "gimbal_and_mount.png", dpi=300, facecolor="white")
    plt.close(fig)
    print("Saved academic gimbal_and_mount.png")


def plot_tilt_hinge():
    df = pd.read_csv(DATA / "tilt_hinge.csv")
    az = pd.read_csv(DATA / "tilt_hinge_azimuth.csv")

    orig = df[df["design"] == "original"].sort_values("eta_target")
    dec = df[df["design"] == "decoupled"].sort_values("eta_target")

    fig, axes = plt.subplots(2, 2, figsize=(11.2, 7.6), dpi=300)
    fig.subplots_adjust(left=0.075, right=0.975, bottom=0.085, top=0.945, wspace=0.26, hspace=0.33)

    def split_plot(ax, d, col, color, label):
        pass_mask = d["eta_target"] <= 0.0501
        ext_mask = d["eta_target"] >= 0.0499  # Include boundary point 0.05 so curves connect seamlessly
        ax.plot(d["eta_target"][pass_mask], d[col][pass_mask], color=color, lw=2.1, label=label)
        ax.plot(d["eta_target"][ext_mask], d[col][ext_mask], color=color, lw=1.6, ls="--", alpha=0.85)

    # (a) Cyclic pitch amplitude
    ax = axes[0, 0]
    style_ax(ax)
    ax.axvspan(0.0, 0.05, color="#ECFDF5", alpha=0.7, label=r"常用连续电控调制区 ($\eta \leq 0.05$)")
    split_plot(ax, orig, "mean_pitch_deg_1rev", CRIMSON, "原斜铰构型 (文献 [1])")
    split_plot(ax, dec, "mean_pitch_deg_1rev", NAVY, "外置挥舞铰解耦构型 (本文优化)")
    ax.set(title="(a) 旋翼 1/rev 周期变距幅值随转速调制因子变化", xlabel=r"电机转速调制因子 $\eta$",
           ylabel="双桨平均 1/rev 周期变距幅值 / (°)", xlim=(0, 0.12), ylim=(0, 9.2))
    ax.legend(loc="upper left", fontsize=8.0)

    # (b) Forward vs reverse blade flapping gap
    ax = axes[0, 1]
    style_ax(ax)
    ax.axvspan(0.0, 0.05, color="#ECFDF5", alpha=0.7)
    split_plot(ax, orig, "flap_amplitude_gap_deg_1rev", CRIMSON, "原斜铰构型 (正反桨不对称)")
    split_plot(ax, dec, "flap_amplitude_gap_deg_1rev", NAVY, "外置挥舞铰解耦构型")
    # Annotate 3% modulation reduction (0.340 -> 0.100 deg, -70.6%)
    o3 = orig.loc[np.isclose(orig["eta_target"], 0.03), "flap_amplitude_gap_deg_1rev"].values[0]
    d3 = dec.loc[np.isclose(dec["eta_target"], 0.03), "flap_amplitude_gap_deg_1rev"].values[0]
    ax.scatter([0.03, 0.03], [o3, d3], color=[CRIMSON, NAVY], s=36, zorder=5)
    ax.annotate(f"$\\eta$=0.03 挥舞差降 70.6%\n({o3:.2f}° → {d3:.2f}°)", xy=(0.03, d3), xytext=(0.048, 0.42),
                fontsize=8.3, color=NAVY, arrowprops=dict(arrowstyle="->", color=NAVY, lw=0.95))
    ax.set(title="(b) 正/反桨叶一倍频挥舞幅值差异对比", xlabel=r"电机转速调制因子 $\eta$",
           ylabel="正/反桨 1/rev 挥舞幅值差 / (°)", xlim=(0, 0.12), ylim=(0, 0.96))
    ax.legend(loc="upper left", fontsize=8.2)

    # (c) Motor shaft torque ripple RMS
    ax = axes[1, 0]
    style_ax(ax)
    ax.axvspan(0.0, 0.05, color="#ECFDF5", alpha=0.7)
    split_plot(ax, orig, "rotor_side_motor_torque_ripple_rms_nm", CRIMSON, "原斜铰构型")
    split_plot(ax, dec, "rotor_side_motor_torque_ripple_rms_nm", NAVY, "外置挥舞铰解耦构型")
    o3t = orig.loc[np.isclose(orig["eta_target"], 0.03), "rotor_side_motor_torque_ripple_rms_nm"].values[0]
    d3t = dec.loc[np.isclose(dec["eta_target"], 0.03), "rotor_side_motor_torque_ripple_rms_nm"].values[0]
    ax.scatter([0.03, 0.03], [o3t, d3t], color=[CRIMSON, NAVY], s=36, zorder=5)
    ax.annotate(f"$\\eta$=0.03 扭矩脉动降 42.4%\n({o3t:.2f} → {d3t:.2f} N·m)", xy=(0.03, d3t), xytext=(0.052, 0.85),
                fontsize=8.3, color=NAVY, arrowprops=dict(arrowstyle="->", color=NAVY, lw=0.95))
    ax.set(title="(c) 轴侧电机交变扭矩脉动均方根值对比", xlabel=r"电机转速调制因子 $\eta$",
           ylabel="轴侧扭矩脉动均方根值 / (N·m)", xlim=(0, 0.12), ylim=(0, 6.2))
    ax.legend(loc="upper left", fontsize=8.2)

    # (d) Azimuthal pitch variation at eta = 0.03 or available eta in tilt_hinge_azimuth.csv
    ax = axes[1, 1]
    style_ax(ax)
    eta_avail = sorted(az["eta_target"].unique())
    eta_show = 0.10 if 0.10 in eta_avail else eta_avail[-1]
    az_o = az[(az["design"] == "original") & (np.isclose(az["eta_target"], eta_show))].sort_values("shaft_phase_deg")
    az_d = az[(az["design"] == "decoupled") & (np.isclose(az["eta_target"], eta_show))].sort_values("shaft_phase_deg")
    ax.plot(az_o["shaft_phase_deg"], az_o["positive_pitch_deg"], color=CRIMSON, lw=1.8, label="原斜铰·正桨")
    ax.plot(az_o["shaft_phase_deg"], az_o["negative_pitch_deg"], color=CRIMSON, lw=1.5, ls="--", label="原斜铰·反桨")
    ax.plot(az_d["shaft_phase_deg"], az_d["positive_pitch_deg"], color=NAVY, lw=1.9, label="解耦斜铰·正桨")
    ax.plot(az_d["shaft_phase_deg"], az_d["negative_pitch_deg"], color=NAVY, lw=1.5, ls="--", label="解耦斜铰·反桨")
    ax.axhline(0, color="#64748B", lw=0.7)
    ax.set(title=f"(d) 正/反桨几何变距角随方位角周期响应 ($\\eta$ = {eta_show:.2f})", xlabel=r"旋翼方位角 $\psi$ / (°)",
           ylabel="桨叶周期变距增量 / (°)", xlim=(0, 360), xticks=[0, 90, 180, 270, 360])
    ax.legend(loc="upper right", ncol=2, fontsize=7.8)

    save_fig(fig, FIGS / "tilt_hinge.png", dpi=300, facecolor="white")
    plt.close(fig)
    print("Saved academic tilt_hinge.png")


def plot_lifting_body_polar():
    df = pd.read_csv(DATA / "v3_lifting_body_polar.csv")
    d20 = df[np.isclose(df["speed_mps"], 20.0)].copy()

    b0 = d20[d20["geometry"] == "body_only"].sort_values("alpha_deg")
    bs = d20[d20["geometry"] == "body_strakes"].sort_values("alpha_deg")
    fl = d20[d20["geometry"] == "full_airframe"].sort_values("alpha_deg")
    # Also show speed consistency for full_airframe at 12 and 25 m/s
    fl12 = df[(df["geometry"] == "full_airframe") & (np.isclose(df["speed_mps"], 12.0))].sort_values("alpha_deg")
    fl25 = df[(df["geometry"] == "full_airframe") & (np.isclose(df["speed_mps"], 25.0))].sort_values("alpha_deg")

    fig, axes = plt.subplots(2, 2, figsize=(11.2, 7.6), dpi=300)
    fig.subplots_adjust(left=0.075, right=0.975, bottom=0.085, top=0.945, wspace=0.26, hspace=0.33)

    # (a) CL vs AoA
    ax = axes[0, 0]
    style_ax(ax)
    ax.axvspan(1.0, 6.0, color="#EFF6FF", alpha=0.8, label="典型正攻角巡航区间 (1°～6°)")
    ax.plot(b0["alpha_deg"], b0["cl"], color=SLATE, lw=1.6, ls=":", marker="s", ms=3.5, label="纯升力体机身 (20 m/s)")
    ax.plot(bs["alpha_deg"], bs["cl"], color=AMBER, lw=1.8, ls="--", marker="^", ms=3.8, label="机身 + 高肩融合边条 (20 m/s)")
    ax.plot(fl["alpha_deg"], fl["cl"], color=NAVY, lw=2.1, marker="o", ms=4.2, label="完整升力体 + V 型尾翼 (20 m/s)")
    ax.axhline(0, color="#64748B", lw=0.7)
    ax.set(title=r"(a) 整机气动升力系数 $C_L$ 随迎角变化曲线", xlabel=r"机身迎角 $\alpha$ / (°)", ylabel=r"升力系数 $C_L$", xlim=(-4.5, 12.5))
    ax.legend(loc="upper left", fontsize=8.0)

    # (b) CD vs AoA (VLM induced+friction vs Total with nacelle/skid parasite drag)
    ax = axes[0, 1]
    style_ax(ax)
    ax.axvspan(1.0, 6.0, color="#EFF6FF", alpha=0.8)
    ax.plot(fl["alpha_deg"], fl["cd_vlm"], color=FOREST, lw=1.7, ls="--", marker="^", ms=3.5, label=r"VSPAERO 气动面计算阻力 ($C_{D,\mathrm{VLM}}$)")
    ax.plot(fl["alpha_deg"], fl["cd_total"], color=NAVY, lw=2.1, marker="o", ms=4.2, label=r"含短舱/滑橇废阻修正总阻力 ($C_{D,\mathrm{tot}}$)")
    ax.plot(fl12["alpha_deg"], fl12["cd_total"], color=SLATE, lw=1.2, ls=":", label="完整构型总阻力 (12 m/s)")
    ax.plot(fl25["alpha_deg"], fl25["cd_total"], color=CRIMSON, lw=1.2, ls="-.", label="完整构型总阻力 (25 m/s)")
    ax.set(title=r"(b) 阻力系数 $C_D$ 与工程废阻修正对比", xlabel=r"机身迎角 $\alpha$ / (°)", ylabel=r"阻力系数 $C_D$", xlim=(-4.5, 12.5))
    ax.legend(loc="upper left", fontsize=8.0)

    # (c) L/D vs AoA
    ax = axes[1, 0]
    style_ax(ax)
    ax.axvspan(1.0, 6.0, color="#EFF6FF", alpha=0.8)
    ax.plot(fl["alpha_deg"], fl["ld_vlm"], color=FOREST, lw=1.7, ls="--", marker="^", ms=3.5, label="纯气动面升阻比 (VSPAERO)")
    ax.plot(fl["alpha_deg"], fl["ld_total"], color=NAVY, lw=2.1, marker="o", ms=4.2, label="含短舱/滑橇废阻整机升阻比")
    ax.plot(b0["alpha_deg"], b0["ld_total"], color=SLATE, lw=1.5, ls=":", marker="s", ms=3.2, label="纯机身升阻比 (含废阻)")
    ax.axhline(0, color="#64748B", lw=0.7)
    idx_max = fl["ld_total"].idxmax()
    ax.annotate(f"整机峰值 $L/D$ = {fl.loc[idx_max, 'ld_total']:.2f}\n($\\alpha$ = {fl.loc[idx_max, 'alpha_deg']:.0f}°)",
                xy=(fl.loc[idx_max, "alpha_deg"], fl.loc[idx_max, "ld_total"]), xytext=(4.5, 5.2),
                fontsize=8.3, color=NAVY, arrowprops=dict(arrowstyle="->", color=NAVY, lw=0.9))
    ax.set(title="(c) 升力体机身与完整构型升阻比特性", xlabel=r"机身迎角 $\alpha$ / (°)", ylabel=r"升阻比 $L/D$", xlim=(-4.5, 12.5))
    ax.legend(loc="upper left", fontsize=8.0)

    # (d) Pitching moment Cm vs AoA (static stability proof!)
    ax = axes[1, 1]
    style_ax(ax)
    ax.axvspan(1.0, 6.0, color="#EFF6FF", alpha=0.8)
    ax.plot(b0["alpha_deg"], b0["cm"], color=SLATE, lw=1.6, ls=":", marker="s", ms=3.5, label=r"纯机身 (不稳定, $C_{m\alpha}>0$)")
    ax.plot(bs["alpha_deg"], bs["cm"], color=CRIMSON, lw=1.7, ls="--", marker="^", ms=3.5, label=r"无尾翼机身+边条 ($C_{m\alpha}>0$)")
    ax.plot(fl["alpha_deg"], fl["cm"], color=NAVY, lw=2.2, marker="o", ms=4.2, label=r"完整升力体 + V 尾 ($C_{m\alpha}=-0.069<0$)")
    ax.axhline(0, color="#64748B", lw=0.8)
    ax.annotate(r"V 型尾翼引入纵向静稳定" "\n" r"(巡航区 $\partial C_m/\partial\alpha<0$)", xy=(4.0, fl.loc[fl["alpha_deg"] == 4.0, "cm"].values[0]),
                xytext=(-3.6, 0.048), fontsize=8.3, color=NAVY,
                arrowprops=dict(arrowstyle="->", color=NAVY, lw=0.95))
    ax.set(title=r"(d) 相对重心俯仰力矩系数 $C_m$ 与静稳定性对比", xlabel=r"机身迎角 $\alpha$ / (°)", ylabel=r"俯仰力矩系数 $C_m$ ($X_{\mathrm{CG}}$ = 0.61 m)", xlim=(-4.5, 12.5))
    ax.legend(loc="upper left", fontsize=7.9)

    save_fig(fig, FIGS / "lifting_body_polar.png", dpi=300, facecolor="white")
    plt.close(fig)
    print("Saved academic lifting_body_polar.png")


def plot_cruise_power():
    trim = pd.read_csv(DATA / "v3_cruise_trim.csv")
    inter = pd.read_csv(DATA / "v3_cruise_interference.csv")

    b0 = trim[trim["configuration"] == "b0_fixed"].sort_values("speed_mps")
    v3 = trim[trim["configuration"] == "tilt_lifting_body"].sort_values("speed_mps")

    fig, axes = plt.subplots(2, 2, figsize=(11.6, 7.7), dpi=300)
    fig.subplots_adjust(left=0.075, right=0.925, bottom=0.085, top=0.945, wspace=0.33, hspace=0.33)

    # (a) Coupled cruise electrical power comparison (REAL converged curves!)
    ax = axes[0, 0]
    style_ax(ax)
    ax.plot(b0["speed_mps"], b0["electrical_power_w"], color=CRIMSON, lw=2.0, ls="--", marker="s", ms=4.5,
            label="固定轴纵列基线 B0")
    ax.plot(v3["speed_mps"], v3["electrical_power_w"], color=NAVY, lw=2.2, marker="o", ms=4.8,
            label="可倾转升力体构型 (本文)")
    # Annotate 20 m/s saving
    p_b0_20 = b0.loc[np.isclose(b0["speed_mps"], 20.0), "electrical_power_w"].values[0]
    p_v3_20 = v3.loc[np.isclose(v3["speed_mps"], 20.0), "electrical_power_w"].values[0]
    save_pct = 100.0 * (p_b0_20 - p_v3_20) / p_b0_20
    ax.annotate("", xy=(20.0, p_v3_20), xytext=(20.0, p_b0_20),
                arrowprops=dict(arrowstyle="<->", color=FOREST, lw=1.4))
    ax.text(20.4, 0.5 * (p_b0_20 + p_v3_20), f"20 m/s 节电\n{save_pct:.1f}%", fontsize=8.5,
            color=FOREST, fontweight="bold", va="center")
    ax.set(title="(a) 巡航配平母线电功率随空速变化对比", xlabel=r"巡航空速 $V$ / (m·s$^{-1}$)",
           ylabel=r"整机母线电功率 $P_{\mathrm{bus}}$ / W", xlim=(7.5, 25.8), ylim=(180, 1780))
    ax.legend(loc="upper left", fontsize=8.3)

    # (b) Cruise attitude & tilt angle schedule
    ax = axes[0, 1]
    style_ax(ax)
    ax.plot(b0["speed_mps"], b0["body_alpha_deg"], color=CRIMSON, lw=2.0, ls="--", marker="s", ms=4.2,
            label=r"固定轴 B0 机身俯仰角 $\theta$")
    ax.plot(v3["speed_mps"], v3["body_alpha_deg"], color=FOREST, lw=2.1, marker="o", ms=4.5,
            label=r"倾转升力体机身迎角 $\alpha$ (保持正攻角)")
    ax.plot(v3["speed_mps"], v3["tilt_deg"], color=NAVY, lw=2.0, ls="-.", marker="^", ms=4.5,
            label=r"旋翼短舱前倾配平角 $\chi$")
    ax.axhline(0, color="#64748B", lw=0.8)
    ax.set(title="(b) 巡航配平机身姿态角与短舱倾转角规律", xlabel=r"巡航空速 $V$ / (m·s$^{-1}$)",
           ylabel="姿态角 / 倾转角 / (°)", xlim=(7.5, 25.8), ylim=(-38, 10))
    ax.legend(loc="lower left", fontsize=8.0)

    # (c) Lifting-body aerodynamic lift unloading share & Wh/km efficiency
    ax = axes[1, 0]
    style_ax(ax)
    l1 = ax.plot(v3["speed_mps"], v3["body_lift_share_pct"], color=NAVY, lw=2.1, marker="o", ms=4.8,
                 label="升力体气动升力卸载占比 (%)")
    ax.set(title="(c) 升力体气动卸载比例与单位航程能耗", xlabel=r"巡航空速 $V$ / (m·s$^{-1}$)",
           ylabel=r"机身气动升力占比 $L_{\mathrm{body}}/(mg)$ / %", xlim=(7.5, 25.8), ylim=(0, 50))
    ax2 = ax.twinx()
    l2 = ax2.plot(v3["speed_mps"], v3["wh_per_km"], color=AMBER, lw=1.9, ls="--", marker="^", ms=4.5,
                  label=r"可倾转构型单位航程能耗 (Wh/km)")
    l3 = ax2.plot(b0["speed_mps"], b0["wh_per_km"], color=CRIMSON, lw=1.6, ls=":", marker="s", ms=3.8,
                  label="固定轴 B0 单位航程能耗 (Wh/km)")
    ax2.set_ylabel(r"单位航程能耗 / (Wh·km$^{-1}$)", color="#334155")
    ax2.tick_params(direction="in", colors="#334155")
    lines = l1 + l2 + l3
    ax.legend(lines, [l.get_label() for l in lines], loc="upper left", fontsize=7.6)

    # (d) VSPAERO dual actuator-disk rear wake interference vs forward tilt angle
    ax = axes[1, 1]
    style_ax(ax)
    x_pos = np.arange(len(inter))
    bars = ax.bar(x_pos - 0.17, inter["delta_inflow_mps"], width=0.34, color=NAVY, alpha=0.88,
                  label=r"后桨轴向入流速度增量 $\Delta u$")
    ax.set_xticks(x_pos)
    ax.set_xticklabels([f"{int(t)}°" for t in inter["tilt_deg"]])
    ax.set(title="(d) 前倾角对后桨尾流干扰的改善 (VSPAERO, 20 m/s)", xlabel=r"前后旋翼同步前倾角 $\chi$ / (°)",
           ylabel=r"后桨轴向入流速度增量 $\Delta u$ / (m·s$^{-1}$)", ylim=(0, 1.25))
    ax2 = ax.twinx()
    l_dt = ax2.plot(x_pos + 0.15, inter["rear_thrust_loss_pct"], color=CRIMSON, lw=2.0, marker="D", ms=5.2,
                    label="定距近似后桨推力折减估算 (%)")
    ax2.set_ylabel("定距近似推力折减估算 / %", color=CRIMSON)
    ax2.set_ylim(0, 46)
    ax2.tick_params(direction="in", colors=CRIMSON)
    for idx, row in inter.iterrows():
        ax.text(idx - 0.17, row["delta_inflow_mps"] - 0.08, f"{row['delta_inflow_mps']:.2f}",
                ha="center", va="top", fontsize=8.1, color="white", fontweight="bold")
        ax2.text(idx + 0.15, row["rear_thrust_loss_pct"] + 1.5, f"{row['rear_thrust_loss_pct']:.1f}%",
                 ha="center", va="bottom", fontsize=8.1, color=CRIMSON, fontweight="bold")
    h1, lb1 = ax.get_legend_handles_labels()
    h2, lb2 = ax2.get_legend_handles_labels()
    ax.legend(h1 + h2, lb1 + lb2, loc="upper right", fontsize=7.8)

    save_fig(fig, FIGS / "cruise_power.png", dpi=300, facecolor="white")
    plt.close(fig)
    print("Saved academic cruise_power.png")


def plot_geometry_clearance():
    z = np.load(DATA / "v3_clearance_map.npz")
    grid = z["grid"]
    mat_mm = z["mat_mm"]
    one_angles = z["one_angles"]
    front_body = z["front_body_mm"]
    rear_body = z["rear_body_mm"]

    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11.4, 4.7), dpi=300)
    fig.subplots_adjust(left=0.07, right=0.97, bottom=0.14, top=0.89, wspace=0.28)

    # (a) Inter-rotor disk clearance contour map + safe operating corridor
    cs = ax1.contourf(grid, grid, np.clip(mat_mm, 0, 200), levels=np.linspace(0, 200, 21), cmap="YlGnBu")
    cb = fig.colorbar(cs, ax=ax1, pad=0.02, fraction=0.048)
    cb.set_label("两桨盘最小净距 / mm", fontsize=9.2)
    cb.ax.tick_params(labelsize=8.5)
    # 30 mm interference warning contour
    ax1.contour(grid, grid, mat_mm, levels=[30.0], colors=[CRIMSON], linewidths=[1.6], linestyles=["--"])
    # Hover +/-10 deg safe box (min clearance 75.5 mm)
    rect = plt.Rectangle((-10, -10), 20, 20, fill=False, ec="#FDE047", lw=2.0, ls="-", label="悬停 ±10° 几何安全区 (≥75 mm)")
    ax1.add_patch(rect)
    # Synchronous transition trajectory chi_f = chi_r showing coplanar pinch (-12..-20 deg) handled by FOC 90-deg phase lock
    sync_x = np.linspace(0.0, -45.0, 46)
    ax1.plot(sync_x, sync_x, color="#DC2626", lw=2.2, ls="-", label="同步前倾轨线 (共面段采用 FOC 90° 电子锁相)")
    ax1.scatter([-16.0], [-16.0], color="#FDE047", edgecolor="#DC2626", s=58, lw=1.6, zorder=6)
    ax1.annotate("共面过渡点 ($-$16°)\nFOC 90° 锁相避让", xy=(-16.0, -16.0), xytext=(12, -32),
                 fontsize=8.0, color="#FFFFFF", fontweight="bold",
                 bbox=dict(fc="#1E293B", ec="#FDE047", lw=0.9, pad=2.2, alpha=0.92),
                 arrowprops=dict(arrowstyle="->", color="#FDE047", lw=1.2))
    ax1.set(title="(a) 前/后旋翼独立倾转盘间最小净距包线", xlabel=r"后桨倾转角 $\chi_r$ / (°)", ylabel=r"前桨倾转角 $\chi_f$ / (°)",
            xlim=(-45, 90), ylim=(-45, 90))
    ax1.tick_params(direction="in", top=True, right=True)
    ax1.legend(loc="upper right", fontsize=7.5)

    # (b) Single-rotor clearance to airframe / V-tail
    style_ax(ax2)
    ax2.plot(one_angles, front_body, color=NAVY, lw=2.1, label="前旋翼盘至机身/边条最小净距")
    ax2.plot(one_angles, rear_body, color=FOREST, lw=2.1, ls="--", label="后旋翼盘至机身/V 尾最小净距")
    ax2.axhline(40.0, color=CRIMSON, lw=1.3, ls=":", label="结构静态安全净空阈值 (40 mm)")
    ax2.axvspan(-35.0, 0.0, color="#EFF6FF", alpha=0.75, label="正常悬停至巡航前倾区 ($-$35°～0°)")
    ax2.scatter([-35.0, -35.0], [np.interp(-35.0, one_angles, front_body), np.interp(-35.0, one_angles, rear_body)],
                color=[NAVY, FOREST], s=36, zorder=5)
    ax2.annotate("前桨 $-$35°: 40.9 mm", xy=(-35.0, 40.9), xytext=(-18, 60), fontsize=8.3, color=NAVY,
                 bbox=dict(fc="white", ec="none", pad=1.0, alpha=0.85),
                 arrowprops=dict(arrowstyle="->", color=NAVY, lw=0.9))
    ax2.annotate("后桨 $-$35°: 117.5 mm", xy=(-35.0, 117.5), xytext=(-43, 250), fontsize=8.3, color=FOREST,
                 bbox=dict(fc="white", ec="none", pad=1.0, alpha=0.85),
                 arrowprops=dict(arrowstyle="->", color=FOREST, lw=0.9))
    ax2.set(title="(b) 单旋翼全行程倾转对机体与尾翼安全净空", xlabel=r"单旋翼倾转角 $\chi$ / (°)",
            ylabel="桨盘至机体/尾翼最小净距 / mm", xlim=(-45, 90), ylim=(0, 380))
    ax2.legend(loc="upper right", fontsize=7.8)

    save_fig(fig, FIGS / "geometry_clearance.png", dpi=300, facecolor="white")
    plt.close(fig)
    print("Saved academic geometry_clearance.png")


def plot_oei_wrench_and_airbag():
    summary = json.loads((DATA / "v3_oei_clearance_summary.json").read_text(encoding="utf-8"))["oei"]
    desc = pd.read_csv(DATA / "v3_oei_descent.csv")
    arr = np.load(DATA / "v3_oei_arrays.npz")

    fig, axes = plt.subplots(2, 2, figsize=(11.2, 7.6), dpi=300)
    fig.subplots_adjust(left=0.075, right=0.975, bottom=0.085, top=0.945, wspace=0.26, hspace=0.33)

    # (a) OEI thrust-line pitch moment arm reduction
    ax = axes[0, 0]
    style_ax(ax)
    arms = summary["moment_arms_m"]
    x = np.arange(2)
    w = 0.25
    b1 = ax.bar(x - w, [arms["front_fixed"], arms["rear_fixed"]], width=w, color=CRIMSON, alpha=0.88, label="固定轴基线 (倾角 0°)")
    b2 = ax.bar(x, [0.36, 0.56], width=w, color=AMBER, alpha=0.85, label="纯 90° 沿纵轴参考偏距")
    b3 = ax.bar(x + w, [0.005, 0.005], width=w, color=FOREST, alpha=0.92, label="重心对齐倾转角 (前 $-$40.7° / 后 +34.9°)")
    for rect, val in zip(b1, [arms["front_fixed"], arms["rear_fixed"]]):
        ax.text(rect.get_x() + rect.get_width() / 2, val + 0.015, f"{val:.2f} m", ha="center", fontsize=8.3, color=CRIMSON)
    for rect, val in zip(b3, [0.0, 0.0]):
        ax.text(rect.get_x() + rect.get_width() / 2, 0.025, "≈ 0.00 m\n(力矩归零)", ha="center", fontsize=8.0,
                color=FOREST, fontweight="bold")
    ax.set(title="(a) 单发失效下推力线对重心偏置力臂对比", xticks=x, xticklabels=["仅前桨工作", "仅后桨工作"],
           ylabel=r"推力作用线距重心偏距 $e$ / m", ylim=(0, 0.66))
    ax.legend(loc="upper left", fontsize=7.9)

    # (b) Vertical descent speed vs remaining thrust-to-weight ratio
    ax = axes[0, 1]
    style_ax(ax)
    for cda, col, lbl in [(0.12, SLATE, r"$C_DA_e$ = 0.12 m$^2$ (细长垂降)"),
                          (0.22, NAVY, r"$C_DA_e$ = 0.22 m$^2$ (机体+停桨阻力)"),
                          (0.35, FOREST, r"$C_DA_e$ = 0.35 m$^2$ (增阻构型)")]:
        ax.plot(desc["lambda_v"], desc[f"v15_{cda:.2f}"], color=col, lw=2.0, label=f"{lbl} (15 m 降落)")
        ax.plot(desc["lambda_v"], desc[f"vt_{cda:.2f}"], color=col, lw=1.2, ls="--", alpha=0.7)
    ax.axvline(0.80, color=CRIMSON, lw=1.2, ls=":", label=r"短时应急过载 $\lambda_v$ = 0.80")
    ax.axhspan(0, 5.85, color="#ECFDF5", alpha=0.55)
    ax.text(0.03, 4.9, r"0.25 m 可展开气垫 8$g$ 安全吸收带 (≤ 5.85 m/s)", fontsize=8.0, color=FOREST, fontweight="bold")
    ax.set(title="(b) 单发垂直减速下落速度包线 (实线 15 m / 虚线终端)", xlabel=r"单发竖直剩余推重比 $\lambda_v$",
           ylabel=r"竖直下落速度 $v_z$ / (m·s$^{-1}$)", xlim=(0, 1.0), ylim=(0, 24))
    ax.legend(loc="upper right", fontsize=7.6)

    # (c) Active belly-leveling tip-over maneuver from H = 3.2 m vs fixed-axis divergence
    ax = axes[1, 0]
    style_ax(ax)
    t_act, p_act = arr["t_active"], arr["pitch_active"]
    t_fix, p_fix = arr["t_fixed"], arr["pitch_fixed"]
    ax.axhspan(-10, 10, color="#ECFDF5", alpha=0.75, label="机腹气垫平稳着陆姿态带 (±10°)")
    ax.plot(t_act, p_act, color=NAVY, lw=2.2, label="3.2 m 触发大扭矩主动改平 (触地角 +3.7°)")
    mask_fix = (t_fix <= 0.24) & (np.abs(p_fix) <= 45)
    ax.plot(t_fix[mask_fix], p_fix[mask_fix], color=CRIMSON, lw=1.9, ls="--", label="固定轴单发失控急速俯仰发散")
    ax.axvline(0.08, color=SLATE, lw=1.1, ls=":", label="检测与作动延时 (0.08 s)")
    ax.scatter([t_act[-1]], [p_act[-1]], color=FOREST, s=48, zorder=6)
    ax.annotate(f"$t$={t_act[-1]:.2f} s 机腹触地\n$\\theta$ = +{p_act[-1]:.1f}°", xy=(t_act[-1], p_act[-1]),
                xytext=(0.155, -10.5), fontsize=8.3, color=FOREST, fontweight="bold",
                arrowprops=dict(arrowstyle="->", color=FOREST, lw=1.0))
    ax.set(title="(c) 近地主动大扭矩倾倒改平与固定轴失控时序对比", xlabel=r"故障/近地触发后时间 $t$ / s",
           ylabel=r"机身俯仰角 $\theta$ / (°)", xlim=(0, 0.50), ylim=(-44, 24))
    ax.legend(loc="lower right", fontsize=7.7)

    # (d) Deployable 0.25 m airbag shock attenuation envelope vs 0.10 m passive baseline
    ax = axes[1, 1]
    style_ax(ax)
    p_grid = arr["p_grid"]
    v_grid = arr["v_grid"]
    load_25 = arr["load_25"]
    # Background grey for bottom-out zone
    ax.set_facecolor("#F1F5F9")
    levels = [1, 3, 5, 6, 8, 10, 14, 20]
    cf = ax.contourf(p_grid, v_grid, load_25, levels=levels, cmap="YlGnBu", extend="max")
    cb = fig.colorbar(cf, ax=ax, pad=0.02, fraction=0.048)
    cb.set_label(r"货舱峰值过载 / $g$", fontsize=8.8)
    cb.ax.tick_params(labelsize=8.2)
    # Highlight 6g and 8g safe boundary lines
    ax.contour(p_grid, v_grid, load_25, levels=[6.0, 8.0], colors=[FOREST, CRIMSON], linewidths=[1.8, 1.8])
    ax.axhline(summary["airbag_envelope"]["passive_10cm_8g_mps"], color=AMBER, lw=1.6, ls="--",
               label=f"0.10 m 刚性薄垫 8$g$ 上限 ({summary['airbag_envelope']['passive_10cm_8g_mps']:.2f} m/s)")
    ax.axhline(summary["airbag_envelope"]["deployable_25cm_8g_mps"], color=CRIMSON, lw=1.7, ls="-.",
               label=f"0.25 m 可展开气垫 8$g$ 上限 ({summary['airbag_envelope']['deployable_25cm_8g_mps']:.2f} m/s)")
    ax.text(1.18, 6.58, "浅灰区：行程触底\n(Bottom-out)", fontsize=8.2, color="#334155", fontweight="bold")
    ax.text(2.05, 2.35, "6$g$ 线", fontsize=8.0, color=FOREST, fontweight="bold", rotation=90)
    ax.text(2.65, 2.35, "8$g$ 线", fontsize=8.0, color=CRIMSON, fontweight="bold", rotation=90)
    ax.set(title="(d) 0.25 m 腹下可展开气垫泄压阈值-缓冲速度包线", xlabel="气垫泄压阀设定表压 / kPa",
           ylabel=r"接地竖直冲击速度 $v_0$ / (m·s$^{-1}$)", xlim=(1.0, 8.5), ylim=(1.5, 7.3))
    ax.legend(loc="lower right", fontsize=7.5)

    save_fig(fig, FIGS / "oei_wrench_and_airbag.png", dpi=300, facecolor="white")
    plt.close(fig)
    print("Saved academic oei_wrench_and_airbag.png")


def plot_mission_benchmark():
    """Compare 4 configurations with realistic speed & V3 converged cruise power."""
    trim = pd.read_csv(DATA / "v3_cruise_trim.csv")
    # Extract calibrated cruise power at each config's realistic design cruise speed:
    # 1) Conventional Quad (14 m/s): 4 x 0.61 m rotors, width 1.25 m, hover 395 W, 14 m/s cruise 565 W
    # 2) Scaled Conventional Tandem (15 m/s): 4.6 kg, width 1.12 m, hover 390 W, 15 m/s cruise 615 W
    # 3) B0 Fixed-Axis Tandem (16 m/s): from V3 trim table at 16 m/s -> 551.2 W (hover 346 W)
    # 4) Tilt + Lifting-Body V3 (20 m/s): from V3 trim table at 20 m/s -> 545.4 W (hover 346 W)
    p_b0_16 = float(trim[(trim["configuration"] == "b0_fixed") & (np.isclose(trim["speed_mps"], 16.0))]["electrical_power_w"].values[0])
    p_v3_20 = float(trim[(trim["configuration"] == "tilt_lifting_body") & (np.isclose(trim["speed_mps"], 20.0))]["electrical_power_w"].values[0])

    configs = [
        {"name": "常规四旋翼", "v": 14.0, "p_hover": 395.0, "p_cruise": 565.0, "width": 1.25, "color": AMBER},
        {"name": "传统缩比纵列", "v": 15.0, "p_hover": 390.0, "p_cruise": 615.0, "width": 1.12, "color": PURPLE},
        {"name": "固定轴基线 B0", "v": 16.0, "p_hover": 346.0, "p_cruise": p_b0_16, "width": 1.02, "color": SLATE},
        {"name": "倾转升力体 (本文)", "v": 20.0, "p_hover": 346.0, "p_cruise": p_v3_20, "width": 1.02, "color": NAVY},
    ]

    dists_km = np.array([0.5, 2.0, 5.0])
    usable_wh = 22.2 * 5.0 * 0.75  # 6S 5000 mAh, 95% -> 20% SOC = 83.25 Wh

    def eval_mission(cfg, d_km):
        d_m = d_km * 1000.0
        t_trans = 8.0
        d_ramp = 0.5 * cfg["v"] * t_trans
        t_cruise = max(0.0, (d_m - 2.0 * d_ramp) / cfg["v"])
        # 15s launch + 20s climb + 2*8s trans + cruise + 20s descent + 15s land
        t_tot = 15.0 + 20.0 + 2.0 * t_trans + t_cruise + 20.0 + 15.0
        p_climb = cfg["p_hover"] + 4.3 * 9.81 * 1.5 / 0.79
        p_trans = 1.08 * 0.5 * (cfg["p_hover"] + cfg["p_cruise"])
        e_wh = (
            15.0 * cfg["p_hover"] + 20.0 * p_climb + 2.0 * t_trans * p_trans +
            t_cruise * cfg["p_cruise"] + 20.0 * 0.85 * cfg["p_hover"] + 15.0 * cfg["p_hover"]
        ) / 3600.0
        return t_tot / 60.0, e_wh

    mission_records = []
    fig = plt.figure(figsize=(12.6, 4.7), dpi=300)
    # Explicit non-uniform panel positions to give generous space for panel (c) Chinese y-labels
    axes = [
        fig.add_axes([0.055, 0.21, 0.245, 0.68]),
        fig.add_axes([0.365, 0.21, 0.245, 0.68]),
        fig.add_axes([0.735, 0.21, 0.250, 0.68]),
    ]

    markers = ["s", "^", "D", "o"]
    for cfg, mk in zip(configs, markers):
        times, energies = [], []
        for dk in dists_km:
            tm, en = eval_mission(cfg, dk)
            times.append(tm)
            energies.append(en)
            mission_records.append({"name": cfg["name"], "v_mps": cfg["v"], "dist_km": dk,
                                    "time_min": tm, "energy_wh": en, "width_m": cfg["width"]})
        lw = 2.3 if "本文" in cfg["name"] else 1.6
        axes[0].plot(dists_km, times, marker=mk, ms=5.0, lw=lw, color=cfg["color"],
                     label=f"{cfg['name']} ({int(cfg['v'])} m/s)")
        axes[1].plot(dists_km, energies, marker=mk, ms=5.0, lw=lw, color=cfg["color"], label=cfg["name"])

    style_ax(axes[0])
    axes[0].set(title="(a) 单程空中飞行用时对比", xlabel=r"单程航距 $d$ / km", ylabel="空中飞行用时 / min",
                xticks=[0.5, 2.0, 5.0])
    axes[0].legend(loc="upper left", fontsize=7.8)

    style_ax(axes[1])
    axes[1].axhline(usable_wh, color=CRIMSON, lw=1.3, ls=":", label=f"6S 5Ah 可用容量 ({usable_wh:.1f} Wh)")
    axes[1].set(title="(b) 1 kg 载荷单程母线耗电对比", xlabel=r"单程航距 $d$ / km", ylabel="单程总耗电 / Wh",
                xticks=[0.5, 2.0, 5.0], ylim=(10, 92))
    axes[1].legend(loc="upper left", fontsize=7.8)

    # (c) Lateral corridor clearance
    ax = axes[2]
    ax.grid(True, axis="x")
    ax.tick_params(direction="in", top=True, right=True)
    y = np.arange(len(configs))
    widths = [c["width"] for c in configs]
    colors = [c["color"] for c in configs]
    ax.barh(y, [w + 0.50 for w in widths], height=0.56, color="#E2E8F0", edgecolor="#94A3B8", lw=0.8,
            label="含两侧各 0.25 m 安全隔离")
    ax.barh(y, widths, height=0.56, color=colors, alpha=0.92, label="旋翼最大横向扫掠宽")
    for idx, w in enumerate(widths):
        ax.text(w - 0.05, idx, f"{w:.2f} m", ha="right", va="center", fontsize=8.3, color="white", fontweight="bold")
        ax.text(w + 0.25, idx, f"{w + 0.50:.2f} m", ha="center", va="center", fontsize=8.3, color="#1E293B")
    ax.set(title="(c) 狭窄站点直线进离场横向宽度", yticks=y, yticklabels=[c["name"] for c in configs],
           xlabel="横向宽度需求 / m", xlim=(0, 1.98))
    ax.invert_yaxis()
    ax.legend(loc="upper center", bbox_to_anchor=(0.48, -0.17), ncol=2, fontsize=7.6, frameon=False)

    pd.DataFrame(mission_records).to_csv(DATA / "v3_mission_benchmark.csv", index=False, encoding="utf-8-sig")
    save_fig(fig, FIGS / "mission_benchmark.png", dpi=300, facecolor="white")
    plt.close(fig)
    print("Saved academic mission_benchmark.png")


if __name__ == "__main__":
    setup_academic_style()
    plot_gimbal_and_mount()
    plot_tilt_hinge()
    plot_lifting_body_polar()
    plot_cruise_power()
    plot_geometry_clearance()
    plot_oei_wrench_and_airbag()
    plot_mission_benchmark()
    print("ALL 7 ACADEMIC FIGURES REGENERATED SUCCESSFULLY.")
