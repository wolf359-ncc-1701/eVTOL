"""Studio-grade 3D CAD exploded assembly (VTK 9.3 offscreen + OpenVSP STL)
and mechanical/control engineering schematics (zero AI-infographic look).

Outputs:
  1. outputs/tilt_v2/figures/configuration_exploded.png
  2. outputs/tilt_v2/figures/fc_swashplateless_arch.png
"""
from __future__ import annotations

import math
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch, Polygon, Circle, Rectangle
import numpy as np
import vtk
from PIL import Image, ImageDraw, ImageFont

REPO = Path(__file__).resolve().parents[2]
OUT = REPO.parent / "outputs" / "tilt_v2"
STL_DIR = OUT / "raw" / "v3_aero" / "polar_full_airframe"
FIG_DIR = OUT / "figures"

FONT_REG = "C:/Windows/Fonts/simsun.ttc"
FONT_BOLD = "C:/Windows/Fonts/simhei.ttf"


def set_serif_style():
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
    })


def hex_to_rgb(h: str):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))


def make_actor(poly, color_hex: str, opacity: float = 1.0, specular: float = 0.28,
               spec_pow: float = 28.0, ambient: float = 0.24, diffuse: float = 0.72):
    normals = vtk.vtkPolyDataNormals()
    normals.SetInputData(poly)
    normals.SetFeatureAngle(38.0)
    normals.SplittingOn()
    normals.ConsistencyOn()
    normals.Update()

    mapper = vtk.vtkPolyDataMapper()
    mapper.SetInputConnection(normals.GetOutputPort())
    mapper.ScalarVisibilityOff()
    actor = vtk.vtkActor()
    actor.SetMapper(mapper)
    prop = actor.GetProperty()
    prop.SetColor(*hex_to_rgb(color_hex))
    prop.SetOpacity(opacity)
    prop.SetAmbient(ambient)
    prop.SetDiffuse(diffuse)
    prop.SetSpecular(specular)
    prop.SetSpecularPower(spec_pow)
    prop.SetInterpolationToPhong()
    return actor


def make_feature_edges_actor(poly, angle: float = 30.0, color_hex: str = "#1E293B", line_width: float = 1.15):
    fe = vtk.vtkFeatureEdges()
    fe.SetInputData(poly)
    fe.BoundaryEdgesOn()
    fe.FeatureEdgesOn()
    fe.ManifoldEdgesOff()
    fe.NonManifoldEdgesOff()
    fe.ColoringOff()
    fe.SetFeatureAngle(angle)
    fe.Update()
    mapper = vtk.vtkPolyDataMapper()
    mapper.SetInputConnection(fe.GetOutputPort())
    mapper.ScalarVisibilityOff()
    actor = vtk.vtkActor()
    actor.SetMapper(mapper)
    actor.GetProperty().SetColor(*hex_to_rgb(color_hex))
    actor.GetProperty().SetLineWidth(line_width)
    actor.GetProperty().SetLighting(False)
    return actor


def transform_poly(poly, translate=(0, 0, 0), rotate_xyz=(0, 0, 0), scale=(1, 1, 1)):
    tf = vtk.vtkTransform()
    tf.PostMultiply()
    tf.Scale(*scale)
    tf.RotateX(rotate_xyz[0])
    tf.RotateY(rotate_xyz[1])
    tf.RotateZ(rotate_xyz[2])
    tf.Translate(*translate)
    f = vtk.vtkTransformPolyDataFilter()
    f.SetInputData(poly)
    f.SetTransform(tf)
    f.Update()
    return f.GetOutput()


def make_box(size, center=(0, 0, 0), rot=(0, 0, 0)):
    src = vtk.vtkCubeSource()
    src.SetXLength(size[0])
    src.SetYLength(size[1])
    src.SetZLength(size[2])
    src.Update()
    return transform_poly(src.GetOutput(), translate=center, rotate_xyz=rot)


def make_cyl(radius, height, center=(0, 0, 0), axis="z", res=48):
    src = vtk.vtkCylinderSource()
    src.SetRadius(radius)
    src.SetHeight(height)
    src.SetResolution(res)
    src.Update()
    rot = (90, 0, 0) if axis == "z" else ((0, 0, 90) if axis == "x" else (0, 0, 0))
    return transform_poly(src.GetOutput(), translate=center, rotate_xyz=rot)


def make_ring(r_outer, r_inner, center=(0, 0, 0), res=120):
    src = vtk.vtkDiskSource()
    src.SetInnerRadius(r_inner)
    src.SetOuterRadius(r_outer)
    src.SetCircumferentialResolution(res)
    src.SetRadialResolution(1)
    src.Update()
    return transform_poly(src.GetOutput(), translate=center)


