"""Reduce complete VSPAERO runs to scientific plots and reproduce candidate trim points."""
from __future__ import annotations

import json
import math
from dataclasses import replace

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from scipy.optimize import least_squares

from run_tilt_sweeps import (
    ANGLES, AVIONICS_W, CG, CREF, D, FLIGHT_SPEEDS, G, MASS, MODEL_EFF,
    NOMINAL_P, NOMINAL_T, RHO, RPM, SREF, Case, Model, axis, hubs,
    read_case_outputs, run_cases, save_csv, survey_points,
)
from tilt_geometry_checks import generate_clearance

FORCE_TOL_N = 1.0
MOMENT_TOL_NM = .35
THRUST_LIMIT_N = 30.
VSP_ROTOR_SOURCE = "https://raw.githubusercontent.com/OpenVSP/OpenVSP/OpenVSP_3.57.1/src/vsp_aero/Solver/RotorDisk.H"


def force_scale(speed):
    return .5 * RHO * speed ** 2 * SREF


def force_triplet(row, speed):
    """Airframe surface-integration values, excluding prescribed rotor thrust."""
    return force_scale(speed) * np.array([row["CDtot"], row["CLtot"], CREF * row["CMytot"]])


def applicable(row, thrust_on=False):
    # A large lateral force at beta=0 is a numerical or installation diagnostic,
    # not usable for longitudinal engineering conclusions.
    side_limit = .10 if thrust_on else .045
    return bool(abs(row["CStot"]) <= side_limit and -0.03 <= row["CDtot"] <= 1.5
                and abs(row["CLtot"]) < 2.)


def rotor_load_matrix(model, alpha):
    alpha_rad = math.radians(alpha)
    drag_axis = np.array([math.cos(alpha_rad), 0., math.sin(alpha_rad)])
    lift_axis = np.array([-math.sin(alpha_rad), 0., math.cos(alpha_rad)])
    return np.array([
        [np.dot(axis(tilt), drag_axis), np.dot(axis(tilt), lift_axis),
         np.cross(cent - CG, axis(tilt))[1]]
        for cent, tilt in zip(hubs(model), model.tilts)
    ]).T


def coefficient_row(case, row):
    reynolds = row["Re/1e6"] * 1e6
    lift, drag = row["CLtot"], row["CDtot"]
    return dict(configuration="revision" if case.model.revision else "original",
                geometry=("body_only","body_strakes","full_no_rotors")[case.model.mode],
                strake_x_m=case.model.strake_x, tail_span_m=case.model.tail_span,
                mesh_factor=case.model.mesh, speed_mps=case.speed, alpha_deg=row["AoA"],
                reynolds=reynolds, cl=lift, cd=drag, lift_drag=lift/drag if drag > 0 else None,
                cm=row["CMytot"], cs=row["CStot"], usable=applicable(row), case=case.name)


