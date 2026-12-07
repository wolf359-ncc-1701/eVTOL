"""Generate and verify OpenVSP 3.57.1 decks before running standalone VSPAERO."""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, replace
from itertools import product
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
DEFAULT_OUT = REPO.parent / "outputs" / "tilt_v2"
VSP_DEFAULT = Path.home() / "Downloads/OpenVSP-3.57.1-win64-Python3.13/OpenVSP-3.57.1-win64"
RHO, MU, SOUND, MASS, G = 1.225, 1.81e-5, 340.3, 4.30, 9.80665
SREF, CREF, BREF = .38, .90, .56
CG = np.array([.65, 0., .22])
D, RPM, CT, CP = 1.02, 1648., .0211, .0049
BASE_HUBS = ((.30, 0., .51), (1., 0., .67))
# Raised concentric tilt pivots retain the .16 m height step and .70 m axis spacing.
REVISED_HUBS = ((.30, 0., .86), (1., 0., 1.02))
SOURCE = HERE / "tandem_tilt_lifting_body.vspscript"
ANGLES = ((-15, -15), (-25, -25), (-35, -35), (-45, -45), (-35, -30))
FLIGHT_SPEEDS = (18, 20, 22, 25)
MODEL_EFF = .96 * .97 * .82    # B0 gearbox and ESC, nominal motor assumption
AVIONICS_W = 12.
POLAR_ANGLES = tuple(range(-4, 17, 2))
NOMINAL_T = CT * RHO * (RPM / 60) ** 2 * D ** 4
NOMINAL_P = CP * RHO * (RPM / 60) ** 3 * D ** 5

# Known-good positional and named records emitted by VSPAEROMgr 3.57.1.
SETUP = """StallModel = 0
Clo2D = 0
CLMax2D = 1
Symmetry = 0
FreezeMultiPoleAtIteration = 10000
FreezeWakeAtIteration = 10000
FreezeWakeRootVortices = 0
ImplicitWake = 0
ImplicitWakeStartIteration = 0
FarDist = -1
WakeRelax = 1
ForwardGMRESConvergenceFactor = 1
AdjointGMRESConvergenceFactor = 1
NonLinearConvergenceFactor = 1
CoreSizeFactor = 1
FarAway = 5
UpdateMatrixPreconditioner = 0
UseWakeNodeMatrixPreconditioner = 0
Write2DFEMFile = 0
WriteTecplotFile = 0
NumberOfControlGroups = 0
"""


@dataclass(frozen=True)
class Model:
    mode: int = 2
    revision: bool = True
    strake_x: float = .34
    tail_span: float = .14
    mesh: int = 1
    tilts: tuple[float, float] = (0., 0.)


@dataclass(frozen=True)
class Case:
    name: str
    group: str
    model: Model
    speed: float
    alpha: tuple[float, ...]
    thrust: tuple[float, float] = (0., 0.)
    power: tuple[float, float] = (0., 0.)
    survey: bool = False
    wake_iters: int = 5


def axis(theta):
    rad = math.radians(theta)
    return np.array([math.sin(rad), 0., math.cos(rad)])


def hubs(model):
    return np.array(REVISED_HUBS if model.revision else BASE_HUBS)


def rotor_coefficients(thrust, power):
    return thrust / (RHO * (RPM / 60) ** 2 * D ** 4), power / (RHO * (RPM / 60) ** 3 * D ** 5)