def make_dashed_line_actor(p0, p1, n_dashes=14, color_hex="#475569", width=1.6):
    pts = vtk.vtkPoints()
    lines = vtk.vtkCellArray()
    p0 = np.asarray(p0, dtype=float)
    p1 = np.asarray(p1, dtype=float)
    idx = 0
    for k in range(0, n_dashes * 2, 2):
        t0 = k / (n_dashes * 2)
        t1 = min(1.0, (k + 1.1) / (n_dashes * 2))
        a = p0 + t0 * (p1 - p0)
        b = p0 + t1 * (p1 - p0)
        pts.InsertNextPoint(*a)
        pts.InsertNextPoint(*b)
        seg = vtk.vtkLine()
        seg.GetPointIds().SetId(0, idx)
        seg.GetPointIds().SetId(1, idx + 1)
        lines.InsertNextCell(seg)
        idx += 2
    pd = vtk.vtkPolyData()
    pd.SetPoints(pts)
    pd.SetLines(lines)
    mapper = vtk.vtkPolyDataMapper()
    mapper.SetInputData(pd)
    mapper.ScalarVisibilityOff()
    actor = vtk.vtkActor()
    actor.SetMapper(mapper)
    actor.GetProperty().SetColor(*hex_to_rgb(color_hex))
    actor.GetProperty().SetLineWidth(width)
    actor.GetProperty().SetLighting(False)
    return actor


def add_tilt_rotor_assembly(renderer, x_hub, z_hub, z_mount_top, blade_azimuth_deg=24.0):
    base_plate = make_box((0.15, 0.16, 0.016), (x_hub, 0.0, z_hub - 0.135))
    renderer.AddActor(make_actor(base_plate, "#5C6F82", specular=0.4))
    renderer.AddActor(make_feature_edges_actor(base_plate, 35, "#1E293B", 1.1))
    for side in (-1, 1):
        fork = make_box((0.06, 0.016, 0.095), (x_hub, side * 0.072, z_hub - 0.088))
        renderer.AddActor(make_actor(fork, "#74879B", specular=0.45))
        renderer.AddActor(make_feature_edges_actor(fork, 35, "#1E293B", 1.1))
        brg = make_cyl(0.020, 0.026, (x_hub, side * 0.082, z_hub - 0.068), axis="y", res=32)
        renderer.AddActor(make_actor(brg, "#334155", specular=0.55))

    act = make_box((0.055, 0.036, 0.048), (x_hub - 0.02, -0.102, z_hub - 0.072))
    renderer.AddActor(make_actor(act, "#2B4C6F", specular=0.35))
    renderer.AddActor(make_feature_edges_actor(act, 35, "#111827", 1.0))

    pod_housing = make_cyl(0.046, 0.072, (x_hub, 0.0, z_hub - 0.068), axis="z", res=48)
    renderer.AddActor(make_actor(pod_housing, "#475569", specular=0.45))
    motor_band = make_cyl(0.0475, 0.022, (x_hub, 0.0, z_hub - 0.078), axis="z", res=48)
    renderer.AddActor(make_actor(motor_band, "#B45309", specular=0.6))
    encoder_cap = make_cyl(0.028, 0.016, (x_hub, 0.0, z_hub - 0.108), axis="z", res=32)
    renderer.AddActor(make_actor(encoder_cap, "#1E3A5F", specular=0.4))
    mast = make_cyl(0.011, 0.068, (x_hub, 0.0, z_hub - 0.015), axis="z", res=32)
    renderer.AddActor(make_actor(mast, "#CBD5E1", specular=0.75, spec_pow=50))

    hub_core = make_box((0.056, 0.044, 0.030), (x_hub, 0.0, z_hub + 0.018), rot=(0, 0, blade_azimuth_deg))
    renderer.AddActor(make_actor(hub_core, "#1E3A5F", specular=0.5))
    renderer.AddActor(make_feature_edges_actor(hub_core, 35, "#0F172A", 1.0))

    rad = math.radians(blade_azimuth_deg)
    ux, uy = math.cos(rad), math.sin(rad)
    for sgn in (-1.0, 1.0):
        hx = x_hub + sgn * 0.045 * ux
        hy = sgn * 0.045 * uy
        collar = make_box((0.026, 0.026, 0.026), (hx, hy, z_hub + 0.018),
                          rot=(sgn * 45.0, 0, blade_azimuth_deg))
        renderer.AddActor(make_actor(collar, "#C26D2D", specular=0.6))
        fx = x_hub + sgn * 0.074 * ux
        fy = sgn * 0.074 * uy
        flap_pin = make_cyl(0.008, 0.028, (fx, fy, z_hub + 0.018), axis="y", res=20)
        flap_pin = transform_poly(flap_pin, translate=(-fx, -fy, -(z_hub + 0.018)))
        flap_pin = transform_poly(flap_pin, rotate_xyz=(0, 0, blade_azimuth_deg), translate=(fx, fy, z_hub + 0.018))
        renderer.AddActor(make_actor(flap_pin, "#E2E8F0", specular=0.7))
        blade_len = 0.435
        bx = x_hub + sgn * (0.075 + blade_len / 2.0) * ux
        by = sgn * (0.075 + blade_len / 2.0) * uy
        blade = make_box((blade_len, 0.046, 0.007), (bx, by, z_hub + 0.018), rot=(6.0 * sgn, 0, blade_azimuth_deg))
        renderer.AddActor(make_actor(blade, "#273444", specular=0.45))
        renderer.AddActor(make_feature_edges_actor(blade, 40, "#0F172A", 0.8))
        tx = x_hub + sgn * 0.488 * ux
        ty = sgn * 0.488 * uy
        tip = make_box((0.036, 0.0465, 0.0076), (tx, ty, z_hub + 0.018), rot=(6.0 * sgn, 0, blade_azimuth_deg))
        renderer.AddActor(make_actor(tip, "#D97706", specular=0.35))

    disk_fill = make_ring(0.51, 0.06, (x_hub, 0.0, z_hub + 0.018), res=120)
    renderer.AddActor(make_actor(disk_fill, "#7FA6C4", opacity=0.09, specular=0.0, ambient=0.8, diffuse=0.2))
    disk_rim = make_ring(0.512, 0.506, (x_hub, 0.0, z_hub + 0.018), res=120)
    renderer.AddActor(make_actor(disk_rim, "#3B6C94", opacity=0.55, specular=0.0, ambient=0.9, diffuse=0.1))

    renderer.AddActor(make_dashed_line_actor((x_hub, 0.0, z_hub - 0.145), (x_hub, 0.0, z_mount_top), n_dashes=10))