def analyze_polars(results, out, vsp, jobs):
    all_rows = [coefficient_row(case,row) for case,rows in results.items()
                if case.group == "01_polar" for row in rows]
    evaluation = next((c for c in results if c.group == "01_polar" and c.model == Model() and c.speed == 20),None)
    extra = []
    if evaluation is not None:
        initial = [r for r in results[evaluation] if 2 <= r["AoA"] <= 8 and applicable(r)]
        slope = np.polyfit([r["AoA"] for r in initial], [r["CMytot"] for r in initial],1)[0] if len(initial)>=3 else math.inf
        if slope >= 0.:
            for x, height in ((.28,.15),(.40,.15),(.46,.15)):
                extra.append(Case(f"x{int(x*100):02}_h{int(height*100):02}","01_polar_iterations",
                                  Model(strake_x=x,tail_span=height),20.,(0.,2.,4.,6.,8.)))
        extra.append(Case("refine_mesh2","01_polar_iterations",replace(evaluation.model,mesh=2),
                          20.,(0.,2.,4.,6.,8.),wake_iters=8))
        extra.append(Case("nominal_at_refine_angles","01_polar_iterations",evaluation.model,20.,
                          (0.,2.,4.,6.,8.)))
    checks, failures = run_cases(extra,out,vsp,min(jobs,4))
    extra_rows = [coefficient_row(case,row) for case,rows in checks.items() for row in rows]
    if all_rows: save_csv(out/"data"/"lifting_body_polar.csv",all_rows)
    if extra_rows: save_csv(out/"data"/"static_stability_iterations.csv",extra_rows)
    comparable = [r for r in all_rows if r["geometry"]=="full_no_rotors"]
    slopes = []
    for choice in sorted({(r["configuration"],r["speed_mps"]) for r in comparable}):
        rows = [r for r in comparable if (r["configuration"],r["speed_mps"])==choice
                and r["usable"] and 2<=r["alpha_deg"]<=8]
        slopes.append(dict(configuration=choice[0], speed_mps=choice[1],
                           cm_per_rad=float(np.polyfit(np.deg2rad([r["alpha_deg"] for r in rows]),
                                                       [r["cm"] for r in rows],1)[0]) if len(rows)==4 else None,
                           qualified_points=len(rows)))
    save_csv(out/"data"/"static_stability.csv",slopes,
             ["configuration","speed_mps","cm_per_rad","qualified_points"])
    fig, panels = plt.subplots(2,2,figsize=(11.5,7.2))
    fig.subplots_adjust(left=.1,right=.975,bottom=.11,top=.87,wspace=.32,hspace=.45)
    styles = {"body_only":":","body_strakes":"--","full_no_rotors":"-"}
    colors = dict(zip((12,16,20,25),("#0072B2","#009E73","#D55E00","#CC79A7")))
    for ax, (key,label) in zip(panels.flat,(("cl","Lift coefficient CL"),("cd","Drag coefficient CD"),
                                           ("lift_drag","Lift-to-drag ratio"),("cm","Pitch coefficient Cm at CG"))):
        for speed in colors:
            for mode, style in styles.items():
                rows = [r for r in all_rows if (r["configuration"],r["geometry"],r["speed_mps"])==("revision",mode,speed)]
                if not rows: continue
                x=[r["alpha_deg"] for r in rows]
                y=[r[key] if r["usable"] and r[key] is not None else np.nan for r in rows]
                ax.plot(x,y,style,color=colors[speed],label=f"{speed} m/s" if mode=="full_no_rotors" else None)
            original = [r for r in all_rows if (r["configuration"],r["geometry"],r["speed_mps"]) ==
                        ("original","full_no_rotors",speed)]
            if original:
                ax.plot([r["alpha_deg"] for r in original],
                        [r[key] if r["usable"] and r[key] is not None else np.nan for r in original],
                        linestyle="-.", color=colors[speed], alpha=.78, linewidth=1.0)
        ax.axvspan(2,8,color=".87",alpha=.45)
        ax.axhline(0,color=".5",linewidth=.6)
        ax.set(xlabel="Angle of attack [deg]",ylabel=label)
        ax.grid(alpha=.25)
    if all_rows: panels[0,0].legend(loc="upper left",ncol=2,fontsize=8)
    fig.suptitle("VSPAERO 7.2.2 | thick lifting body | no rotors\n"
                 "Revision: dotted fuselage, dashed +strakes, solid +tail | dash-dot: original +tail")
    fig.text(.5,.012,f"{sum(not r['usable'] for r in all_rows)} numerically excluded points retained in CSV",
             ha="center", fontsize=9, color=".36")
    fig.savefig(out/"figures"/"lifting_body_polar.png",dpi=300)
    plt.close(fig)
    quality = []
    for case, rows in checks.items():
        shortlist = [r for r in rows if 2<=r["AoA"]<=8 and applicable(r)]
        quality.append(dict(case=case.name, qualified_points=len(shortlist),
                            cm_per_rad=float(np.polyfit(np.deg2rad([r["AoA"] for r in shortlist]),
                                                       [r["CMytot"] for r in shortlist],1)[0]) if len(shortlist)==4 else None))
    save_csv(out/"data"/"mesh_and_iterate_checks.csv",quality, ["case","qualified_points","cm_per_rad"])
    nominal_mesh = next((r for key,r in checks.items() if key.name=="nominal_at_refine_angles"),None)
    fine_mesh = next((r for key,r in checks.items() if key.name=="refine_mesh2"),None)
    mesh_delta = None
    if nominal_mesh is not None and fine_mesh is not None:
        mesh_delta = {key: max(abs(a[key]-b[key]) for a,b in zip(nominal_mesh,fine_mesh))
                      for key in ("CLtot","CDtot","CMytot")}
    return dict(points=len(all_rows), qualified=sum(r["usable"] for r in all_rows),
                stability=slopes, refine_delta_max=mesh_delta, stability_iterations=quality), failures


