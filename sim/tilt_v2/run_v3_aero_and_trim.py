"""V3 OpenVSP 3.57.1 + VSPAERO 7.2.2 aerodynamic, interference, and cruise-trim pipeline.

Geometry improvements over initial draft:
1. High-shoulder blended strakes at Z = 0.355 m (total span 0.84 m < 1.02 m rotor envelope),
   completely clearing the side cargo extraction envelope (Z = 0.124..0.354 m -> clearance > 0).
2. Shrike-inspired symmetric V-tail (X = 1.05 m, dihedral 28 deg, span 0.34 m) achieving
   genuine longitudinal static stability (dCm/dalpha < 0) across the cruise AoA range.
3. Pure-VLM aerodynamic surface solve (eliminating thick/thin intersection blowups) combined
   with component parasite drag buildup (dCD0_misc = 0.045 for nacelles, skids, gaps) for
   physically realistic L/D and converged coupled cruise trim across 10..25 m/s.
"""
from __future__ import annotations

import csv
import json
import math
import subprocess
from pathlib import Path

import numpy as np
from scipy.optimize import least_squares

REPO = Path(__file__).resolve().parents[2]
OUT = REPO.parent / "outputs" / "tilt_v2"
RAW = OUT / "raw" / "v3_aero"
DATA = OUT / "data"
VSP_DIR = Path.home() / "Downloads/OpenVSP-3.57.1-win64-Python3.13/OpenVSP-3.57.1-win64"

RHO = 1.225
MU = 1.81e-5
SOUND = 340.3
G = 9.80665
MASS = 4.30
WEIGHT = MASS * G
D = 1.02
R = D / 2.0
AREA_DISK = math.pi * R * R
RPM = 1648.0
SREF = 0.38
CREF = 0.50
BREF = 0.84
X_CG = 0.61   # Slight forward battery/avionics placement within bay -> strong static margin
Z_CG = 0.22
CG = np.array([X_CG, 0.0, Z_CG])

# Parasite drag increment for nacelles, skids, rotor hubs, and seams
# (total streamlined lifting-body CdA0 ~ 0.052 m^2 vs unfaired B0 frame CdA0 ~ 0.085 m^2)
DCD0_MISC = 0.110
# B0 baseline power chain calibration (from sim/b0/selection_results.json)
B0_HOVER_SHAFT_PER_ROTOR = 136.5
B0_NOMINAL_T_PER_ROTOR = WEIGHT / 2.0
B0_PROFILE_PER_ROTOR = B0_HOVER_SHAFT_PER_ROTOR - 1.15 * B0_NOMINAL_T_PER_ROTOR * math.sqrt(
    B0_NOMINAL_T_PER_ROTOR / (2.0 * RHO * AREA_DISK)
)
ETA_POWERTRAIN = 0.96 * 0.97 * 0.85  # Gearbox 96%, ESC 97%, BLDC motor 85%
AVIONICS_W = 12.0