def render_vtk_3d_exploded(out_png: Path):
    renderer = vtk.vtkRenderer()
    renderer.SetBackground(1.0, 1.0, 1.0)
    renderer.SetUseFXAA(True)

    renderer.AutomaticLightCreationOff()
    for pos, intensity, col in [
        ((2.2, 2.8, 2.8), 0.92, (1.0, 0.99, 0.97)),
        ((-2.0, 2.2, 1.6), 0.50, (0.93, 0.96, 1.0)),
        ((0.6, -2.5, 1.2), 0.35, (0.95, 0.97, 1.0)),
        ((0.6, 0.5, -2.0), 0.22, (0.95, 0.95, 0.95)),
    ]:
        light = vtk.vtkLight()
        light.SetPosition(*pos)
        light.SetFocalPoint(0.65, 0.0, 0.35)
        light.SetIntensity(intensity)
        light.SetColor(*col)
        renderer.AddLight(light)

    def load_stl(name):
        rdr = vtk.vtkSTLReader()
        rdr.SetFileName(str(STL_DIR / name))
        rdr.Update()
        return rdr.GetOutput()

    fuse_poly = load_stl("fuselage.stl")
    strake_poly = load_stl("strakes.stl")
    vtail_poly = load_stl("vtail.stl")

    renderer.AddActor(make_actor(fuse_poly, "#D8E0E8", specular=0.30, spec_pow=22))
    renderer.AddActor(make_feature_edges_actor(fuse_poly, 32, "#334155", 1.05))

    renderer.AddActor(make_actor(strake_poly, "#A5B8CC", specular=0.35, spec_pow=28))
    renderer.AddActor(make_feature_edges_actor(strake_poly, 26, "#1E293B", 1.15))

    renderer.AddActor(make_actor(vtail_poly, "#8DA4BC", specular=0.35, spec_pow=28))
    renderer.AddActor(make_feature_edges_actor(vtail_poly, 26, "#1E293B", 1.15))

    # Recessed dark cargo-bay frame cutout on +Y fuselage side
    bay_recess = make_box((0.56, 0.012, 0.215), (0.65, 0.188, 0.232))
    renderer.AddActor(make_actor(bay_recess, "#1E2D3D", specular=0.1))
    renderer.AddActor(make_feature_edges_actor(bay_recess, 40, "#0F172A", 1.2))

    # Twin anodized side-extraction linear rails along +Y
    for xr in (0.44, 0.86):
        rail = make_box((0.022, 0.44, 0.014), (xr, 0.36, 0.122))
        renderer.AddActor(make_actor(rail, "#94A3B8", specular=0.6))
        renderer.AddActor(make_feature_edges_actor(rail, 40, "#334155", 0.9))
        renderer.AddActor(make_dashed_line_actor((xr, 0.19, 0.122), (xr, 0.56, 0.122), n_dashes=10))

    # Side-Sliding Modular Cargo Pod
    y_pod = 0.56
    cargo_shell = make_box((0.55, 0.30, 0.22), (0.65, y_pod, 0.235))
    renderer.AddActor(make_actor(cargo_shell, "#C48342", specular=0.25, spec_pow=18))
    renderer.AddActor(make_feature_edges_actor(cargo_shell, 35, "#5C3513", 1.25))
    cargo_lid = make_box((0.556, 0.306, 0.018), (0.65, y_pod, 0.348))
    renderer.AddActor(make_actor(cargo_lid, "#DFAA6E", specular=0.3))
    renderer.AddActor(make_feature_edges_actor(cargo_lid, 35, "#5C3513", 1.1))
    for xb in (0.46, 0.84):
        band = make_box((0.024, 0.312, 0.228), (xb, y_pod, 0.236))
        renderer.AddActor(make_actor(band, "#334155", specular=0.45))
    latch = make_box((0.095, 0.024, 0.036), (0.65, y_pod + 0.158, 0.225))
    renderer.AddActor(make_actor(latch, "#1E293B", specular=0.5))

    # Front & Rear Exploded Tilt Nacelle + Decoupled Tilt-Hinge Rotor Assemblies
    add_tilt_rotor_assembly(renderer, x_hub=0.30, z_hub=0.70, z_mount_top=0.35, blade_azimuth_deg=26.0)
    add_tilt_rotor_assembly(renderer, x_hub=1.00, z_hub=0.88, z_mount_top=0.35, blade_azimuth_deg=-22.0)

    # Ventral Landing Skid & Deployable Inflatable Cushion Module
    z_bag = -0.15
    bag_plate = make_box((0.76, 0.30, 0.014), (0.63, 0.0, z_bag + 0.055))
    renderer.AddActor(make_actor(bag_plate, "#475569", specular=0.45))
    renderer.AddActor(make_feature_edges_actor(bag_plate, 35, "#1E293B", 1.0))
    for ix, xc in enumerate(np.linspace(0.32, 0.94, 5)):
        lobe = make_cyl(0.050, 0.32, (xc, 0.0, z_bag), axis="y", res=36)
        renderer.AddActor(make_actor(lobe, "#6C8EA4" if ix % 2 == 0 else "#7FA0B5", specular=0.18, spec_pow=12))
    for sy in (-1, 1):
        skid = make_cyl(0.012, 0.96, (0.63, sy * 0.22, z_bag - 0.066), axis="x", res=24)
        renderer.AddActor(make_actor(skid, "#273444", specular=0.5))
        for sx in (0.34, 0.92):
            strut = make_box((0.020, 0.018, 0.13), (sx, sy * 0.18, z_bag - 0.005), rot=(sy * 26.0, 0, 0))
            renderer.AddActor(make_actor(strut, "#334155", specular=0.45))
    for ax_x, ax_y in [(0.30, -0.14), (0.94, 0.14)]:
        renderer.AddActor(make_dashed_line_actor((ax_x, ax_y, 0.115), (ax_x, ax_y, z_bag + 0.062), n_dashes=10))

    # Wide clean margins (zoomed out comfortably) so all 8 callouts sit cleanly in white margins
    W, H = 2000, 1340
    rw = vtk.vtkRenderWindow()
    rw.SetOffScreenRendering(1)
    rw.AddRenderer(renderer)
    rw.SetSize(W, H)
    rw.SetMultiSamples(8)

    cam = renderer.GetActiveCamera()
    cam.SetParallelProjection(False)
    cam.SetViewAngle(33.5)
    cam.SetFocalPoint(0.66, 0.14, 0.35)
    cam.SetPosition(-1.45, 2.70, 1.65)
    cam.SetViewUp(0.0, 0.0, 1.0)
    renderer.ResetCameraClippingRange()
    rw.Render()

    def project_3d(pt):
        coord = vtk.vtkCoordinate()
        coord.SetCoordinateSystemToWorld()
        coord.SetValue(*pt)
        dx, dy = coord.GetComputedDisplayValue(renderer)
        return (float(dx), float(H - dy))

    anchors = {
        "rear_hub": project_3d((1.00, 0.0, 0.90)),
        "rear_pod": project_3d((1.00, 0.0, 0.81)),
        "vtail": project_3d((1.16, 0.14, 0.36)),
        "strake": project_3d((0.68, 0.30, 0.355)),
        "cargo": project_3d((0.76, 0.68, 0.25)),
        "front_hub": project_3d((0.30, 0.0, 0.72)),
        "front_pod": project_3d((0.30, 0.0, 0.63)),
        "fuselage": project_3d((0.18, 0.10, 0.24)),
        "airbag": project_3d((0.52, 0.14, -0.15)),
    }

    w2i = vtk.vtkWindowToImageFilter()
    w2i.SetInput(rw)
    w2i.SetInputBufferTypeToRGB()
    w2i.ReadFrontBufferOff()
    w2i.Update()

    writer = vtk.vtkPNGWriter()
    writer.SetFileName(str(out_png))
    writer.SetInputConnection(w2i.GetOutputPort())
    writer.Write()
    return W, H, anchors


