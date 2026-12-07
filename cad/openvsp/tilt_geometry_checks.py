"""Clearance and packaging from OpenVSP triangulated design surfaces."""
from __future__ import annotations

import json
import math
import re

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from scipy.ndimage import label as connected_components
from scipy.spatial import ConvexHull

from run_tilt_sweeps import CG, D, Model, axis, generate_model, hubs, save_csv

RADIUS = D / 2
SKID_BOXES = [
    ((.20, -.19, 0.), (.25, .19, .11)),
    ((1.04, -.19, 0.), (1.09, .19, .11)),
    ((.16, .16, 0.), (1.15, .19, .03)),
    ((.16, -.19, 0.), (1.15, -.16, .03)),
]
CARGO = np.array([[.37, -.155, .125], [.93, .155, .355]])
SIDE_WITHDRAWAL = CARGO.copy()
SIDE_WITHDRAWAL[1, 1] = .55
BATTERY_SIZE = np.array([.276, .138, .044])
SKIN_ALLOWANCE = .005
ANGLES = np.arange(-45., 90.1)


def mesh(path):
    raw = re.findall(r"^\s*vertex\s+(\S+)\s+(\S+)\s+(\S+)",
                     path.read_text(), flags=re.M)
    result = np.asarray(raw, dtype=float).reshape(-1, 3, 3)
    if not len(result):
        raise ValueError(f"No triangles in {path}")
    return result


def box_mesh(lower, upper):
    low, high = np.array(lower), np.array(upper)
    pos = np.array([[(bit >> i) & 1 for i in range(3)] for bit in range(8)])
    vertices = low + pos * (high - low)
    faces = [[0, 1, 3, 2], [4, 5, 7, 6], [0, 4, 6, 2],
             [1, 5, 7, 3], [0, 1, 5, 4], [2, 3, 7, 6]]
    return vertices[np.array([triangle for a, b, c, d in faces for triangle in [(a,b,c),(a,c,d)]])]


def point_segment(points, a, b):
    direction = b - a
    denominator = np.sum(direction * direction, axis=-1)
    f = np.divide(np.sum((points - a) * direction, axis=-1), denominator,
                  out=np.zeros_like(denominator, dtype=float), where=denominator > 1e-18)
    return np.linalg.norm(points - a - np.clip(f, 0., 1.)[..., None] * direction, axis=-1)


def cross2(a, b):
    return a[..., 0] * b[..., 1] - a[..., 1] * b[..., 0]


def rotor_pair(centers, theta_f, theta_r):
    """Exact distance for two circular disks centered on Y=0, via their XZ diameters."""
    front, rear = (np.deg2rad(t) for t in np.broadcast_arrays(theta_f, theta_r))
    fdir = RADIUS * np.stack((np.cos(front), -np.sin(front)), axis=-1)
    rdir = RADIUS * np.stack((np.cos(rear), -np.sin(rear)), axis=-1)
    f0, f1 = centers[0, [0, 2]] - fdir, centers[0, [0, 2]] + fdir
    r0, r1 = centers[1, [0, 2]] - rdir, centers[1, [0, 2]] + rdir
    cross = cross2(fdir, rdir)
    q = r0 - f0
    nonparallel = abs(cross) > 1e-12
    sf = np.divide(cross2(q, rdir), 2 * cross, out=np.zeros_like(cross), where=nonparallel)
    sr = np.divide(cross2(q, fdir), 2 * cross, out=np.zeros_like(cross), where=nonparallel)
    interior = nonparallel & (sf >= 0) & (sf <= 1) & (sr >= 0) & (sr <= 1)
    ends = np.minimum.reduce([point_segment(f0,r0,r1), point_segment(f1,r0,r1),
                               point_segment(r0,f0,f1), point_segment(r1,f0,f1)])
    return np.where(interior, 0., ends)