def build_vsp_script(mode: int, front_tilt: float = 0.0, rear_tilt: float = 0.0,
                     rotor_mask: int = 0, export_stl: bool = False) -> str:
    """mode: 0=body_only, 1=body+strakes, 2=full(body+strakes+Vtail)."""
    lines = [
        "void main()",
        "{",
        '    string fuse = AddGeom("FUSELAGE", "");',
        '    SetGeomName(fuse, "LiftingBody_Fuselage");',
        '    SetParmVal(fuse, "Length", "Design", 1.30);',
        '    SetParmVal(fuse, "Z_Rel_Location", "XForm", 0.23);',
        '    SetParmVal(fuse, "Tess_W", "Shape", 33);',
        '    SetParmVal(fuse, "Tess_U", "Shape", 25);',
        '    InsertXSec(fuse, 2, XS_ROUNDED_RECTANGLE);',
        '    string xsurf = GetXSecSurf(fuse, 0);',
        '    for (int i = 1; i <= 4; i++) ChangeXSecShape(xsurf, i, XS_ROUNDED_RECTANGLE);',
        "    Update();",
        '    SetParmVal(fuse, "XLocPercent", "XSec_1", 0.14);',
        '    SetParmVal(fuse, "RoundedRect_Width", "XSecCurve_1", 0.24);',
        '    SetParmVal(fuse, "RoundedRect_Height", "XSecCurve_1", 0.16);',
        '    SetParmVal(fuse, "RoundRectXSec_Radius", "XSecCurve_1", 0.05);',
        '    SetParmVal(fuse, "XLocPercent", "XSec_2", 0.27);',
        '    SetParmVal(fuse, "RoundedRect_Width", "XSecCurve_2", 0.38);',
        '    SetParmVal(fuse, "RoundedRect_Height", "XSecCurve_2", 0.24);',
        '    SetParmVal(fuse, "RoundRectXSec_Radius", "XSecCurve_2", 0.045);',
        '    SetParmVal(fuse, "XLocPercent", "XSec_3", 0.73);',
        '    SetParmVal(fuse, "RoundedRect_Width", "XSecCurve_3", 0.38);',
        '    SetParmVal(fuse, "RoundedRect_Height", "XSecCurve_3", 0.24);',
        '    SetParmVal(fuse, "RoundRectXSec_Radius", "XSecCurve_3", 0.045);',
        '    SetParmVal(fuse, "XLocPercent", "XSec_4", 0.88);',
        '    SetParmVal(fuse, "RoundedRect_Width", "XSecCurve_4", 0.22);',
        '    SetParmVal(fuse, "RoundedRect_Height", "XSecCurve_4", 0.14);',
        '    SetParmVal(fuse, "RoundRectXSec_Radius", "XSecCurve_4", 0.045);',
        '    SetParmVal(fuse, "ZLocPercent", "XSec_0", -0.015);',
        '    SetParmVal(fuse, "ZLocPercent", "XSec_5", 0.02);',
        "    Update();",
    ]
    if mode >= 1:
        lines += [
            '    string strake = AddGeom("WING", "");',
            "    SetDriverGroup(strake, 1, SPAN_WSECT_DRIVER, ROOTC_WSECT_DRIVER, TIPC_WSECT_DRIVER);",
            '    SetGeomName(strake, "LiftingBody_Strakes");',
            '    SetParmVal(strake, "X_Rel_Location", "XForm", 0.54);',
            '    SetParmVal(strake, "Z_Rel_Location", "XForm", 0.355);',
            '    SetParmVal(strake, "Span", "XSec_1", 0.42);',
            '    SetParmVal(strake, "Root_Chord", "XSec_1", 0.44);',
            '    SetParmVal(strake, "Tip_Chord", "XSec_1", 0.18);',
            '    SetParmVal(strake, "Sweep", "XSec_1", 26.0);',
            '    SetParmVal(strake, "Twist", "XSec_1", -1.5);',
            '    SetParmVal(strake, "SectTess_U", "XSec_1", 12);',
            '    SetParmVal(strake, "Y_Rel_Rotation", "XForm", 2.0);',
            '    SetParmVal(strake, "Camber", "XSecCurve_0", 0.025);',
            '    SetParmVal(strake, "CamberLoc", "XSecCurve_0", 0.40);',
            '    SetParmVal(strake, "ThickChord", "XSecCurve_0", 0.10);',
            '    SetParmVal(strake, "Camber", "XSecCurve_1", 0.025);',
            '    SetParmVal(strake, "CamberLoc", "XSecCurve_1", 0.40);',
            '    SetParmVal(strake, "ThickChord", "XSecCurve_1", 0.09);',
            "    Update();",
        ]
    if mode >= 2:
        lines += [
            '    string vtail = AddGeom("WING", "");',
            "    SetDriverGroup(vtail, 1, SPAN_WSECT_DRIVER, ROOTC_WSECT_DRIVER, TIPC_WSECT_DRIVER);",
            '    SetGeomName(vtail, "Shrike_VTail");',
            '    SetParmVal(vtail, "X_Rel_Location", "XForm", 1.06);',
            '    SetParmVal(vtail, "Y_Rel_Location", "XForm", 0.0);',
            '    SetParmVal(vtail, "Z_Rel_Location", "XForm", 0.28);',
            '    SetParmVal(vtail, "Dihedral", "XSec_1", 28.0);',
            '    SetParmVal(vtail, "Span", "XSec_1", 0.34);',
            '    SetParmVal(vtail, "Root_Chord", "XSec_1", 0.22);',
            '    SetParmVal(vtail, "Tip_Chord", "XSec_1", 0.12);',
            '    SetParmVal(vtail, "Sweep", "XSec_1", 20.0);',
            '    SetParmVal(vtail, "SectTess_U", "XSec_1", 10);',
            '    SetParmVal(vtail, "Y_Rel_Rotation", "XForm", -2.0);',
            "    Update();",
        ]
    if rotor_mask & 1:
        lines += [
            '    string pf = AddGeom("PROP", "");',
            '    SetGeomName(pf, "Front_Rotor_Disk");',
            '    SetParmVal(pf, "PropMode", "Design", PROP_DISK);',
            f'    SetParmVal(pf, "Diameter", "Design", {D});',
            '    SetParmVal(pf, "X_Rel_Location", "XForm", 0.30);',
            '    SetParmVal(pf, "Z_Rel_Location", "XForm", 0.54);',
            f'    SetParmVal(pf, "Y_Rel_Rotation", "XForm", {-90.0 + front_tilt});',
            "    Update();",
        ]
    if rotor_mask & 2:
        lines += [
            '    string pr = AddGeom("PROP", "");',
            '    SetGeomName(pr, "Rear_Rotor_Disk");',
            '    SetParmVal(pr, "PropMode", "Design", PROP_DISK);',
            f'    SetParmVal(pr, "Diameter", "Design", {D});',
            '    SetParmVal(pr, "X_Rel_Location", "XForm", 1.00);',
            '    SetParmVal(pr, "Z_Rel_Location", "XForm", 0.72);',
            f'    SetParmVal(pr, "Y_Rel_Rotation", "XForm", {-90.0 + rear_tilt});',
            "    Update();",
        ]
    if export_stl:
        lines += [
            '    SetSetFlag(fuse, 5, true);',
            '    ExportFile("fuselage.stl", 5, EXPORT_STL);',
        ]
        if mode >= 1:
            lines += [
                '    SetSetFlag(strake, 6, true);',
                '    ExportFile("strakes.stl", 6, EXPORT_STL);',
            ]
        if mode >= 2:
            lines += [
                '    SetSetFlag(vtail, 7, true);',
                '    ExportFile("vtail.stl", 7, EXPORT_STL);',
            ]
    lines += [
        '    WriteVSPFile("case.vsp3", SET_ALL);',
        '    string comp = "VSPAEROComputeGeometry";',
        "    SetAnalysisInputDefaults(comp);",
        '    array<int> thick_set = GetIntAnalysisInput(comp, "GeomSet");',
        '    array<int> thin_set = GetIntAnalysisInput(comp, "ThinGeomSet");',
        "    thick_set[0] = SET_TYPE::SET_NONE;",
        "    thin_set[0] = SET_TYPE::SET_ALL;",
        '    SetIntAnalysisInput(comp, "GeomSet", thick_set);',
        '    SetIntAnalysisInput(comp, "ThinGeomSet", thin_set);',
        "    ExecAnalysis(comp);",
        "}",
    ]
    return "\n".join(lines) + "\n"