def draw_engineering_schematics(out_png: Path):
    set_serif_style()

    fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(5.8, 8.8), dpi=280, facecolor="white")
    fig.subplots_adjust(left=0.03, right=0.97, top=0.96, bottom=0.03, hspace=0.18)

    INK = "#111827"
    NAVY = "#1B365D"
    CRIMSON = "#991B1B"
    STEEL = "#D1D9E2"
    BRONZE = "#D99B66"
    SLATE = "#64748B"

    # --- Panel (b): Decoupled Tilt-Hinge Rotor Head Cross-Section ---
    ax1.set_xlim(0, 10.4)
    ax1.set_ylim(0, 6.4)
    ax1.axis("off")
    ax1.text(0.15, 6.05, "(b) 解耦斜铰旋翼头局部装配剖视", fontsize=12.5, color=INK)

    ax1.plot([1.8, 1.8], [0.55, 5.25], ls="-.", lw=1.0, color=CRIMSON)
    ax1.plot([0.6, 9.8], [3.25, 3.25], ls="-.", lw=0.9, color=SLATE)

    # Main shaft & encoder
    ax1.add_patch(Rectangle((1.55, 1.15), 0.5, 2.5, fc=STEEL, ec=INK, lw=1.3))
    ax1.add_patch(Rectangle((1.35, 0.72), 0.9, 0.34, fc="#2B4C6F", ec=INK, lw=1.2))
    # Central hub (7075-T6 CNC, hatched)
    ax1.add_patch(Rectangle((1.1, 2.70), 2.1, 1.1, fc="#E5EBF1", ec=INK, lw=1.4, hatch="///"))
    # 45 deg tilted hinge pin + thrust bearing
    pin_pts = [(3.0, 2.80), (3.85, 3.65), (4.25, 3.25), (3.40, 2.40)]
    ax1.add_patch(Polygon(pin_pts, fc=BRONZE, ec=INK, lw=1.4))
    ax1.plot([2.85, 4.35], [2.45, 3.95], ls="-.", lw=1.2, color=CRIMSON)
    tb_pts = [(3.55, 3.35), (3.95, 3.75), (4.15, 3.55), (3.75, 3.15)]
    ax1.add_patch(Polygon(tb_pts, fc="#94A3B8", ec=INK, lw=1.1))
    # Side pitch cuff
    ax1.add_patch(Rectangle((4.25, 2.87), 1.35, 0.76, fc="#CBD5E1", ec=INK, lw=1.3))
    # Outboard decoupled flapping hinge
    ax1.add_patch(Circle((5.85, 3.25), 0.28, fc="#FFFFFF", ec=NAVY, lw=1.8))
    ax1.add_patch(Circle((5.85, 3.25), 0.11, fc=NAVY, ec=INK, lw=1.0))
    # Carbon fiber blade
    blade_pts = [(6.13, 2.99), (9.55, 3.09), (9.78, 3.25), (9.55, 3.41), (6.13, 3.51)]
    ax1.add_patch(Polygon(blade_pts, fc="#334155", ec=INK, lw=1.3))
    # Mechanical lag stop pin
    ax1.add_patch(Rectangle((3.10, 3.83), 0.28, 0.22, fc=CRIMSON, ec=INK, lw=1.0))

    def callout(ax, xy, text_xy, txt, ha="left"):
        ax.annotate(
            txt, xy=xy, xytext=text_xy, ha=ha, va="center",
            fontsize=9.2, color=INK,
            arrowprops=dict(arrowstyle="-|>", color="#334155", lw=1.0, shrinkA=2, shrinkB=2),
        )

    callout(ax1, (2.25, 0.89), (3.1, 0.85), "磁编码器 (AS5048A / FOC)")
    callout(ax1, (2.05, 3.80), (0.2, 4.90), "7075-T6 中心桨毂")
    callout(ax1, (3.24, 4.05), (2.7, 5.45), "机械摆振限位止挡")
    callout(ax1, (4.00, 3.70), (5.5, 5.45), "45° 斜置铰轴 + 推力球轴承\n(承受 393 N 离心拉力)")
    callout(ax1, (4.75, 2.87), (2.5, 1.85), "侧桨夹\n(PPA-CF / 铝合金)")
    callout(ax1, (5.85, 2.95), (6.4, 1.65), "外置独立挥舞铰\n(挥舞-摆振运动学解耦)")
    callout(ax1, (8.2, 3.41), (7.3, 4.45), "碳纤维复材桨叶")

    ax1.text(3.70, 2.45, r"$\delta=45^\circ$", fontsize=10.5, color=CRIMSON)
    ax1.plot([0.1, 10.3], [0.15, 0.15], lw=0.8, color="#CBD5E1")

    # --- Panel (c): Coaxial Tilt Nacelle Support Cross-Section ---
    ax2.set_xlim(0, 10.4)
    ax2.set_ylim(0, 6.4)
    ax2.axis("off")
    ax2.text(0.15, 6.05, "(c) 整舱同轴倾转短舱支承剖视", fontsize=12.5, color=INK)

    ax2.plot([5.2, 5.2], [0.75, 5.45], ls="-.", lw=1.0, color=CRIMSON)
    ax2.plot([1.0, 9.4], [2.95, 2.95], ls="-.", lw=1.0, color=NAVY)

    ax2.add_patch(Rectangle((1.5, 1.25), 7.4, 0.45, fc="#E5EBF1", ec=INK, lw=1.3, hatch="///"))
    ax2.add_patch(Rectangle((2.05, 1.70), 0.52, 2.10, fc="#CBD5E1", ec=INK, lw=1.3))
    ax2.add_patch(Rectangle((7.83, 1.70), 0.52, 2.10, fc="#CBD5E1", ec=INK, lw=1.3))
    ax2.add_patch(Rectangle((1.65, 2.76), 1.45, 0.38, fc="#94A3B8", ec=INK, lw=1.2))
    ax2.add_patch(Rectangle((7.30, 2.76), 1.45, 0.38, fc="#94A3B8", ec=INK, lw=1.2))
    ax2.add_patch(Rectangle((0.45, 2.45), 1.20, 1.00, fc="#2B4C6F", ec=INK, lw=1.3))
    ax2.add_patch(Rectangle((3.10, 2.05), 4.20, 1.85, fc="#F8FAFC", ec=NAVY, lw=1.6))
    ax2.add_patch(Rectangle((4.05, 2.25), 2.30, 0.90, fc=BRONZE, ec=INK, lw=1.3))
    ax2.add_patch(Rectangle((4.35, 3.15), 1.70, 0.65, fc="#94A3B8", ec=INK, lw=1.3))
    ax2.add_patch(Rectangle((4.95, 3.80), 0.50, 1.15, fc=STEEL, ec=INK, lw=1.3))
    ax2.add_patch(Rectangle((7.55, 1.70), 0.25, 0.30, fc=CRIMSON, ec=INK, lw=1.0))

    callout(ax2, (1.05, 3.45), (0.2, 4.90), "大扭矩倾转作动器\n(单发应急主动偏转)")
    callout(ax2, (2.31, 3.80), (2.7, 5.45), "横向外架叉臂与轴承座")
    callout(ax2, (5.2, 4.55), (6.0, 5.35), "电机-减速器-桨轴严格共线\n(消除单万向节 2ω 脉动)")
    callout(ax2, (5.9, 2.65), (7.1, 4.35), "无刷电机 + 4.5∶1 行星减速")
    callout(ax2, (7.68, 1.85), (6.6, 0.65), "零位锁止与应急倾转限位")
    callout(ax2, (3.2, 1.48), (0.4, 0.65), "升力体拓扑优化主框上梁")

    fig.savefig(out_png, dpi=280, facecolor="white")
    plt.close(fig)