def survey_axial(case, out):
    filename = out/"raw"/case.group/case.name/"case.svy"
    expected = survey_points(case.model)
    blocks = {}
    active = None
    for line in filename.read_text().splitlines():
        if line.lstrip().startswith("Case:"):
            active = int(line.split()[1]) - 1
            if active in blocks or not 0 <= active < len(case.alpha):
                raise ValueError(f"Unrecognized survey case index in {filename}")
            blocks[active] = []
        elif active is not None and len(line.split()) == 6:
            blocks[active].append(tuple(map(float,line.split())))
    if not blocks:
        raise ValueError(f"No survey points in {filename}")
    # 7.2.2 overwrites same-named .svy for each alpha, typically leaving the last
    # indexed block. Missing angles remain NA rather than borrowing its data.
    outflow = np.full(len(case.alpha),np.nan)
    for index,values in blocks.items():
        velocities = np.asarray(values)
        if velocities.shape != (len(expected),6):
            raise ValueError(f"Incomplete survey {filename} case index {index+1}")
        if not np.allclose(velocities[:,:3],expected,atol=6e-5):
            raise ValueError(f"Survey coordinate mismatch {filename}")
        outflow[index] = float(np.mean(velocities[:,3:] @ -axis(case.model.tilts[1])))
    return outflow


def rotor_watts(load, speed, tilt, alpha, extra_axial=0.):
    """Hover-anchored screening model; no validated forward-flight motor map."""
    axial = max(0., -speed * math.sin(math.radians(tilt + alpha)) + extra_axial)
    area = math.pi*(D/2)**2
    induced = .5*(math.sqrt(axial**2 + 2*load/(RHO*area)) - axial)
    # At zero forward/axial speed and nominal thrust, agrees with B0 137 W/rotor.
    profile = NOMINAL_P - NOMINAL_T*math.sqrt(NOMINAL_T/(2*RHO*area))
    return profile + load*(axial + induced)


def cruise_diagnostics(results, out):
    entries = {}
    for case, rows in results.items():
        if case.group=="02_cruise":
            entries[(case.model.tilts, case.speed, case.thrust[0]>0)] = (case,rows)
    points, issues = [], []
    shaft_slope = RHO * 2 * .0462 * (2*math.pi) * (RPM*2*math.pi/60) * (D/2)**2/4
    for (tilts,speed,on),(case,rows) in entries.items():
        if not on: continue
        other = entries.get((tilts,speed,False))
        if other is None: continue
        rear_case, rear_rows = other
        try:
            on_u, off_u = survey_axial(case,out), survey_axial(rear_case,out)
            if speed == 20 and 4. in case.alpha:
                for primary,series in ((case,on_u),(rear_case,off_u)):
                    supplemental = replace(primary, name=primary.name + "_alpha4",
                                           group="02_survey_alpha4", alpha=(4.,))
                    folder = out/"raw"/supplemental.group/supplemental.name
                    if (folder/"case.json").exists():
                        read_case_outputs(folder,supplemental)
                        series[primary.alpha.index(4.)] = survey_axial(supplemental,out)[0]
        except (OSError,ValueError) as error:
            on_u = off_u = np.full(len(rows), np.nan)
            issues.append(dict(group="02_cruise",case=case.name,error=str(error)))
        for idx,(a,b) in enumerate(zip(rows,rear_rows)):
            du = float(on_u[idx]-off_u[idx])
            reduction = 100*shaft_slope*du/NOMINAL_T if math.isfinite(du) else None
            points.append(dict(configuration="fixed_axis" if tilts==(0,0) else "tilt_body",
                               speed_mps=speed, alpha_deg=a["AoA"], front_deg=tilts[0], rear_deg=tilts[1],
                               cl_both=a["CLtot"], cd_both=a["CDtot"], cm_both=a["CMytot"],
                               cl_rear=b["CLtot"], cd_rear=b["CDtot"], cm_rear=b["CMytot"],
                               delta_rear_axial_mps=du if math.isfinite(du) else None,
                               rear_thrust_change_pct_est=-reduction if reduction is not None else None,
                               estimate_abs_band_pct=abs(.3*reduction) if reduction is not None else None,
                               numerical_screen=applicable(a,True) and applicable(b,True),
                               survey_source=("single_alpha4" if speed==20 and a["AoA"]==4. else "sweep_final")
                               if reduction is not None else None, both_case=case.name,
                               rear_only_case=rear_case.name, load_scaling="first-order fixed-pitch strip slope"))
    if points: save_csv(out/"data"/"cruise_interference.csv",points)
    return entries, points, issues