def run(exe, arguments, workdir, log, timeout):
    with (workdir / log).open("wb") as output:
        completed = subprocess.run(
            [str(exe), *arguments], cwd=workdir, stdout=output, stderr=subprocess.STDOUT,
            timeout=timeout, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    if completed.returncode:
        raise RuntimeError(f"{exe.name} returned {completed.returncode}: {workdir / log}")


def generated_script(model, mask):
    prefix, original = SOURCE.read_text(encoding="utf-8").split("void main()", 1)
    geometry_source = original[original.index("void BuildModelAndRunVSPAERO"):]
    center = hubs(model)
    call_args = [
        *model.tilts, '"case.vsp3"', "true", model.mode, mask,
        str(model.revision).lower(), model.strake_x, model.tail_span,
        center[0, 0], center[0, 2], center[1, 0], center[1, 2], model.mesh,
    ]
    main = """void main()
{
    BuildTandem( %s );
    while ( GetNumTotalErrors() > 0 )
    {
        ErrorObj err = PopLastError();
        Print( "VSP ERROR: " + err.GetErrorString() );
    }
}
""" % ", ".join(map(str, call_args))
    return prefix + main + geometry_source


def generate_model(model, mask, folder, vsp):
    (folder / "case.vspscript").write_text(generated_script(model, mask), encoding="utf-8")
    run(vsp / "vspscript.exe", ["-script", "case.vspscript"], folder, "vspscript.log", 90)
    log = (folder / "vspscript.log").read_text(errors="replace")
    key = (folder / "case.vkey").read_text(errors="replace") if (folder / "case.vkey").exists() else ""
    tags = [line.split(",") for line in key.splitlines() if "LiftingBody_Fuselage" in line]
    model_files = ("case.vsp3", "case.vspgeom")
    if "VSP ERROR:" in log or not tags or any(tag[5] != "1" for tag in tags):
        raise RuntimeError(f"Thick fuselage export failed: {folder / 'vspscript.log'}")
    if not all((folder / name).stat().st_size for name in model_files):
        raise RuntimeError(f"Incomplete geometry: {folder}")
    # OpenVSP writes materialized rotor transforms to the VSP3 model.
    verify_model_rotors(model, mask, folder / "case.vsp3")


def verify_model_rotors(model, mask, path):
    from xml.etree import ElementTree as ET
    xml = ET.parse(path)
    models = {}
    for element in xml.iter("Geom"):
        name = element.find("./ParmContainer/Name")
        if name is not None:
            models[name.text] = element
    for index, side in enumerate(("Front", "Rear")):
        name = f"{side}_Rotor_Disk"
        if not mask & (1 << index):
            if name in models:
                raise ValueError(f"Unexpected rotor in {path}: {name}")
            continue
        element = models[name]
        for key, expected in (
            ("X_Rel_Location", hubs(model)[index, 0]),
            ("Z_Rel_Location", hubs(model)[index, 2]),
            ("Y_Rel_Rotation", -90 + model.tilts[index]),
        ):
            param = element.find(f"./ParmContainer/XForm/{key}")
            if param is None or not math.isclose(float(param.attrib["Value"]), expected, abs_tol=1e-7):
                raise ValueError(f"Unexpected {key} in {path}: {name}")


def survey_points(model):
    rear = hubs(model)[1]
    n = axis(model.tilts[1])
    b = np.array([n[2], 0., -n[0]])
    return np.array([
        rear + .025 * n + radius * (b * math.cos(phi) + np.array([0., math.sin(phi), 0.]))
        for radius in (.20, .37, .46) for phi in np.linspace(0, 2 * np.pi, 8, endpoint=False)
    ])


def record_lines(case):
    centers = hubs(case.model)
    rotors = [(i, t, case.power[i]) for i, t in enumerate(case.thrust) if t > 0.]
    points = survey_points(case.model) if case.survey else []
    fields = dict(
        Sref=SREF, Cref=CREF, Bref=BREF, X_cg=CG[0], Y_cg=CG[1], Z_cg=CG[2],
        Mach=case.speed / SOUND, AoA=", ".join(map(str, case.alpha)), Beta=0,
        ReCref=RHO * case.speed * CREF / MU, Vinf=case.speed, Vref=case.speed,
        Mref=case.speed / SOUND, Rho=RHO,
    )
    lines = [f"{name} = {value}" for name, value in fields.items()]
    lines.extend(SETUP.splitlines())
    lines.extend((f"NumWakeNodes = {8 * case.model.mesh}", f"WakeIters = {case.wake_iters}"))
    lines.append(f"NumberOfRotors = {len(rotors)}")
    for row, (idx, thrust, power) in enumerate(rotors, 1):
        ct, cp = rotor_coefficients(thrust, power)
        lines.extend([
            f"PropElement_{row}", str(row),
            " ".join(map(str, centers[idx])), " ".join(map(str, -axis(case.model.tilts[idx]))),
            str(D / 2), ".04", str(-RPM if idx == 0 else RPM), str(ct), str(cp),
        ])
    lines.append(f"NumberofSurveyPoints = {len(points)}")
    lines.extend(f"{j} " + " ".join(map(str, point)) for j, point in enumerate(points, 1))
    lines.extend(("QuadTreeBufferLevels = 0", "NumberOfQuadTrees = 0", "NumberOfInlets = 0",
                  "NumberOfNozzles = 0", "VSP_StabilityType = 0"))
    return lines


def validate_deck(path, case):
    lines = path.read_text().splitlines()
    head = dict(line.split(" = ", 1) for line in lines if " = " in line)
    assert all(math.isclose(float(head[k]), v) for k, v in
               dict(Rho=RHO, Vinf=case.speed, Vref=case.speed, Mach=case.speed/SOUND,
                    X_cg=CG[0], Z_cg=CG[2], Sref=SREF).items())
    assert tuple(map(float, head["AoA"].split(","))) == case.alpha
    assert lines == record_lines(case), f"Current solver inputs differ from {path}"
    fixed = np.asarray([i for i, thrust in enumerate(case.thrust) if thrust > 0], dtype=int)
    starts = [start for start, line in enumerate(lines) if re.fullmatch(r"PropElement_\d+", line)]
    assert len(starts) == len(fixed) == int(head["NumberOfRotors"])
    for start, idx in zip(starts, fixed):
        np.testing.assert_allclose(list(map(float, lines[start + 2].split())), hubs(case.model)[idx])
        np.testing.assert_allclose(list(map(float, lines[start + 3].split())), -axis(case.model.tilts[idx]))
        ct, cp = rotor_coefficients(case.thrust[idx], case.power[idx])
        expected = [D / 2, .04, -RPM if idx == 0 else RPM, ct, cp]
        np.testing.assert_allclose(list(map(float, lines[start + 4:start + 9])), expected)


def read_polar(path, case):
    lines = path.read_text().splitlines()
    col_line = next(i for i, text in enumerate(lines) if "CLtot" in text.split() and "AoA" in text.split())
    keys = lines[col_line].split()
    rows = [dict(zip(keys, map(float, line.split()), strict=True))
            for line in lines[col_line + 1:] if line.strip()]
    if len(rows) != len(case.alpha):
        raise ValueError(f"Expected {len(case.alpha)} angles in {path}, found {len(rows)}")
    for expected, row in zip(case.alpha, rows):
        if abs(row["AoA"] - expected) > 1e-5 or not np.isfinite([row[key] for key in ("CLtot", "CDtot", "CMytot", "CStot", "CFxtot", "CFztot")]).all():
            raise ValueError(f"Unexpected/incomplete polar data: {path} at {expected} deg")
    return rows


def read_case_outputs(folder, case):
    recorded = json.loads((folder / "case.json").read_text())
    if recorded["case"] != json.loads(json.dumps(asdict(case))):
        raise ValueError(f"Case specification changed: {folder}")
    mask = sum(1 << i for i, thrust in enumerate(case.thrust) if thrust > 0.)
    prepared = (folder / "case.vspscript").read_text(encoding="utf-8")
    if case.model.tail_span == .14:
        # For legacy decks the station evaluated to the same literal at .14 only.
        prepared = prepared.replace('SetParmVal( fuse_id, "XLocPercent", "XSec_1", tail_span );',
                                    'SetParmVal( fuse_id, "XLocPercent", "XSec_1", 0.14 );')
    if prepared != generated_script(case.model, mask):
        raise ValueError(f"OpenVSP geometry source changed: {folder}")
    validate_deck(folder / "case.vspaero", case)
    verify_model_rotors(case.model, mask, folder / "case.vsp3")
    return read_polar(folder / "case.polar", case)


def solve_case(case, out, vsp):
    folder = out / "raw" / case.group / case.name
    folder.mkdir(exist_ok=True, parents=True)
    signature = dict(case=asdict(case), geometry_hash=hashlib.sha256(SOURCE.read_bytes()).hexdigest(),
                     driver_hash=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(), solver="7.2.2")
    signature_text = json.dumps(signature, indent=2) + "\n"
    manifest = folder / "case.json"
    deck = folder / "case.vspaero"
    if manifest.exists() and deck.exists():
        try:
            return read_case_outputs(folder, case)
        except (ValueError, OSError, StopIteration, KeyError, AssertionError):
            pass
    manifest.unlink(missing_ok=True)
    for suffix in (".polar", ".history", ".adb", ".svy"):
        (folder / ("case" + suffix)).unlink(missing_ok=True)
    mask = sum(1 << i for i, thrust in enumerate(case.thrust) if thrust > 0.)
    generate_model(case.model, mask, folder, vsp)
    deck.write_text("\n".join(record_lines(case)) + "\n", encoding="ascii")
    validate_deck(deck, case)
    run(vsp / "vspaero.exe", ["-omp", "4", "case"], folder, "vspaero.log", 360)
    rows = read_polar(folder / "case.polar", case)
    (folder / "case.csv").write_text(
        ",".join(rows[0]) + "\n" + "\n".join(",".join(map(str, row.values())) for row in rows) + "\n"
    )
    manifest.write_text(signature_text, encoding="utf-8")
    return rows


def run_cases(cases, out, vsp, jobs):
    failures = []
    def launch(case):
        try:
            result = solve_case(case, out, vsp)
            print(case.group, case.name, len(result), flush=True)
            return case, result, None
        except (OSError, RuntimeError, ValueError, KeyError, StopIteration, AssertionError, subprocess.TimeoutExpired) as error:
            print(case.group, case.name, "FAILED", error, flush=True)
            return case, None, str(error)
    with ThreadPoolExecutor(max_workers=jobs) as pool:
        outcomes = list(pool.map(launch, cases))
    results = {}
    for case, result, error in outcomes:
        if error is not None:
            failures.append(dict(group=case.group, case=case.name, error=error))
        else:
            results[case] = result
    return results, failures


def save_csv(path, rows, columns=None):
    columns = columns or (list(rows[0]) if rows else [])
    with path.open("w", newline="", encoding="utf-8") as stream:
        writer = csv.DictWriter(stream, fieldnames=columns)
        writer.writeheader()
        writer.writerows(rows)


def output_dirs(out):
    for directory in ("raw", "data", "figures"):
        (out / directory).mkdir(parents=True, exist_ok=True)


def mandatory_cases():
    for revision, mode, speed in product((False, True), range(3), (12, 16, 20, 25)):
        label = "revision" if revision else "original"
        yield Case(f"{label}_m{mode}_v{speed}", "01_polar", Model(mode, revision), speed, POLAR_ANGLES)
    for model_index, tilts in enumerate((*ANGLES, (0, 0)), 1):
        alpha = tuple(range(0, 9, 2)) if tilts != (0, 0) else tuple(range(-18, 1, 3))
        for speed in FLIGHT_SPEEDS:
            for on in (True, False):
                yield Case(f"m{model_index:02}_v{speed}_{'both' if on else 'rear'}", "02_cruise",
                           Model(revision=tilts != (0, 0), tilts=tilts), speed, alpha,
                           (NOMINAL_T if on else 0., NOMINAL_T),
                           (NOMINAL_P if on else 0., NOMINAL_P), True)
    for side in range(2):
        thrust = tuple(28. if i == side else 0. for i in range(2))
        power = tuple(NOMINAL_P * (t / NOMINAL_T) ** 1.5 for t in thrust)
        for speed in (5, 10, 15):
            tilts = tuple(90. if i == side else 0. for i in range(2))
            yield Case(f"o{side}_v{speed}_plus90", "04_oei", Model(revision=False, tilts=tilts),
                       speed, (-90.,), thrust, power)
    yield Case("one_front", "00_disk_check", Model(mode=0, tilts=(-35, 0)), 20.,
               (0.,), (NOMINAL_T, 0.), (NOMINAL_P, 0.))


def mid_cruise_survey(case):
    return replace(case, name=case.name + "_alpha4", group="02_survey_alpha4", alpha=(4.,))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--vsp-dir", type=Path, default=Path(os.getenv("OPENVSP_DIR", VSP_DEFAULT)))
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--phase", choices=("smoke", "survey", "raw", "all", "report"), default="all")
    args = parser.parse_args()
    out = args.out.resolve()
    output_dirs(out)
    cases = list(mandatory_cases())
    if args.phase == "survey":
        surveys = [mid_cruise_survey(case) for case in cases if case.group == "02_cruise"
                   and case.speed == 20 and 4. in case.alpha]
        _, failures = run_cases(surveys, out, args.vsp_dir, args.jobs)
        save_csv(out / "data" / "survey_alpha4_failures.csv", failures, ["group", "case", "error"])
        return 1 if failures else 0
    if args.phase == "smoke":
        cases = [replace(cases[0], alpha=(0.,)), replace(cases[-1], survey=True)]
    if args.phase in ("raw", "all", "smoke"):
        results, failures = run_cases(cases, out, args.vsp_dir, args.jobs)
        save_csv(out / "data" / "solver_failures.csv", failures, ["group", "case", "error"])
        if args.phase in ("raw", "smoke"):
            return 1 if failures else 0
    else:
        results = {}
        failures = []
        for case in cases:
            folder = out / "raw" / case.group / case.name
            if (folder / "case.json").exists():
                try:
                    results[case] = read_case_outputs(folder, case)
                except (OSError, ValueError, KeyError, StopIteration, AssertionError) as error:
                    failures.append(dict(group=case.group, case=case.name, error=str(error)))
            else:
                failures.append(dict(group=case.group, case=case.name, error="no successful solve"))
    from tilt_sweep_results import report
    report(results, failures, out, args.vsp_dir, args.jobs)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.modules.setdefault("run_tilt_sweeps", sys.modules[__name__])
    raise SystemExit(main())