def compose_final_exploded():
    FIG_DIR.mkdir(parents=True, exist_ok=True)
    tmp_vtk = FIG_DIR / "_tmp_vtk_exploded.png"
    tmp_sch = FIG_DIR / "_tmp_schematics.png"

    vw, vh, anchors = render_vtk_3d_exploded(tmp_vtk)
    draw_engineering_schematics(tmp_sch)

    im_vtk = Image.open(tmp_vtk).convert("RGB")
    im_sch = Image.open(tmp_sch).convert("RGB")

    target_h = vh
    sch_w = int(im_sch.width * (target_h / im_sch.height))
    im_sch = im_sch.resize((sch_w, target_h), Image.Resampling.LANCZOS)

    pad = 24
    sep = 16
    total_w = vw + sep + sch_w + pad * 2
    total_h = target_h + pad * 2
    canvas = Image.new("RGB", (total_w, total_h), (255, 255, 255))
    canvas.paste(im_vtk, (pad, pad))
    canvas.paste(im_sch, (pad + vw + sep, pad))

    draw = ImageDraw.Draw(canvas)
    div_x = pad + vw + sep // 2
    draw.line([(div_x, pad + 26), (div_x, total_h - pad - 26)], fill="#CBD5E1", width=2)

    f_sub = ImageFont.truetype(FONT_BOLD, 34)
    f_lbl = ImageFont.truetype(FONT_BOLD, 27)
    f_note = ImageFont.truetype(FONT_REG, 21)

    draw.text((pad + 20, pad + 14), "(a) 整机模块化分解与三维总装示意（基于 OpenVSP 气动外形）", font=f_sub, fill="#111827")

    def leader(anchor_key, elbow_xy, text_xy, title, sub="", align="left"):
        ax, ay = anchors[anchor_key]
        ax += pad
        ay += pad
        ex, ey = elbow_xy[0] + pad, elbow_xy[1] + pad
        tx, ty = text_xy[0] + pad, text_xy[1] + pad
        draw.line([(ax, ay), (ex, ey), (tx, ty)], fill="#1E293B", width=3)
        draw.ellipse((ax - 6, ay - 6, ax + 6, ay + 6), fill="#1B365D", outline="#FFFFFF", width=2)
        if align == "left":
            draw.text((tx + 10, ty - 26), title, font=f_lbl, fill="#111827")
            if sub:
                draw.text((tx + 10, ty + 8), sub, font=f_note, fill="#475569")
        else:
            bbox = draw.textbbox((0, 0), title, font=f_lbl)
            tw = bbox[2] - bbox[0]
            draw.text((tx - tw - 10, ty - 26), title, font=f_lbl, fill="#111827")
            if sub:
                sb = draw.textbbox((0, 0), sub, font=f_note)
                sw = sb[2] - sb[0]
                draw.text((tx - sw - 10, ty + 8), sub, font=f_note, fill="#475569")

    # Left margin -> Tail / Rear rotor / V-tail / Strake / Cargo (ZERO crossing lines!)
    # Note: In this 3/4 front-right view, Tail/Rear is upper-left, Nose/Front is middle-right!
    leader("rear_pod",  (520, 220), (445, 220), "1  后倾转短舱（+0.20 m）", "站位 X = 1.00 m，Z = 0.78 m", align="right")
    leader("vtail",     (510, 465), (445, 465), "2  伯劳式对称 V 型尾翼", "28° 上反角，提供纵向静稳定", align="right")
    leader("strake",    (530, 625), (445, 625), "3  高肩融合升力边条", "Z = 0.355 m，避让侧抽门", align="right")
    leader("cargo",     (470, 960), (445, 960), "4  侧抽模块化货舱与滑轨", "0.56×0.31×0.23 m，沿 +Y 快换", align="right")

    # Right margin -> Front rotor hub / Front nacelle / Lifting-body nose / Ventral airbag
    leader("front_hub", (1410, 225), (1485, 225), "5  前解耦斜铰旋翼头", "D = 1.02 m，外置挥舞铰", align="left")
    leader("front_pod", (1390, 585), (1485, 585), "6  前同轴倾转短舱", "站位 X = 0.30 m，Z = 0.58 m", align="left")
    leader("fuselage",  (1380, 795), (1485, 795), "7  宽体升力机身主框", "机长 1.30 m × 宽 0.38 m", align="left")
    leader("airbag",    (1310, 1110), (1460, 1110), "8  腹下可展开缓冲气垫与滑橇", "单发应急充气行程 0.25 m", align="left")

    draw.text((pad + 20, total_h - pad - 38),
              "坐标系：+X 指向机尾，+Y 指向货舱侧抽方向，+Z 竖直向上（组件按装配轴线分解偏置，以清晰表达模块接口）",
              font=f_note, fill="#475569")

    final_path = FIG_DIR / "configuration_exploded.png"
    canvas.save(final_path, dpi=(300, 300))
    tmp_vtk.unlink(missing_ok=True)
    tmp_sch.unlink(missing_ok=True)
    print("Saved polished 3D CAD exploded figure:", final_path)