def raw_airframe(results, case):
    candidates = [(k,v) for k,v in results.items()
                  if k.group == "01_polar" and k.model.mode==2 and k.model.revision==case.model.revision]
    def interp_at(angle):
        by_speed = []
        for key,rows in sorted(candidates,key=lambda pair:pair[0].speed):
            arr=np.array([force_triplet(row,case.speed) for row in rows])
            by_speed.append((key.speed,[np.interp(angle,key.alpha,arr[:,i]) for i in range(3)]))
        if not by_speed:
            raise ValueError(f"Missing no-rotor polars for {case.name}")
        v=np.array([row[1] for row in by_speed])
        return np.array([np.interp(case.speed,[row[0] for row in by_speed],v[:,i]) for i in range(3)])
    return interp_at


def predictions(results, case, both, only):
    zero_disk = raw_airframe(results,case)
    array_both = np.array([force_triplet(row,case.speed) for row in both])
    array_rear = np.array([force_triplet(row,case.speed) for row in only])
    alpha = np.array(case.alpha)
    def estimate(x):
        a, front, rear = x
        body_both = np.array([np.interp(a,alpha,array_both[:,i]) for i in range(3)])
        body_rear = np.array([np.interp(a,alpha,array_rear[:,i]) for i in range(3)])
        body_zero = zero_disk(a)
        airframe = body_zero + (body_both-body_rear)*front/NOMINAL_T + (body_rear-body_zero)*rear/NOMINAL_T
        return airframe + rotor_load_matrix(case.model,a) @ [front,rear] - [0.,MASS*G,0.]
    return estimate


def rate_trim(residual):
    return float(np.linalg.norm(residual / [FORCE_TOL_N,FORCE_TOL_N,MOMENT_TOL_NM]))