def disk_obstacle(center, theta, triangles):
    """Conservative lower clearance bound, vertex upper bound, exact plane intersection."""
    n = axis(theta)
    b = np.array([n[2], 0., -n[0]])
    relative = triangles - center
    axial = relative @ n
    plane = np.stack((relative @ b, relative[..., 1]), axis=-1)
    # AABB of the projection supplies a safe horizontal distance lower bound.
    lo, hi = np.min(plane, axis=1), np.max(plane, axis=1)
    radial_lower = np.linalg.norm(np.maximum(np.maximum(lo, -hi), 0.), axis=1)
    plane_dist = np.maximum(np.maximum(np.min(axial, axis=1), -np.max(axial, axis=1)), 0.)
    low = float(np.min(np.hypot(plane_dist, np.maximum(radial_lower - RADIUS, 0.))))
    high = float(np.min(np.hypot(axial, np.maximum(np.linalg.norm(plane, axis=-1) - RADIUS, 0.))))
    if low > 1e-8:
        return low, high, False
    for z, uv in zip(axial[(plane_dist < 1e-9) & (radial_lower <= RADIUS)],
                     plane[(plane_dist < 1e-9) & (radial_lower <= RADIUS)]):
        hits = [uv[i] for i in range(3) if abs(z[i]) < 1e-9]
        for i, j in ((0, 1), (1, 2), (2, 0)):
            if z[i] * z[j] < 0.:
                hits.append(uv[i] + (uv[j] - uv[i]) * z[i] / (z[i] - z[j]))
        if hits and min(np.linalg.norm(v) for v in hits) <= RADIUS:
            return 0., 0., True
        for i in range(len(hits)):
            for j in range(i):
                if point_segment(np.zeros(2), hits[i], hits[j]) <= RADIUS:
                    return 0., 0., True
        if len(hits) == 3 and abs(cross2(hits[1] - hits[0], hits[2] - hits[0])) > 1e-10:
            signs = [cross2(hits[j] - hits[i], -hits[i]) for i,j in ((0,1),(1,2),(2,0))]
            if min(signs) >= 0 or max(signs) <= 0:
                return 0., 0., True
    return low, high, False


def cross_section(tris, station):
    crossing = tris[(tris[..., 0].min(axis=1) <= station) & (tris[..., 0].max(axis=1) >= station)]
    points = []
    for i, j in ((0,1), (1,2), (2,0)):
        a, b = crossing[:,i], crossing[:,j]
        edge = b[:,0] - a[:,0]
        mask = (abs(edge) > 1e-12) & ((a[:,0] - station) * (b[:,0] - station) <= 0.)
        fraction = (station - a[mask,0]) / edge[mask]
        points.extend(a[mask,1:] + fraction[:, None] * (b[mask,1:] - a[mask,1:]))
    if len(points) < 3:
        raise ValueError(f"Hull does not enclose a section at x={station}")
    return ConvexHull(points).equations


def box_clearance(triangles, box):
    corners = np.array([[box[i,1], box[j,2]] for i in (0,1) for j in (0,1)])
    minimum = math.inf
    for station in np.linspace(box[0,0], box[1,0], 23):
        equations = cross_section(triangles, station)
        minimum = min(minimum, float(np.min(-(corners @ equations[:,:2].T + equations[:,2]))))
    return minimum


def clip_to_box(triangle, box):
    polygon = list(triangle)
    for dim in range(3):
        for bound, sign in ((box[0,dim], 1.), (box[1,dim], -1.)):
            trimmed = []
            for a, b in zip(polygon, polygon[1:] + polygon[:1]):
                da, db = sign * (a[dim] - bound), sign * (b[dim] - bound)
                if da >= 0.:
                    trimmed.append(a)
                if (da < 0.) != (db < 0.):
                    trimmed.append(a + da / (da - db) * (b - a))
            polygon = trimmed
            if not polygon:
                return False
    return bool(polygon)


def packaging(shell, strakes):
    cargo_wall_m = box_clearance(shell, CARGO)
    battery_trials = []
    for x in (.225, .230, .235, .240, .245, 1.08, 1.085, 1.09, 1.095):
        for z in (.20,.225,.25):
            center = np.array([x,0.,z])
            box = np.array([center - BATTERY_SIZE / 2, center + BATTERY_SIZE / 2])
            if box[1,0] + SKIN_ALLOWANCE > CARGO[0,0] and box[0,0] - SKIN_ALLOWANCE < CARGO[1,0]:
                continue
            battery_trials.append(dict(center_m=center.tolist(), wall_clearance_m=box_clearance(shell, box)))
    valid = [row for row in battery_trials if row["wall_clearance_m"] >= SKIN_ALLOWANCE]
    # Furthest point from a skin irregularity, with CG balance to be checked by weighing.
    battery = max(valid, key=lambda row: row["wall_clearance_m"], default=None)
    obstruction = any(clip_to_box(tri, SIDE_WITHDRAWAL) for tri in strakes)
    return dict(cargo_wall_m=cargo_wall_m, battery=battery, battery_trials=battery_trials,
                side_withdrawal_clear=not obstruction, assumed_wall_m=SKIN_ALLOWANCE,
                cargo_center_m=CARGO.mean(axis=0).tolist(),
                cg_change_for_empty_cg_at_nominal_m=0.,
                cg_change_if_empty_cg_offset_25mm_m=1. / 4.3 * .025,
                cg_certified=False)