def draw_fc_architecture():
    set_serif_style()

    fig, ax = plt.subplots(figsize=(13.6, 6.0), dpi=300, facecolor="white")
    ax.set_xlim(0, 14.0)
    ax.set_ylim(0, 6.1)
    ax.axis("off")

    INK = "#111827"
    NAVY = "#1B365D"
    BLUE_BG = "#F1F5F9"
    WARM_BG = "#FEF7ED"
    GREEN_BG = "#F0FDF4"
    BORDER = "#334155"
    CRIMSON = "#991B1B"

    def box(x, y, w, h, title, sub="", fc="white", ec=BORDER, lw=1.3, title_color=INK):
        ax.add_patch(FancyBboxPatch((x, y), w, h, boxstyle="round,pad=0.04,rounding_size=0.08",
                                    fc=fc, ec=ec, lw=lw))
        if sub:
            ax.text(x + w / 2, y + h * 0.69, title, ha="center", va="center",
                    fontsize=10.2, color=title_color)
            ax.text(x + w / 2, y + h * 0.30, sub, ha="center", va="center",
                    fontsize=8.1, color="#334155", linespacing=1.3)
        else:
            ax.text(x + w / 2, y + h / 2, title, ha="center", va="center",
                    fontsize=10.2, color=title_color)

    def arrow(x0, y0, x1, y1, txt="", tx=None, ty=None, color="#1E293B", ls="-"):
        ax.annotate("", xy=(x1, y1), xytext=(x0, y0),
                    arrowprops=dict(arrowstyle="-|>", color=color, lw=1.3, ls=ls, shrinkA=1, shrinkB=1))
        if txt:
            px = (x0 + x1) / 2 if tx is None else tx
            py = (y0 + y1) / 2 + 0.16 if ty is None else ty
            ax.text(px, py, txt, ha="center", va="center", fontsize=8.0, color="#1E293B")

    # Background zone frames (bottom raised to y=1.74 so lower interlock bus sits cleanly outside!)
    ax.add_patch(Rectangle((0.18, 1.74), 6.50, 4.12, fc="none", ec="#64748B", lw=1.0, ls="--"))
    ax.text(0.32, 5.66, "主飞控层（PX4 / ArduPilot，50–1000 Hz）", fontsize=10.2, color=NAVY)

    ax.add_patch(Rectangle((7.26, 1.74), 6.56, 4.12, fc="none", ec=CRIMSON, lw=1.0, ls="--"))
    ax.text(7.40, 5.66, "底层电驱本地闭环层（FOC 伺服驱动，10–20 kHz）", fontsize=10.2, color=CRIMSON)

    # Top row in FC layer
    box(0.38, 4.25, 1.75, 1.05, "任务与位置环", "50 Hz\n航迹 / 速度规划", fc=BLUE_BG)
    box(2.48, 4.25, 1.85, 1.05, "姿态与速率环", "200–1000 Hz\nPID + 前馈 ESO", fc=BLUE_BG)
    box(4.92, 4.05, 1.58, 1.40, "动态控制分配\n(Mixer)", "1 kHz 构型/故障\n力旋优化分配", fc="#E8EEF5", ec=NAVY, lw=1.5)

    # Bottom row in FC layer
    box(0.38, 2.00, 3.95, 1.15, "多模态切换与单发故障诊断 (FDI)",
        "悬停 / 升力体巡航 / 单发对齐迫降\n及近地 3.2 m 主动倾倒触发判据", fc=WARM_BG, ec="#9A3412")
    box(4.92, 2.00, 1.58, 1.15, "倾转作动器\n指令输出", "前/后短舱角\n$\\chi_f,\\ \\chi_r$ (CAN)", fc=BLUE_BG)

    # Top row in FOC layer
    box(7.45, 4.18, 2.85, 1.20, "本地 1/rev 周期转矩调制固件",
        r"$i_{q,i}^*=i_{q0,i}+\Delta i_{q,i}\cos(\psi_i-\phi_i+\gamma_i)$", fc="#FEF2F2", ec=CRIMSON, lw=1.5)
    box(11.00, 4.18, 2.62, 1.20, "前/后无刷电机 + 4.5∶1 减速",
        "解耦斜铰旋翼头\n输出总升力与周期力矩", fc=GREEN_BG, ec="#166534")

    # Bottom row in FOC layer
    box(7.45, 2.00, 2.85, 1.15, "磁编码器实时方位采样",
        "AS5048A / SPI (≥10 kHz)\n消除无感反电动势高频失步", fc="#FFF7ED", ec="#B45309")
    box(11.00, 2.00, 2.62, 1.15, "气垫 / 安全联锁执行模块",
        "OEI 触发气体发生器\n0.15 s 展开 0.25 m 腹下气垫", fc="#F8FAFC", ec="#475569")

    # Bottom sensor bus
    box(0.38, 0.22, 13.24, 0.72, "机载多源传感反馈总线（IMU 1 kHz / 激光定高 TOF / 空速计 / 母线电压电流与绕组测温）",
        "", fc="#F8FAFC", ec="#475569", lw=1.15)

    # Arrows with ample spacing
    arrow(2.13, 4.78, 2.48, 4.78)
    arrow(4.33, 4.78, 4.92, 4.78, r"$[F_T,\ \boldsymbol{\tau}^B]$", ty=5.02)
    arrow(4.33, 2.58, 4.92, 2.58)
    arrow(5.71, 4.05, 5.71, 3.15)
    arrow(6.50, 4.78, 7.45, 4.78, "", color="#1E293B")
    ax.text(6.97, 5.14, "CAN-FD\n(C, A, φ)", ha="center", va="center", fontsize=8.0, color="#1E293B",
            bbox=dict(fc="white", ec="none", pad=1.2))
    arrow(10.30, 4.78, 11.00, 4.78, "FOC\n15 kHz", tx=10.65, ty=5.14)
    arrow(8.88, 3.15, 8.88, 4.18, r"实时方位 $\psi_i$", tx=9.52, ty=3.68, color=CRIMSON)

    # Mechanical shaft coupling line (routed cleanly between rows)
    ax.plot([12.31, 12.31], [4.18, 3.60], ls="--", lw=1.2, color="#475569")
    ax.plot([12.31, 10.52], [3.60, 3.60], ls="--", lw=1.2, color="#475569")
    ax.plot([10.52, 10.52], [3.60, 2.58], ls="--", lw=1.2, color="#475569")
    arrow(10.52, 2.58, 10.30, 2.58, color="#475569", ls="--")
    ax.text(11.45, 3.76, "转轴机械同轴联结", fontsize=8.0, color="#475569", ha="center")

    # Emergency interlock signal routed CLEANLY in the white corridor y = 1.32
    ax.plot([5.71, 5.71], [2.00, 1.32], ls="--", lw=1.25, color="#9A3412")
    ax.plot([5.71, 12.31], [1.32, 1.32], ls="--", lw=1.25, color="#9A3412")
    arrow(12.31, 1.32, 12.31, 2.00, color="#9A3412", ls="--")
    ax.text(9.00, 1.32, "单发应急倾转与气垫展开硬联锁信号", fontsize=8.3, color="#9A3412", ha="center", va="center",
            bbox=dict(fc="white", ec="none", pad=2.0))

    # Feedback bus connections (clean vertical drops)
    for fx in (1.30, 3.40):
        arrow(fx, 0.94, fx, 2.00, color="#475569")
    arrow(12.85, 2.00, 12.85, 0.94, color="#475569")
    ax.text(13.26, 1.32, "状态回传", fontsize=8.0, color="#475569", ha="center", va="center",
            bbox=dict(fc="white", ec="none", pad=1.5))

    out_path = FIG_DIR / "fc_swashplateless_arch.png"
    fig.savefig(out_path, dpi=300, facecolor="white", bbox_inches="tight", pad_inches=0.14)
    plt.close(fig)
    print("Saved polished FC architecture figure:", out_path)


if __name__ == "__main__":
    compose_final_exploded()
    draw_fc_architecture()