def trim_cruise(results, entries, pts, geometry, out, vsp, jobs):
    candidates, costs = {}, {}
    weights = np.array([FORCE_TOL_N,FORCE_TOL_N,MOMENT_TOL_NM])
    for (tilts,speed,on),(case,rows) in entries.items():
        if not on: continue
        other = entries.get((tilts,speed,False))
        if other is None: continue
        shared = [a for a,b in zip(rows,other[1]) if applicable(a,True) and applicable(b,True)]
        estimate = predictions(results,case,rows,other[1])
        allowed = (case.alpha[0],case.alpha[-1])
        bounds = ([allowed[0],0.10,0.10],[allowed[1],THRUST_LIMIT_N,THRUST_LIMIT_N])
        fits = [least_squares(lambda x:estimate(x)/weights,
                              [a,NOMINAL_T,NOMINAL_T],bounds=bounds, max_nfev=120)
                for a in np.linspace(*allowed,5)]
        fitted = min(fits,key=lambda best:cost(best.fun))
        aq,tf,tr = fitted.x
        gap = rate_trim(estimate(fitted.x))
        nearest_valid = bool(shared and any(abs(row["AoA"]-aq)<=2.0 for row in shared))
        label = "fixed_axis" if tilts==(0,0) else "tilt_body"
        conf = geometry["configurations"]["original" if label=="fixed_axis" else "revision"]
        if label=="fixed_axis":
            geom_pass = conf["front"]["hover_clear"] and conf["rear"]["hover_clear"]
        else:
            geom_pass = conf["geometry_pass"] and conf["cruise_path_clear_from_hover"].get(
                f"{tilts[0]:g}/{tilts[1]:g}", False
            )
        p_row = min((p for p in pts if (p["configuration"],p["speed_mps"],p["front_deg"],p["rear_deg"])==
                     (label,speed,*tilts)),key=lambda p:abs(p["alpha_deg"]-aq), default={})
        rear_du = (p_row.get("delta_rear_axial_mps") or 0.) if p_row.get("numerical_screen") else 0.
        powers = (rotor_watts(tf,speed,tilts[0],aq),
                  rotor_watts(tr,speed,tilts[1],aq,rear_du))
        candidate = Case(case.name.replace("_both","_verify"),"02_trim",case.model,case.speed,
                         (float(aq),),(float(tf),float(tr)),powers)
        candidates[candidate] = (
            estimate(fitted.x),nearest_valid,bool(geom_pass),
            [float(tf),float(tr)],label
        )
        costs[candidate] = gap
    # Verify every plausible interpolation root plus the best candidate for each
    # configuration and speed, including negative results when no valid root exists.
    verify = {c for c in costs if costs[c]<=2.5 and candidates[c][1]}
    for _,group in group_trims(candidates).items():
        if group: verify.add(min(group,key=lambda c:costs[c]))
    tested, failures = run_cases(sorted(verify,key=lambda c:c.name),out,vsp,jobs)
    cruise = []
    for case,(_,_,geom_pass,loads,label) in candidates.items():
        row = tested.get(case)
        verified_residual = None
        reason = "interpolation_has_no_qualified_root"
        trim_pass = False
        if case in verify and row is None:
            reason = "verification_solver_failed"
        if row is not None:
            verified_residual = (force_triplet(row[0],case.speed) + rotor_load_matrix(case.model,case.alpha[0])@loads
                                 - [0.,MASS*G,0.])
            trim_pass = bool(applicable(row[0],True) and all(abs(verified_residual)<=weights))
            reason = "accepted" if trim_pass and geom_pass else (
                "geometry_screen_failed" if trim_pass else "verification_residual_or_numerical_screen")
        shaft = sum(case.power) if trim_pass and geom_pass else None
        cruise.append(dict(configuration=label, speed_mps=case.speed, alpha_deg=case.alpha[0],
                           front_deg=case.model.tilts[0], rear_deg=case.model.tilts[1],
                           geometry_pass=str(geom_pass).lower(), trim_pass=str(trim_pass).lower(),
                           shaft_power_w=shaft, electrical_power_w=shaft/MODEL_EFF+AVIONICS_W if shaft is not None else None,
                           front_thrust_n=loads[0], rear_thrust_n=loads[1],
                           surrogate_residual_norm=costs[case], direct_solve=case in tested,
                           axial_residual_n=verified_residual[0] if verified_residual is not None else None,
                           lift_residual_n=verified_residual[1] if verified_residual is not None else None,
                           pitch_residual_nm=verified_residual[2] if verified_residual is not None else None,
                           status=reason, case=case.name))
    if cruise: save_csv(out/"data"/"cruise.csv",cruise)
    return cruise, failures


def cost(values):
    return float(np.linalg.norm(values))


def group_trims(candidates):
    groups={}
    for case,meta in candidates.items():
        groups.setdefault((meta[-1],case.speed),[]).append(case)
    return groups