def generate_clearance(out, vsp):
    summaries, scan_rows, pair_rows = {}, [], []
    figure, panels = plt.subplots(2, 2, figsize=(12, 8), layout="constrained")
    for column, label in enumerate(("original", "revision")):
        model = Model(mode=3, revision=label == "revision")
        folder = out / "raw" / "03_geometry" / label
        folder.mkdir(parents=True, exist_ok=True)
        generate_model(model, 0, folder, vsp)
        shell = mesh(folder / "shell.stl")
        surfaces = mesh(folder / "surfaces.stl")
        tail = surfaces[np.min(surfaces[...,0], axis=1) > 1.06]
        strakes = surfaces[np.min(surfaces[...,0], axis=1) <= 1.06]
        skids = np.concatenate([box_mesh(lo,hi) for lo,hi in SKID_BOXES])
        cargo = box_mesh(*CARGO)
        airbag = box_mesh((.23,-.18,.01), (1.07,.18,.11))
        sidepath = box_mesh(*SIDE_WITHDRAWAL)
        centers = hubs(model)
        pair = rotor_pair(centers, ANGLES[:, None], ANGLES[None, :])
        for fi, fr in enumerate(ANGLES):
            for ri, rr in enumerate(ANGLES):
                pair_rows.append(dict(configuration=label, front_deg=fr, rear_deg=rr, disk_gap_m=pair[fi,ri]))
        pair_ax = panels[0,column]
        hm = pair_ax.imshow(pair * 1000, origin="lower", aspect="equal",
                            extent=(-45,90,-45,90), vmin=0,vmax=150,cmap="viridis")
        figure.colorbar(hm, ax=pair_ax,label="Disk clearance [mm]")
        pair_ax.set(title=f"{label.title()} | independent travel", xlabel="Rear tilt [deg]", ylabel="Front tilt [deg]")
        pair_ax.plot([-45,90],[-45,90],color="white",linewidth=.7,linestyle=":")
        measures = dict(shell=shell, tail=tail, strake=strakes, skid=skids, cargo=cargo,
                        extraction=sidepath, airbag=airbag)
        configuration = {"pair_min_m": float(pair.min()), "both_forward_pair_m": float(pair[0,0]),
                         "hover_box_pair_m": float(pair[35:56,35:56].min()),
                         "spacing_m": float(centers[1,0]-centers[0,0]),
                         "offset_z_m": float(centers[1,2]-centers[0,2])}
        critical = np.argwhere(pair <= 1e-8)
        configuration["first_pair_collision_deg"] = (
            [float(ANGLES[i]) for i in critical[np.argmin(np.abs(ANGLES[critical]).sum(axis=1))]]
            if len(critical) else None)
        spacing = np.linspace(.70,1.04,341)
        required = []
        heights = np.linspace(.16,.24,9)
        for offset in heights:
            center_grid = centers.copy()
            minimum = None
            for distance in spacing:
                center_grid[1,0], center_grid[1,2] = center_grid[0,0]+distance, center_grid[0,2]+offset
                if (rotor_pair(center_grid,-45.,-45.) >= .03
                    and rotor_pair(center_grid,*np.meshgrid(np.arange(-10.,11.),np.arange(-10.,11.))).min() > .0):
                    minimum = float(distance)
                    break
            required.append(dict(dz_m=float(offset), min_spacing_within_sweep_m=minimum))
        configuration["spacing_vs_height"] = required
        configuration["packaging"] = packaging(shell, strakes)
        conf_packaging = configuration["packaging"]
        # A rigid vertical-shift study is separate from the current VSPAERO geometry.
        # Its bag overlap is reported instead of treating a cleared side aperture as a pass.
        shift_trials = []
        for shift in (0., -.01, -.02, -.03, -.04, -.05):
            moved = strakes + [0., 0., shift]
            shift_trials.append(dict(
                shift_m=shift,
                withdrawal_clear=not any(clip_to_box(t, SIDE_WITHDRAWAL) for t in moved),
                airbag_overlap=any(clip_to_box(t, np.array([[.23,-.18,.01],[1.07,.18,.11]])) for t in moved),
            ))
        conf_packaging["strake_offset_design_study"] = shift_trials
        conf_packaging["stowed_airbag_strake_clear"] = not shift_trials[0]["airbag_overlap"]
        active_ax = panels[1,column]
        independent_clear = []
        for idx, side in enumerate(("front","rear")):
            def one_angle(theta):
                result = {name:disk_obstacle(centers[idx], theta, tris) for name,tris in measures.items()}
                # Extraction is a ground operation and excluded from running-rotor clearance.
                passes = all(v[0] > .002 and not v[2] for n,v in result.items() if n not in ("tail","extraction"))
                passes &= result["tail"][0] >= .04 and not result["tail"][2]
                parked_other = rotor_pair(centers,theta,0.) if idx == 0 else rotor_pair(centers,0.,theta)
                return result, bool(passes and parked_other > .002), bool(passes)
            safe = []
            limits, independent = [], []
            for theta in ANGLES:
                obstacles, allowed, static_clear = one_angle(theta)
                independent.append(static_clear)
                allowed &= float(pair[int(theta)+45, int(theta)+45]) >= .03 if theta == -45 else True
                if allowed:
                    safe.append(theta)
                limiting = min(obstacles[name][0] for name in measures if name != "extraction")
                limits.append(limiting)
                scan_rows.append(dict(configuration=label, rotor=side, tilt_deg=theta,
                                      min_clearance_lower_m=limiting, possible_with_other_at_hover=allowed,
                                      **{f"{n}_{suffix}":o[i] for n,o in obstacles.items()
                                         for i,suffix in enumerate(("lower_m","upper_m","intersects"))}))
            align = math.degrees(math.atan2(centers[idx,0]-CG[0],centers[idx,2]-CG[2]))
            independent_clear.append(independent)
            room, allowed, _ = one_angle(align)
            near_90, _, _ = one_angle(90.)
            lo = hi = 0.
            safe_interval = None
            safe_set = set(safe)
            if 0. in safe_set:
                while lo - 1 in safe_set:
                    lo -= 1.
                while hi + 1 in safe_set:
                    hi += 1.
                low_fine = np.arange(max(-45.,lo-1), lo, .1)
                high_fine = np.arange(hi, min(90.,hi+1)+.01, .1)
                for theta in low_fine[::-1]:
                    if not one_angle(theta)[1]: break
                    lo = float(theta)
                for theta in high_fine:
                    if not one_angle(theta)[1]: break
                    hi = float(theta)
                safe_interval = [round(lo,2),round(hi,2)]
            selected = min(max(align,lo),hi) if safe_interval else 0.
            configuration[side] = {
                "hub_m": centers[idx].tolist(), "oe_alignment_deg": align,
                "oe_target_deg": selected, "safe_interval_deg": safe_interval,
                "oe_clear": bool(allowed and safe_interval and lo<=align<=hi),
                "oe_offset_m": float(np.linalg.norm(np.cross(centers[idx]-CG,axis(selected)))),
                "plus90_offset_m": float(np.linalg.norm(np.cross(centers[idx]-CG,axis(90.)))),
                "plus90_intersection": any(near_90[n][2] for n in measures if n != "extraction"),
                "hover_clear": 0. in safe_set,
                "forward45_clear": -45. in safe_set,
                "alignment_obstacle_lower_m": min(room[n][0] for n in measures if n != "extraction"),
            }
            active_ax.plot(ANGLES,np.asarray(limits)*1000,label=side.title())
            active_ax.axvline(align, color=".5", linewidth=.8, linestyle=":")
        active_ax.set(title="Static obstacle clearance lower bound",
                      xlabel="One rotor tilt [deg]",ylabel="Clearance [mm]",ylim=(0,None))
        active_ax.axhline(40.,color=".4",linestyle="--",linewidth=.7)
        active_ax.legend()
        coordinated = np.asarray(independent_clear)
        transit = (pair > .002) & coordinated[0,:,None] & coordinated[1,None,:]
        components, _ = connected_components(transit)
        hover_group = components[45,45]
        configuration["synchronous_forward_path_clear"] = bool(
            np.diag(transit)[:46].all() and pair[0,0] >= .03
        )
        configuration["cruise_path_clear_from_hover"] = {
            f"{front}/{rear}": bool(hover_group and components[front+45,rear+45] == hover_group)
            for front,rear in ((-15,-15),(-25,-25),(-35,-35),(-45,-45),(-35,-30))
        }
        p = configuration["packaging"]
        configuration["geometry_pass"] = bool(
            p["cargo_wall_m"] >= SKIN_ALLOWANCE and p["battery"] and p["side_withdrawal_clear"]
            and p["stowed_airbag_strake_clear"]
            and configuration["both_forward_pair_m"] >= .03 and configuration["hover_box_pair_m"] > .002
            and configuration["synchronous_forward_path_clear"])
        summaries[label] = configuration
    save_csv(out/"data"/"rotor_clearance.csv",scan_rows)
    save_csv(out/"data"/"rotor_pair_envelope.csv",pair_rows)
    figure.savefig(out/"figures"/"geometry_clearance.png",dpi=260)
    plt.close(figure)
    report = dict(cg_m=CG.tolist(), diameter_m=D, configurations=summaries,
                  scope="Rigid nominal surfaces at fixed hub height; no deflection, tolerances or as-built CG.")
    (out/"data"/"geometry_summary.json").write_text(json.dumps(report,indent=2))
    return report


if __name__ == "__main__":
    import argparse
    from run_tilt_sweeps import DEFAULT_OUT, VSP_DEFAULT, output_dirs
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--out", type=Path,default=DEFAULT_OUT)
    cli.add_argument("--vsp-dir",type=Path,default=VSP_DEFAULT)
    args = cli.parse_args()
    output_dirs(args.out)
    generate_clearance(args.out,args.vsp_dir)