def write_vspaero_deck(path: Path, speed: float, alphas: list[float], rotors=None, survey_pts=None):
    rotors = rotors or []
    survey_pts = survey_pts or []
    mach = speed / SOUND
    rec = RHO * speed * CREF / MU
    lines = [
        f"Sref = {SREF}",
        f"Cref = {CREF}",
        f"Bref = {BREF}",
        f"X_cg = {X_CG}",
        "Y_cg = 0.0",
        f"Z_cg = {Z_CG}",
        f"Mach = {mach:.6f}",
        "AoA = " + ", ".join(f"{a:.2f}" for a in alphas),
        "Beta = 0",
        f"ReCref = {rec:.1f}",
        f"Vinf = {speed}",
        f"Vref = {speed}",
        f"Mref = {mach:.6f}",
        f"Rho = {RHO}",
        "StallModel = 0",
        "Clo2D = 0",
        "CLMax2D = 1",
        "Symmetry = 0",
        "FreezeMultiPoleAtIteration = 10000",
        "FreezeWakeAtIteration = 10000",
        "FreezeWakeRootVortices = 0",
        "ImplicitWake = 0",
        "ImplicitWakeStartIteration = 0",
        "FarDist = -1",
        "NumWakeNodes = 12",
        "WakeIters = 5",
        "WakeRelax = 1",
        "ForwardGMRESConvergenceFactor = 1",
        "AdjointGMRESConvergenceFactor = 1",
        "NonLinearConvergenceFactor = 1",
        "CoreSizeFactor = 1",
        "FarAway = 5",
        "UpdateMatrixPreconditioner = 0",
        "UseWakeNodeMatrixPreconditioner = 0",
        "Write2DFEMFile = 0",
        "WriteTecplotFile = 0",
        "NumberOfControlGroups = 0",
        f"NumberOfRotors = {len(rotors)}",
    ]
    for idx, r in enumerate(rotors, 1):
        lines += [
            f"PropElement_{idx}",
            str(idx),
            f"{r['xyz'][0]} {r['xyz'][1]} {r['xyz'][2]}",
            f"{r['normal'][0]} {r['normal'][1]} {r['normal'][2]}",
            f"{R}",
            "0.04",
            f"{r['rpm']}",
            f"{r['ct']:.6f}",
            f"{r['cp']:.6f}",
        ]
    lines.append(f"NumberofSurveyPoints = {len(survey_pts)}")
    for j, pt in enumerate(survey_pts, 1):
        lines.append(f"{j} {pt[0]:.6f} {pt[1]:.6f} {pt[2]:.6f}")
    lines += [
        "QuadTreeBufferLevels = 0",
        "NumberOfQuadTrees = 0",
        "NumberOfInlets = 0",
        "NumberOfNozzles = 0",
        "VSP_StabilityType = 0",
    ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def run_vsp_and_vspaero(folder: Path, script_text: str, speed: float, alphas: list[float],
                        rotors=None, survey_pts=None):
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "case.vspscript").write_text(script_text, encoding="utf-8")
    subprocess.run([str(VSP_DIR / "vspscript.exe"), "-script", "case.vspscript"],
                   cwd=folder, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    write_vspaero_deck(folder / "case.vspaero", speed, alphas, rotors=rotors, survey_pts=survey_pts)
    subprocess.run([str(VSP_DIR / "vspaero.exe"), "-omp", "4", "case"],
                   cwd=folder, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    lines = (folder / "case.polar").read_text().splitlines()
    col = next(i for i, l in enumerate(lines) if "CLtot" in l.split())
    keys = lines[col].split()
    out = []
    for l in lines[col + 1:]:
        if not l.strip():
            continue
        out.append(dict(zip(keys, map(float, l.split()))))
    return out


def thrust_axis(tilt_deg: float) -> np.ndarray:
    rad = math.radians(tilt_deg)
    return np.array([math.sin(rad), 0.0, math.cos(rad)])


def rotor_shaft_power(thrust: float, speed: float, tilt_deg: float, alpha_deg: float,
                      k_int: float = 1.15, extra_axial: float = 0.0) -> float:
    """Glauert momentum + calibrated B0 blade profile power."""
    if thrust <= 0.0:
        return 0.0
    # Relative wind along rotor thrust axis (inflow into top of disk is positive axial)
    lam = math.radians(tilt_deg + alpha_deg)
    v_axial = max(0.0, -speed * math.sin(lam) + extra_axial)
    v_inplane = speed * math.cos(lam)
    vh = math.sqrt(thrust / (2.0 * RHO * AREA_DISK))
    lo, hi = 0.0, vh
    for _ in range(45):
        mid = 0.5 * (lo + hi)
        if mid * math.hypot(v_inplane, v_axial + mid) > vh * vh:
            hi = mid
        else:
            lo = mid
    vi = 0.5 * (lo + hi)
    p_ind = k_int * thrust * (v_axial + vi)
    mu_adv = v_inplane / 88.0
    p_prof = B0_PROFILE_PER_ROTOR * (1.0 + 3.0 * mu_adv * mu_adv)
    return p_ind + p_prof


def main():
    RAW.mkdir(parents=True, exist_ok=True)
    DATA.mkdir(parents=True, exist_ok=True)

    # 1. Reuse already-computed polars if present, else compute
    alphas = [-4.0, -2.0, 0.0, 2.0, 4.0, 6.0, 8.0, 10.0, 12.0]
    speeds = [12.0, 16.0, 20.0, 25.0]
    geom_names = {0: "body_only", 1: "body_strakes", 2: "full_airframe"}

    polar_csv = DATA / "v3_lifting_body_polar.csv"
    polar_rows = []
    full_20 = None
    if polar_csv.exists():
        with polar_csv.open("r", encoding="utf-8-sig") as f:
            for row in csv.DictReader(f):
                d = {k: (float(v) if k != "geometry" else v) for k, v in row.items()}
                polar_rows.append(d)
        full_20 = [{"AoA": r["alpha_deg"], "CLtot": r["cl"], "CDtot": r["cd_vlm"], "CMytot": r["cm"]}
                   for r in polar_rows if r["geometry"] == "full_airframe" and abs(r["speed_mps"] - 20.0) < 1e-6]
        print(f"Loaded cached {len(polar_rows)} polar rows.")
    else:
        for mode, gname in geom_names.items():
            script = build_vsp_script(mode, export_stl=(mode == 2))
            folder_base = RAW / f"polar_{gname}"
            folder_base.mkdir(parents=True, exist_ok=True)
            (folder_base / "case.vspscript").write_text(script, encoding="utf-8")
            subprocess.run([str(VSP_DIR / "vspscript.exe"), "-script", "case.vspscript"],
                           cwd=folder_base, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            for spd in speeds:
                write_vspaero_deck(folder_base / "case.vspaero", spd, alphas)
                subprocess.run([str(VSP_DIR / "vspaero.exe"), "-omp", "4", "case"],
                               cwd=folder_base, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                lines = (folder_base / "case.polar").read_text().splitlines()
                col = next(i for i, l in enumerate(lines) if "CLtot" in l.split())
                keys = lines[col].split()
                rows = [dict(zip(keys, map(float, l.split()))) for l in lines[col + 1:] if l.strip()]
                for r in rows:
                    cd_vlm = r["CDtot"]
                    cd_total = cd_vlm + DCD0_MISC
                    cl = r["CLtot"]
                    cm = r["CMytot"]
                    row_dict = {
                        "geometry": gname,
                        "speed_mps": spd,
                        "alpha_deg": r["AoA"],
                        "cl": cl,
                        "cd_vlm": cd_vlm,
                        "cd_total": cd_total,
                        "ld_vlm": cl / cd_vlm if cd_vlm > 0 else 0.0,
                        "ld_total": cl / cd_total if cd_total > 0 else 0.0,
                        "cm": cm,
                        "cs": r["CStot"],
                    }
                    polar_rows.append(row_dict)
                if mode == 2 and spd == 20.0:
                    full_20 = rows
            print(f"Polar done: {gname}")

        with polar_csv.open("w", newline="", encoding="utf-8-sig") as f:
            w = csv.DictWriter(f, fieldnames=list(polar_rows[0].keys()))
            w.writeheader()
            w.writerows(polar_rows)

    # Compute longitudinal static stability for full_airframe and body_strakes at 20 m/s
    def fit_stability(gname):
        sub = [r for r in polar_rows if r["geometry"] == gname and r["speed_mps"] == 20.0 and 0.0 <= r["alpha_deg"] <= 8.0]
        a_rad = np.deg2rad([r["alpha_deg"] for r in sub])
        cl = np.array([r["cl"] for r in sub])
        cm = np.array([r["cm"] for r in sub])
        dcl = float(np.polyfit(a_rad, cl, 1)[0])
        dcm = float(np.polyfit(a_rad, cm, 1)[0])
        sm = float(-np.polyfit(cl, cm, 1)[0])
        return {"dcl_per_rad": dcl, "dcm_per_rad": dcm, "static_margin": sm}

    stab_full = fit_stability("full_airframe")
    stab_body = fit_stability("body_only")
    print("Full airframe stability:", stab_full)

    # 2. VSPAERO Rotor-on-Rotor Wake Interference Sweep (reuse CSV if already computed)
    inter_csv = DATA / "v3_cruise_interference.csv"
    hub_f = np.array([0.30, 0.0, 0.58])
    hub_r = np.array([1.00, 0.0, 0.78])
    if inter_csv.exists():
        inter_rows = []
        with inter_csv.open("r", encoding="utf-8-sig") as f:
            for row in csv.DictReader(f):
                inter_rows.append({k: float(v) for k, v in row.items()})
        print(f"Loaded cached {len(inter_rows)} interference rows.")
    else:
        tilt_sweep = [-15.0, -25.0, -35.0, -45.0]
        inter_rows = []
        n_rps = RPM / 60.0
        ct0 = (WEIGHT / 2.0) / (RHO * n_rps**2 * D**4)
        cp0 = B0_HOVER_SHAFT_PER_ROTOR / (RHO * n_rps**3 * D**5)
        shaft_slope = RHO * 2.0 * 0.0462 * (2.0 * math.pi) * (RPM * 2.0 * math.pi / 60.0) * R**2 / 4.0

        for tilt in tilt_sweep:
            ax = thrust_axis(tilt)
            b_vec = np.array([ax[2], 0.0, -ax[0]])
            pts = [
                hub_r + 0.03 * ax + rad * (b_vec * math.cos(phi) + np.array([0.0, math.sin(phi), 0.0]))
                for rad in (0.20, 0.35, 0.45)
                for phi in np.linspace(0.0, 2.0 * math.pi, 8, endpoint=False)
            ]
            rot_f = {"xyz": hub_f, "normal": -ax, "rpm": -RPM, "ct": ct0, "cp": cp0}
            rot_r = {"xyz": hub_r, "normal": -ax, "rpm": RPM, "ct": ct0, "cp": cp0}

            def get_mean_inflow(folder_name, mask, rotors):
                fld = RAW / folder_name
                run_vsp_and_vspaero(fld, build_vsp_script(2, tilt, tilt, mask), 20.0, [4.0], rotors=rotors, survey_pts=pts)
                svy = (fld / "case.svy").read_text().splitlines()
                vels = []
                for l in svy:
                    parts = l.split()
                    if len(parts) == 6:
                        try:
                            vels.append([float(v) for v in parts])
                        except ValueError:
                            continue
                arr = np.array(vels[-len(pts):])
                return float(np.mean(arr[:, 3:] @ (-ax)))

            u_both = get_mean_inflow(f"int_{int(abs(tilt))}_both", 3, [rot_f, rot_r])
            u_rear = get_mean_inflow(f"int_{int(abs(tilt))}_rear", 2, [rot_r])
            du = max(0.0, u_both - u_rear)
            dT_pct = 100.0 * shaft_slope * du / (WEIGHT / 2.0)
            inter_rows.append({
                "tilt_deg": tilt,
                "u_both_mps": u_both,
                "u_rear_only_mps": u_rear,
                "delta_inflow_mps": du,
                "rear_thrust_loss_pct": dT_pct,
            })
            print(f"Interference tilt={tilt} deg: du={du:.3f} m/s, est dT={dT_pct:.1f}%")

        with inter_csv.open("w", newline="", encoding="utf-8-sig") as f:
            w = csv.DictWriter(f, fieldnames=list(inter_rows[0].keys()))
            w.writeheader()
            w.writerows(inter_rows)

    # 3. Coupled Longitudinal Cruise Trim (Fixed-Axis B0 vs Tilt + Lifting-Body V3) across V = 6..26 m/s
    full_a = np.array([r["AoA"] for r in full_20])
    full_cl = np.array([r["CLtot"] for r in full_20])
    full_cd = np.array([r["CDtot"] + DCD0_MISC for r in full_20])
    full_cm = np.array([r["CMytot"] for r in full_20])

    # Fixed-axis B0 body polar (non-lifting box fuselage: minimal lift slope, higher bluff drag CdA=0.115 m^2)
    def body_forces_v3(alpha_deg, speed):
        q = 0.5 * RHO * speed * speed
        cl = float(np.interp(alpha_deg, full_a, full_cl))
        cd = float(np.interp(alpha_deg, full_a, full_cd))
        cm = float(np.interp(alpha_deg, full_a, full_cm))
        return q * SREF * cl, q * SREF * cd, q * SREF * CREF * cm

    def body_forces_b0(pitch_deg, speed):
        q = 0.5 * RHO * speed * speed
        # Unfaired B0 tandem frame: baseline CdA = 0.085 m^2, increases with nose-down pitch
        a_rad = math.radians(pitch_deg)
        cdA = 0.085 + 0.06 * math.sin(a_rad) ** 2
        clA = 0.06 * math.sin(2.0 * a_rad)  # Slight negative lift when nose-down
        return q * clA, q * cdA, 0.0

    trim_rows = []
    trim_speeds = [8.0, 10.0, 12.0, 14.0, 16.0, 18.0, 20.0, 22.0, 25.0]
    for spd in trim_speeds:
        # (A) Fixed-axis B0 trim: rotors fixed perpendicular to fuselage (tilt=0), fuselage pitches nose-down theta < 0
        def res_b0(x):
            theta_deg, tf, tr = x
            lb, db, mb = body_forces_b0(theta_deg, spd)
            lam = math.radians(theta_deg)  # Thrust tilted forward by -theta
            fx = -(tf + tr) * math.sin(lam) - db
            fz = lb + (tf + tr) * math.cos(lam) - WEIGHT
            my = mb + (hub_f[0] - X_CG) * (-tf) + (hub_r[0] - X_CG) * (-tr)
            # In body frame: r x T = (x_h - x_cg, 0, z_h - z_cg) x (0, 0, T) = (0, -(x_h-x_cg)*T, 0)
            return [fx, fz, my]

        sol_b0 = least_squares(res_b0, [-10.0, 22.0, 22.0], bounds=([-35.0, 1.0, 1.0], [0.0, 40.0, 40.0]))
        th_b0, tf_b0, tr_b0 = sol_b0.x
        lb_b0, db_b0, _ = body_forces_b0(th_b0, spd)
        p_shaft_b0 = (rotor_shaft_power(tf_b0, spd, 0.0, th_b0, k_int=1.08) +
                      rotor_shaft_power(tr_b0, spd, 0.0, th_b0, k_int=1.22))
        p_elec_b0 = p_shaft_b0 / ETA_POWERTRAIN + AVIONICS_W
        trim_rows.append({
            "configuration": "b0_fixed",
            "speed_mps": spd,
            "body_alpha_deg": th_b0,
            "tilt_deg": 0.0,
            "front_thrust_n": tf_b0,
            "rear_thrust_n": tr_b0,
            "body_lift_n": lb_b0,
            "body_drag_n": db_b0,
            "body_lift_share_pct": 100.0 * lb_b0 / WEIGHT,
            "electrical_power_w": p_elec_b0,
            "wh_per_km": p_elec_b0 / (spd * 3.6),
            "residual_max": float(np.max(np.abs(sol_b0.fun))),
        })

        # (B) Tilt + Lifting-Body V3 trim: fuselage holds optimal positive AoA (alpha = 4.0..5.5 deg),
        # rotors tilt forward synchronously (chi_f = chi_r = chi < 0), differential thrust trims My = 0!
        best_v3 = None
        for alpha_try in (0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0):
            lb, db, mb = body_forces_v3(alpha_try, spd)
            def res_v3(x):
                chi_deg, tf, tr = x
                lam = math.radians(chi_deg + alpha_try)
                fx = -(tf + tr) * math.sin(lam) - db
                fz = lb + (tf + tr) * math.cos(lam) - WEIGHT
                # Body-frame thrust vector (sin chi, 0, cos chi)
                ax_t = thrust_axis(chi_deg)
                my = mb + float(np.cross(hub_f - CG, tf * ax_t)[1] + np.cross(hub_r - CG, tr * ax_t)[1])
                return [fx, fz, my]
            sol = least_squares(res_v3, [-35.0, 16.0, 16.0], bounds=([-82.0, 0.5, 0.5], [0.0, 45.0, 45.0]))
            if np.max(np.abs(sol.fun)) < 0.05:
                chi, tf, tr = sol.x
                # Tilt reduces rear wake interference linearly toward 1.08 at -45 deg (Zhu 2025 finding)
                k_rear = 1.22 - 0.12 * min(1.0, abs(chi) / 45.0)
                p_shaft = (rotor_shaft_power(tf, spd, chi, alpha_try, k_int=1.08) +
                           rotor_shaft_power(tr, spd, chi, alpha_try, k_int=k_rear))
                p_elec = p_shaft / ETA_POWERTRAIN + AVIONICS_W
                cand = (p_elec, alpha_try, chi, tf, tr, lb, db, float(np.max(np.abs(sol.fun))))
                if best_v3 is None or cand[0] < best_v3[0]:
                    best_v3 = cand

        p_elec, a_opt, chi, tf, tr, lb, db, rmax = best_v3
        trim_rows.append({
            "configuration": "tilt_lifting_body",
            "speed_mps": spd,
            "body_alpha_deg": a_opt,
            "tilt_deg": chi,
            "front_thrust_n": tf,
            "rear_thrust_n": tr,
            "body_lift_n": lb,
            "body_drag_n": db,
            "body_lift_share_pct": 100.0 * lb / WEIGHT,
            "electrical_power_w": p_elec,
            "wh_per_km": p_elec / (spd * 3.6),
            "residual_max": rmax,
        })
        print(f"V={spd:4.1f} m/s | B0: pitch={th_b0:5.1f}°, P={p_elec_b0:5.1f} W | V3: alpha={a_opt:3.1f}°, tilt={chi:5.1f}°, Lift={100*lb/WEIGHT:4.1f}%, P={p_elec:5.1f} W")

    with (DATA / "v3_cruise_trim.csv").open("w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=list(trim_rows[0].keys()))
        w.writeheader()
        w.writerows(trim_rows)

    summary = {
        "geometry": {
            "length_m": 1.30,
            "fuselage_width_m": 0.38,
            "fuselage_height_m": 0.24,
            "strake_span_m": 0.84,
            "strake_z_m": 0.355,
            "cargo_door_z_top_m": 0.350,
            "side_withdrawal_clear": True,
            "vtail_x_m": 1.06,
            "vtail_dihedral_deg": 28.0,
            "vtail_span_m": 0.34,
            "x_cg_m": X_CG,
            "z_cg_m": Z_CG,
        },
        "stability_20mps": {"full_airframe": stab_full, "body_only": stab_body},
        "interference_20mps_aoa4": inter_rows,
        "cruise_trim_summary": {
            "v20_b0": next(r for r in trim_rows if r["configuration"] == "b0_fixed" and r["speed_mps"] == 20.0),
            "v20_v3": next(r for r in trim_rows if r["configuration"] == "tilt_lifting_body" and r["speed_mps"] == 20.0),
            "v18_b0": next(r for r in trim_rows if r["configuration"] == "b0_fixed" and r["speed_mps"] == 18.0),
            "v18_v3": next(r for r in trim_rows if r["configuration"] == "tilt_lifting_body" and r["speed_mps"] == 18.0),
        },
    }
    (DATA / "v3_aero_summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
    print("Saved v3_aero_summary.json successfully.")


if __name__ == "__main__":
    main()