def plot_cruise(cruise, points, out):
    fig, axes = plt.subplots(2,2,figsize=(11.7,7.8),layout="constrained")
    for label,color,mark in (("fixed_axis","#555555","o"),("tilt_body","#0072B2","^")):
        valid=[r for r in cruise if r["configuration"]==label and r["electrical_power_w"] is not None]
        scores = [r for r in cruise if r["configuration"]==label and r["direct_solve"]]
        if valid:
            axes[0,0].scatter([r["speed_mps"] for r in valid],[r["electrical_power_w"] for r in valid],
                              label=label.replace("_"," "),color=color,marker=mark)
        for component,tol in (("axial_residual_n",1.),("lift_residual_n",1.),("pitch_residual_nm",.35)):
            axis_id={"axial_residual_n":0,"lift_residual_n":1,"pitch_residual_nm":2}[component]
            if scores:
                axes[0,1].scatter([r["speed_mps"]+.12*(axis_id-1) for r in scores],
                                  [abs(r[component])/tol for r in scores],
                                  color=color,marker=["o","x","^"][axis_id],s=20+4*axis_id,alpha=.55)
    if not any(r["electrical_power_w"] is not None for r in cruise):
        axes[0,0].text(.5,.52,"No speed / attitude meets\ntrim and geometry screens",
                       transform=axes[0,0].transAxes,ha="center",va="center",color=".34")
        axes[0,0].set_yticks([])
    else:
        axes[0,0].legend()
    axes[0,0].set(xlabel="Speed [m/s]",ylabel="Electrical power estimate [W]",xticks=FLIGHT_SPEEDS,xlim=(17.5,25.5))
    axes[0,1].set(xlabel="Speed [m/s]",ylabel="Direct-solve residual / tolerance",
                  xticks=FLIGHT_SPEEDS,yscale="symlog",title="Circle: axial • cross: lift • triangle: pitch")
    axes[0,1].axhline(1.,color="#D55E00",linewidth=1,linestyle="--",label="Limit")
    from matplotlib.lines import Line2D
    axes[0,1].legend(handles=[Line2D([0],[0],color="#555555",marker=".",linestyle="",label="Fixed axis"),
                              Line2D([0],[0],color="#0072B2",marker=".",linestyle="",label="Tilt body")],
                     loc="lower right",fontsize=8)
    for (front,rear),color in zip(ANGLES,plt.cm.viridis(np.linspace(.1,.88,len(ANGLES)))):
        subset=[r for r in points if (r["front_deg"],r["rear_deg"])==(front,rear)
                and r["speed_mps"]==20 and r["delta_rear_axial_mps"] is not None]
        if subset:
            for r in subset:
                mark = "o" if r["numerical_screen"] else "x"
                index = ANGLES.index((front,rear))
                display_alpha = r["alpha_deg"] + (index-2)*.12
                axes[1,0].scatter([display_alpha],[r["delta_rear_axial_mps"]],
                                  marker=mark,label=f"{front}/{rear}" if r is subset[0] else None,color=color)
                axes[1,1].errorbar([display_alpha],[r["rear_thrust_change_pct_est"]],
                                   yerr=[r["estimate_abs_band_pct"]],color=color,alpha=.8,marker=mark)
    axes[1,0].set(xlabel="Angle of attack [deg]",xticks=[4,8],ylabel="Change in rear axial inflow [m/s]",
                  title="Front disk on/off at 20 m/s")
    axes[1,1].set(xlabel="Angle of attack [deg]",xticks=[4,8],ylabel="Rear thrust change estimate [%]",
                  title="Fixed pitch, strip sensitivity ±30%")
    if axes[1,0].get_legend_handles_labels()[0]: axes[1,0].legend(ncol=2,fontsize=8)
    for ax in axes.flat: ax.grid(alpha=.24)
    fig.suptitle("Cruise screening | × = survey diagnostic outside numerical screen")
    fig.savefig(out/"figures"/"cruise_power.png",dpi=300)
    plt.close(fig)


def oei_cases(results,geometry,out,vsp,jobs):
    checked = []
    for idx,side in enumerate(("front","rear")):
        pose=geometry["configurations"]["revision"][side]
        if not pose["oe_clear"]: continue
        tilt=pose["oe_target_deg"]
        tilts=tuple(tilt if i==idx else 0. for i in range(2))
        thrust=tuple(28. if i==idx else 0. for i in range(2))
        p=tuple(NOMINAL_P*(t/NOMINAL_T)**1.5 for t in thrust)
        for speed in (5,10,15):
            checked.append(Case(f"r{idx}_v{speed}_alignment","04_oei_alignment",Model(tilts=tilts),
                                speed,(90.-tilt,),thrust,p))
    actual,failures=run_cases(checked,out,vsp,jobs)
    total={**{k:r for k,r in results.items() if k.group=="04_oei"},**actual}
    rows=[]
    for case,polar in total.items():
        idx=0 if case.thrust[0] else 1
        side=("front","rear")[idx]
        geometry_row=geometry["configurations"]["revision" if case.model.revision else "original"][side]
        tilt=case.model.tilts[idx]
        offset=float(np.linalg.norm(np.cross(hubs(case.model)[idx]-CG,axis(tilt))))
        moment=float(np.cross(hubs(case.model)[idx]-CG,case.thrust[idx]*axis(tilt))[1])
        row=polar[0]
        rows.append(dict(case=case.name,survivor=side,configuration="revision" if case.model.revision else "original",
                         speed_mps=case.speed,alpha_deg=row["AoA"],tilt_deg=tilt,shaft_thrust_n=case.thrust[idx],
                         line_offset_m=offset,thrust_pitch_moment_nm=moment,cl=row["CLtot"],cd=row["CDtot"],
                         cm=row["CMytot"], airframe_drag_n=row["CDtot"]*force_scale(case.speed),
                         geometry_clear=geometry_row["oe_clear"] if case.model.revision
                         else not geometry_row["plus90_intersection"],
                         airframe_force_screen_pass=applicable(row, True),
                         terminal_speed_use=False,
                         validity="extreme-alpha potential-flow diagnostic"))
    if rows: save_csv(out/"data"/"oei_openvsp.csv",rows)
    return rows,failures


def report(results, failures, out, vsp, jobs):
    geometry=generate_clearance(out,vsp)
    polar,errors=analyze_polars(results,out,vsp,jobs)
    failures+=errors
    entries,probes,errors=cruise_diagnostics(results,out)
    failures+=errors
    cruise,errors=trim_cruise(results,entries,probes,geometry,out,vsp,jobs)
    failures+=errors
    plot_cruise(cruise,probes,out)
    oei,errors=oei_cases(results,geometry,out,vsp,jobs)
    failures+=errors
    disk=next((case for case in results if case.group=="00_disk_check"),None)
    normalized={
        "rho_kgm3":RHO,"rpm":RPM,"diameter_m":D,"ct":.0211,"cp":.0049,
        "prescribed_thrust_n":NOMINAL_T,"prescribed_shaft_power_w":NOMINAL_P,
        "solver_loaded_one_disk":bool(disk), "source":VSP_ROTOR_SOURCE,
    }
    summary={"vsp_version":"3.57.1","solver_version":"7.2.2","mass_kg":MASS,
             "available_cases":len(results),"failures":len(failures),"polar":polar,
             "cruise_interference_rows":len(probes),
             "cruise_paired_survey_rows":sum(p["delta_rear_axial_mps"] is not None for p in probes),
             "cruise_qualified_paired_survey_rows":sum(p["delta_rear_axial_mps"] is not None and p["numerical_screen"] for p in probes),
             "cruise_candidates":len(cruise),
             "cruise_verified_attempts":sum(r["direct_solve"] for r in cruise),
             "cruise_points_meeting_both_screens":sum(r["electrical_power_w"] is not None for r in cruise),
             "oei_solver_rows":len(oei),"single_disk_check":normalized,
             "cruise_acceptance":dict(axial_n=FORCE_TOL_N,lift_n=FORCE_TOL_N,pitch_nm=MOMENT_TOL_NM)}
    (out/"data"/"aero_summary.json").write_text(json.dumps(summary,indent=2))
    save_csv(out/"data"/"solver_failures.csv",failures,["group","case","error"])
    print(json.dumps(summary,indent=2),flush=True)
