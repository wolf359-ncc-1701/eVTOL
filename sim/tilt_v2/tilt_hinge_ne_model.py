"""Five-coordinate, periodic Newton–Euler model of two swashplateless hinge layouts."""

import argparse
import csv
from dataclasses import asdict, dataclass, replace
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib import font_manager
import numpy as np
from scipy.optimize import root


DEFAULT_OUT = Path(__file__).resolve().parents[3] / "outputs" / "tilt_v2"
EZ = np.array([0.0, 0.0, 1.0])
MINUS_Y = np.array([0.0, -1.0, 0.0])
DESIGNS = ("original", "decoupled")
ETA_GRID = np.linspace(0, 0.12, 13)


@dataclass(frozen=True)
class Rotor:
    radius_m: float
    chord_m: float
    omega_rad_s: float
    blade_mass_kg: float
    hub_mass_kg: float
    flap_inertia_kg_m2: float
    root_fraction: float
    collective_deg: float
    twist_deg: float
    rho_kg_m3: float
    lift_slope_rad_inv: float
    cd0: float
    motor_kt_nm_a: float
    motor_ke_v_rad_s: float
    resistance_ohm: float
    motor_c_nm_s_rad: float
    motor_k_nm_rad: float
    fixed_motor_q_nm: float | None
    bus_v: float | None
    catalog_motor_peak_a: float | None = None
    hinge_delta_deg: float = 45.0
    original_flap_damping: float = 0.32
    original_lag_damping: float = 0.23
    bearing_lag_damping_multiplier: float = 0.50

    @property
    def root_m(self):
        return self.radius_m * self.root_fraction

    @property
    def span_m(self):
        return self.radius_m - self.root_m

    @property
    def hub_inertia(self):
        return self.hub_mass_kg * (2 * self.root_m) ** 2 / 12

    @property
    def solidity(self):
        return 2 * self.chord_m / (np.pi * self.radius_m)


YANG = Rotor(.159, .0193, 200, .0054, .0105, 3.9e-5, .076, 9.0, 0.0, 1.2, 5.73,
             .016, .00954, .00954, .305, .0012, .00094, .0141, None)
B0_MASS = YANG.blade_mass_kg * (.51 * (1 - YANG.root_fraction) * .0462) / (
    YANG.span_m * YANG.chord_m
)
B0_KT = .96 * 4.5 * 60 / (2 * np.pi * 570)
B0_KE = 4.5 * 60 / (2 * np.pi * 570)
B0_C = B0_KT * B0_KE / .053
B0 = Rotor(.51, .0462, 172.6, B0_MASS, .060,
           B0_MASS * (.51 * (1 - YANG.root_fraction)) ** 2 / 3, YANG.root_fraction,
           6.295606374740601, -5.0, 1.225, 5.73, .011, B0_KT, B0_KE, .053,
           B0_C, B0_C * YANG.motor_k_nm_rad / YANG.motor_c_nm_s_rad, None, 22.92, 53.0)


def yang_angles(delta, flap, lag):
    """Eq. (7), (8), (9), respectively. Delta is signed for the two blades."""
    a = delta + flap
    flap_angle = np.arctan2(
        np.sin(a) * np.cos(delta) * np.cos(lag) - np.cos(a) * np.sin(delta),
        np.sin(a) * np.sin(delta) + np.cos(a) * np.cos(delta) * np.cos(lag),
    )
    lag_angle = np.arctan2(
        np.cos(delta) * np.sin(lag),
        np.sin(a) * np.sin(delta) + np.cos(a) * np.cos(delta) * np.cos(lag),
    )
    pitch_angle = np.arctan2(-np.sin(a) * np.sin(lag), np.cos(lag))
    return np.stack(np.broadcast_arrays(flap_angle, lag_angle, pitch_angle), axis=-1)


def motor_torque(angle_error, speed_error, voltage, q0, kt, resistance, cm, km):
    """Yang Eq. (26) in perturbation coordinates about the base rotation."""
    return -cm * speed_error - km * angle_error + q0 + kt * voltage / resistance


def ry(angle):
    c, s = np.cos(angle), np.sin(angle)
    z = np.zeros_like(c)
    one = np.ones_like(c)
    return np.stack((c, z, s, z, one, z, -s, z, c), axis=-1).reshape(c.shape + (3, 3))


def rz(angle):
    c, s = np.cos(angle), np.sin(angle)
    z = np.zeros_like(c)
    one = np.ones_like(c)
    return np.stack((c, -s, z, s, c, z, z, z, one), axis=-1).reshape(c.shape + (3, 3))


def col_multiply(matrix, vector):
    return (matrix @ np.asarray(vector)[..., None])[..., 0]


def append_joint(omega, bias_acceleration, axis, joint_speed):
    delta_omega = axis * joint_speed[:, None]
    return omega + delta_omega, bias_acceleration + np.cross(omega, delta_omega)


class Dynamics:
    def __init__(self, rotor, design, radial_points=18):
        self.rotor = rotor
        self.design = design
        self.delta = np.deg2rad(rotor.hinge_delta_deg)
        stations, weights = np.polynomial.legendre.leggauss(radial_points)
        self.fraction = (stations + 1) / 2
        self.stations_m = self.fraction * rotor.span_m
        self.weights_m = weights * rotor.span_m / 2
        rotor_station = (rotor.root_m + self.stations_m) / rotor.radius_m
        self.base_pitch = np.deg2rad(rotor.collective_deg + rotor.twist_deg * (rotor_station - .75))
        self.bearing_shift = min(.50 * rotor.root_m, .01 * rotor.radius_m)
        cg = rotor.span_m / 2
        transverse_inertia = rotor.flap_inertia_kg_m2 - rotor.blade_mass_kg * cg**2
        chord_inertia = rotor.blade_mass_kg * rotor.chord_m**2 / 12
        self.inertia = np.array([chord_inertia, transverse_inertia,
                                 transverse_inertia + chord_inertia])
        self.flap_c = rotor.flap_inertia_kg_m2 * rotor.omega_rad_s * rotor.original_flap_damping
        damper = 1 if design == "original" else rotor.bearing_lag_damping_multiplier
        self.lag_c = (rotor.flap_inertia_kg_m2 * rotor.omega_rad_s * rotor.original_lag_damping
                      * np.cos(self.delta) ** 2 * damper)
        self.q0 = rotor.fixed_motor_q_nm
        if self.q0 is None:
            guess = np.zeros(4)

            def equilibrium(hinges):
                q = np.r_[0, hinges][None, :]
                zeros = np.zeros_like(q)
                load, aero, _, _ = self.evaluate(q, zeros, zeros)
                return (load - aero)[0, 1:]

            solved = root(equilibrium, guess)
            if not solved.success:
                raise RuntimeError(f"Unable to find the steady AOA and coning state: {solved.message}")
            q = np.r_[0, solved.x][None, :]
            zeros = np.zeros_like(q)
            load, aero, _, _ = self.evaluate(q, zeros, zeros)
            self.q0 = float((load - aero)[0, 0])
            self.initial_q = q[0]
        else:
            self.initial_q = np.zeros(5)

    def aero_load(self, rotation, blade_origin, blade_origin_v, omega, pitch):
        rotor = self.rotor
        span_direction = rotation[:, :, 0]
        radius = span_direction[:, None, :] * self.stations_m[None, :, None]
        position = blade_origin[:, None, :] + radius
        velocity = blade_origin_v[:, None, :] + np.cross(omega[:, None, :], radius)
        tangent = np.cross(EZ, span_direction)
        tangent /= np.linalg.norm(tangent, axis=-1)[:, None]
        up = np.cross(span_direction, tangent)
        v_tan = np.einsum("ni,nri->nr", tangent, velocity)
        v_up = np.einsum("ni,nri->nr", up, velocity)
        total_pitch = self.base_pitch[None, :] + pitch[:, None]
        # Eq. (16), positive induced speed down through the disc. The
        # momentum closure is set to zero for a nonpositive local pitch.
        a_sigma = rotor.lift_slope_rad_inv * rotor.solidity
        induction = rotor.omega_rad_s * rotor.radius_m * a_sigma / 16 * (
            np.sqrt(1 + 32 * np.maximum(total_pitch, 0) * self.fraction / a_sigma) - 1
        )
        induced_vertical = v_up + induction
        inflow = np.arctan2(induced_vertical, v_tan)
        incidence = total_pitch - inflow
        lift_coef = np.clip(rotor.lift_slope_rad_inv * incidence, -1.2, 1.2)
        drag_coef = rotor.cd0 + 0.45 * incidence**2
        pressure = .5 * rotor.rho_kg_m3 * rotor.chord_m * (
            v_tan**2 + induced_vertical**2
        ) * self.weights_m[None, :]
        lift = pressure * lift_coef
        drag = pressure * drag_coef
        force_up = np.cos(inflow) * lift - np.sin(inflow) * drag
        force_tan = -np.sin(inflow) * lift - np.cos(inflow) * drag
        force = up[:, None, :] * force_up[:, :, None] + tangent[:, None, :] * force_tan[:, :, None]
        return position, force

    def blade_load(self, q, speed, acceleration, side):
        rotor = self.rotor
        n = len(q)
        d = self.delta * side
        spin_axis = np.broadcast_to(EZ, (n, 3))
        blade_origin = np.zeros((n, 3))
        blade_origin[:, 0] = rotor.root_m
        spin_w = spin_axis * speed[:, 0, None]
        angular_bias = np.zeros_like(spin_w)
        lag, flap = q[:, 2], q[:, 1]

        if self.design == "original":
            flap_axis = np.broadcast_to(MINUS_Y, (n, 3))
            flap_origin = lag_origin = blade_origin
            lag_to_hub = ry(-d - flap)
            lag_axis = lag_to_hub[:, :, 2]
            rotation = lag_to_hub @ rz(lag) @ ry(d)
            omega, angular_bias = append_joint(spin_w, angular_bias, flap_axis, speed[:, 1])
            omega, angular_bias = append_joint(omega, angular_bias, lag_axis, speed[:, 2])
            position_bias = np.cross(spin_w, np.cross(spin_w, blade_origin))
            origin_v = np.cross(spin_w, blade_origin)
            motion = yang_angles(d, flap, lag)
        else:
            lag_origin = blade_origin.copy()
            lag_origin[:, 0] -= self.bearing_shift
            pre_flap = ry(-d) @ rz(lag) @ ry(d)
            lag_axis = np.broadcast_to(ry(-d)[:, 2], (n, 3))
            flap_axis = -pre_flap[:, :, 1]
            shift = self.bearing_shift * pre_flap[:, :, 0]
            flap_origin = lag_origin + shift
            omega, angular_bias = append_joint(spin_w, angular_bias, lag_axis, speed[:, 2])
            position_bias = (np.cross(spin_w, np.cross(spin_w, lag_origin))
                             + np.cross(angular_bias, shift) + np.cross(omega, np.cross(omega, shift)))
            origin_v = np.cross(spin_w, lag_origin) + np.cross(omega, shift)
            omega, angular_bias = append_joint(omega, angular_bias, flap_axis, speed[:, 1])
            blade_origin = flap_origin
            rotation = pre_flap @ ry(-flap)
            span = rotation[:, :, 0]
            pitch = np.arctan2(pre_flap[:, 2, 1], pre_flap[:, 1, 1])
            motion = np.stack((np.arctan2(span[:, 2], span[:, 0]),
                               np.arctan2(span[:, 1], span[:, 0]), pitch), axis=-1)

        com = (rotor.span_m / 2) * rotation[:, :, 0]
        com_position = blade_origin + com
        axes = np.stack((spin_axis, flap_axis, lag_axis), axis=1)
        origins = np.stack((np.zeros_like(lag_origin), flap_origin, lag_origin), axis=1)
        arms = com_position[:, None, :] - origins
        jac_linear = np.cross(axes, arms)
        com_bias = position_bias + np.cross(angular_bias, com) + np.cross(omega, np.cross(omega, com))
        angular_accel = angular_bias + np.einsum("nki,nk->ni", axes, acceleration)
        com_accel = com_bias + np.einsum("nki,nk->ni", jac_linear, acceleration)
        com_accel += 9.80665 * EZ  # Eq. (12) gravity initialization
        inertia_world = (rotation * self.inertia[None, None, :]) @ rotation.transpose(0, 2, 1)
        inertia_moment = col_multiply(inertia_world, angular_accel) + np.cross(
            omega, col_multiply(inertia_world, omega)
        )
        # Inward recursion: project the body's force and moment about each
        # upstream pivot. This is the Jacobian-transpose form of Eqs. (31)–(36).
        inertia_load = (rotor.blade_mass_kg * np.einsum("nki,ni->nk", jac_linear, com_accel)
                        + np.einsum("nki,ni->nk", axes, inertia_moment))
        position, force = self.aero_load(rotation, blade_origin, origin_v, omega, motion[:, 2])
        aero_moment = np.sum(
            np.cross(position[:, None, :, :] - origins[:, :, None, :], force[:, None, :, :]), axis=2
        )
        aero = np.einsum("nki,nki->nk", axes, aero_moment)
        return inertia_load, aero, motion, force[:, :, 2].sum(axis=1)

    def evaluate(self, q, qd, qdd):
        speed = qd.copy()
        speed[:, 0] += self.rotor.omega_rad_s
        load = np.zeros_like(q)
        aero = np.zeros_like(q)
        load[:, 0] = self.rotor.hub_inertia * qdd[:, 0]
        motions = []
        thrust = np.zeros(q.shape[0])
        for indices, side in (([0, 1, 2], 1), ([0, 3, 4], -1)):
            loads, blade_aero, motion, blade_thrust = self.blade_load(
                q[:, indices], speed[:, indices], qdd[:, indices], side
            )
            load[:, indices] += loads
            aero[:, indices] += blade_aero
            motions.append(motion)
            thrust += blade_thrust
        return load, aero, np.stack(motions, axis=1), thrust

    def residual(self, q, qd, qdd, voltage):
        load, aero, _, _ = self.evaluate(q, qd, qdd)
        return load - self.applied(q, qd, voltage, aero)

    def applied(self, q, qd, voltage, aero):
        rotor = self.rotor
        applied = aero.copy()
        applied[:, 0] += motor_torque(q[:, 0], qd[:, 0], voltage, self.q0, rotor.motor_kt_nm_a,
                                     rotor.resistance_ohm, rotor.motor_c_nm_s_rad, rotor.motor_k_nm_rad)
        applied[:, (1, 3)] -= self.flap_c * qd[:, (1, 3)]
        applied[:, (2, 4)] -= self.lag_c * qd[:, (2, 4)]
        return applied

    def eq38_acceleration(self, q, qd, voltage):
        """Use NE basis accelerations to assemble M and solve Eq. (38)."""
        zero = np.zeros_like(q)
        bias, aero, _, _ = self.evaluate(q, qd, zero)
        mass = np.empty((len(q), 5, 5))
        for component in range(5):
            basis = zero.copy()
            basis[:, component] = 1
            load, _, _, _ = self.evaluate(q, qd, basis)
            mass[:, :, component] = load - bias
        rhs = self.applied(q, qd, voltage, aero) - bias
        return np.linalg.solve(mass, rhs[:, :, None])[:, :, 0]


def harmonic_matrices(phase, order, omega):
    modes = np.arange(1, order + 1)
    angles = phase[:, None] * modes
    cos = np.cos(angles)
    sin = np.sin(angles)
    angular_frequency = omega * modes
    basis = np.column_stack((np.ones(len(phase)), cos, sin))
    first = np.column_stack((np.zeros(len(phase)), -sin * angular_frequency, cos * angular_frequency))
    second = np.column_stack((np.zeros(len(phase)), -cos * angular_frequency**2,
                             -sin * angular_frequency**2))
    return basis, first, second


def sample_period(coefficients, phase, omega):
    basis, first, second = harmonic_matrices(phase, (len(coefficients) - 1) // 2, omega)
    return basis @ coefficients, first @ coefficients, second @ coefficients


def harmonic_amplitude(values, order=1):
    spectrum = np.fft.rfft(values, axis=0)
    return 2 * abs(spectrum[order]) / len(values)


def periodic_solution(model, eta, initial=None, order=5, samples=64):
    """Solve Eq. (38) in periodic form, with 1/rev speed amplitude as constraint.

    Spectral Galerkin projection avoids integrating an arbitrary multi-revolution
    startup transient. Time origin absorbs the mean motor phase error, so the
    excitation still follows the physical rotating shaft. Stability is not implied.
    """
    rotor = model.rotor
    phase = 2 * np.pi * np.arange(samples) / samples
    maps = harmonic_matrices(phase, order, rotor.omega_rad_s)
    basis = maps[0]
    normalize = np.r_[1, np.full(2 * order, 2)] / samples
    reference = rotor.flap_inertia_kg_m2 * rotor.omega_rad_s**2
    coefficient_shape = (2 * order + 1, 5)
    if initial is None:
        coefficients = np.zeros(coefficient_shape)
        coefficients[0] = model.initial_q
        coefficients[order + 1, 0] = eta
        initial = np.r_[coefficients.ravel(), reference * eta]

    def residual(inputs):
        coefficients = inputs[:-1].reshape(coefficient_shape)
        q, qd, qdd = [mapping @ coefficients for mapping in maps]
        shaft_phase = phase + q[:, 0] - coefficients[0, 0]
        voltage = inputs[-1] * rotor.resistance_ohm / rotor.motor_kt_nm_a
        torque_residual = model.residual(q, qd, qdd, voltage * np.cos(shaft_phase))
        projected = (basis.T @ torque_residual) * normalize[:, None] / reference
        mod_error = np.hypot(coefficients[1, 0], coefficients[order + 1, 0]) - eta
        return np.r_[projected.ravel(), mod_error]

    if eta == 0:
        def steady_residual(q):
            zeros = np.zeros((1, 5))
            return model.residual(q[None, :], zeros, zeros, 0)[0] / reference

        steady = root(steady_residual, model.initial_q, tol=1e-10)
        if np.max(np.abs(steady_residual(steady.x))) > 1e-9:
            raise RuntimeError(f"Steady solution failed for {model.design}: {steady.message}")
        coefficients = np.zeros(coefficient_shape)
        coefficients[0] = steady.x
        return np.r_[coefficients.ravel(), 0.]

    solved = root(residual, initial, tol=1e-10)
    error = np.max(np.abs(residual(solved.x)))
    if error > 1e-8:
        raise RuntimeError(f"Periodic solve at eta={eta} failed for {model.design}, residual={error:.3g}")
    return solved.x


def summarize_period(model, eta, solution, samples=256):
    rotor = model.rotor
    coefficients = solution[:-1].reshape((-1, 5))
    phase = 2 * np.pi * np.arange(samples) / samples
    q, qd, qdd = sample_period(coefficients, phase, rotor.omega_rad_s)
    shaft_phase = phase + q[:, 0] - coefficients[0, 0]
    voltage_amplitude = float(solution[-1] * rotor.resistance_ohm / rotor.motor_kt_nm_a)
    voltage = voltage_amplitude * np.cos(shaft_phase)
    motor = motor_torque(q[:, 0], qd[:, 0], voltage, model.q0, rotor.motor_kt_nm_a,
                         rotor.resistance_ohm, rotor.motor_c_nm_s_rad, rotor.motor_k_nm_rad)
    load, aero, motions, thrust = model.evaluate(q, qd, qdd)
    scaled_residual = (load - model.applied(q, qd, voltage, aero)) / (
        rotor.flap_inertia_kg_m2 * rotor.omega_rad_s**2
    )
    q_bias = float(np.mean(motor))
    bias_voltage = rotor.motor_ke_v_rad_s * rotor.omega_rad_s + rotor.resistance_ohm * (
        q_bias / rotor.motor_kt_nm_a
    )
    headroom = min(bias_voltage, rotor.bus_v - bias_voltage) if rotor.bus_v else None
    current_a = motor / rotor.motor_kt_nm_a
    peak_current_a = float(np.max(np.abs(current_a)))
    current_pass = (bool(peak_current_a <= rotor.catalog_motor_peak_a)
                    if rotor.catalog_motor_peak_a is not None else None)
    voltage_pass = bool(abs(voltage_amplitude) <= headroom) if headroom is not None else None
    # Measurements use physical blade azimuth, not the uniformly rotating reference.
    # Periodic interpolation resamples nonuniform shaft-azimuth histories.
    def at_azimuth(array):
        return np.interp(phase, shaft_phase, array, period=2 * np.pi)

    deg = np.rad2deg(motions)
    waveform = {
        "shaft_phase_deg": np.rad2deg(phase), "speed_rad_s": at_azimuth(qd[:, 0] + rotor.omega_rad_s),
        "motor_torque_nm": at_azimuth(motor), "aero_torque_nm": at_azimuth(-aero[:, 0]),
    }
    for blade_index, blade in enumerate(("positive", "negative")):
        for motion_index, motion in enumerate(("flap", "lag", "pitch")):
            waveform[f"{blade}_{motion}_deg"] = at_azimuth(deg[:, blade_index, motion_index])
    row = {
        "design": model.design, "eta_target": eta,
        "eta_achieved_time_1rev": float(harmonic_amplitude(qd[:, 0]) / rotor.omega_rad_s),
        "eta_half_peak_to_peak": float(np.ptp(qd[:, 0]) / (2 * rotor.omega_rad_s)),
        "voltage_amplitude_v": abs(voltage_amplitude),
        "average_motor_torque_nm": q_bias, "average_thrust_n": float(np.mean(thrust)),
        "rotor_side_motor_torque_ripple_rms_nm": float(np.std(motor)),
        "rotor_side_motor_torque_ripple_half_pp_nm": float(np.ptp(motor) / 2),
        "rotor_side_motor_torque_1rev_nm": float(harmonic_amplitude(waveform["motor_torque_nm"])),
        "rotor_side_motor_torque_2rev_nm": float(harmonic_amplitude(waveform["motor_torque_nm"], 2)),
        "aero_torque_ripple_rms_nm": float(np.std(aero[:, 0])),
        "scaled_dynamics_residual_rms": float(np.sqrt(np.mean(scaled_residual**2))),
        "model_bias_voltage_v": float(bias_voltage) if headroom is not None else None,
        "model_modulation_voltage_headroom_v": float(headroom) if headroom is not None else None,
        "electrical_sine_headroom_pass": voltage_pass,
        "model_peak_equivalent_current_a": peak_current_a,
        "electrical_catalog_peak_current_pass": current_pass,
        "electrical_screen_pass": (voltage_pass and current_pass) if current_pass is not None else None,
        "negative_motor_torque_time_fraction": float(np.mean(motor < 0)),
    }
    for blade in ("positive", "negative"):
        for motion in ("flap", "lag", "pitch"):
            key = f"{blade}_{motion}"
            values = waveform[f"{key}_deg"]
            row[f"{key}_deg_1rev"] = float(harmonic_amplitude(values))
            row[f"{key}_deg_half_pp"] = float(np.ptp(values) / 2)
            row[f"{key}_mean_deg"] = float(np.mean(values))
    for motion in ("flap", "lag", "pitch"):
        row[f"mean_{motion}_deg_1rev"] = (
            row[f"positive_{motion}_deg_1rev"] + row[f"negative_{motion}_deg_1rev"]
        ) / 2
    row["flap_amplitude_gap_deg_1rev"] = abs(
        row["positive_flap_deg_1rev"] - row["negative_flap_deg_1rev"]
    )
    both_flap = waveform["positive_flap_deg"] + waveform["negative_flap_deg"]
    row["flap_common_motion_deg_1rev"] = float(harmonic_amplitude(both_flap) / 2)
    return row, waveform


def sweep(model, targets):
    solution = None
    previous_eta = 0
    results = []
    waveforms = {}
    for eta in targets:
        if solution is not None:
            seed = solution.copy()
            if previous_eta > 0:
                seed[-1] *= eta / previous_eta
                seed[5:-1] *= eta / previous_eta
            else:
                seed[5 * 6] = eta
                seed[-1] = model.rotor.flap_inertia_kg_m2 * model.rotor.omega_rad_s**2 * eta
        else:
            seed = None
        solution = periodic_solution(model, float(eta), seed)
        row, waveform = summarize_period(model, float(eta), solution)
        results.append(row)
        waveforms[float(eta)] = waveform
        previous_eta = eta
    return results, waveforms, solution


def write_csv(path, rows):
    with path.open("w", encoding="utf-8-sig", newline="") as file:
        writer = csv.DictWriter(file, fieldnames=rows[0].keys())
        writer.writeheader()
        writer.writerows(rows)


def draw_figure(path, blocks, waves):
    windows_font = Path("C:/Windows/Fonts/msyh.ttc")
    if windows_font.exists():
        font_manager.fontManager.addfont(str(windows_font))
        plt.rcParams["font.family"] = font_manager.FontProperties(fname=windows_font).get_name()
    plt.rcParams["axes.unicode_minus"] = False
    fig, axes = plt.subplots(2, 2, figsize=(12.2, 7.5), layout="constrained")
    fig.set_facecolor("#f7fafc")
    fig.suptitle("B0 斜铰动力学 · 同等 1/rev 转速调制", fontsize=18, fontweight="semibold", x=.03, ha="left")
    colors = ("#aa532b", "#146585")
    labels = ("原斜铰", "外移挥舞铰")
    panels = [
        (axes[0, 0], "周期变距幅值", "双桨平均 1/rev 振幅 (°)", "mean_pitch_deg_1rev"),
        (axes[0, 1], "正反桨挥舞幅值差", "1/rev 振幅之差 (°)", "flap_amplitude_gap_deg_1rev"),
        (axes[1, 0], "轴向电机扭矩脉动", "去均值扭矩 RMS (N·m)", "rotor_side_motor_torque_ripple_rms_nm"),
    ]
    for ax, title, ylabel, metric in panels:
        for rows, label, color in zip(blocks, labels, colors):
            x = np.array([row["eta_target"] for row in rows])
            y = np.array([row[metric] for row in rows])
            supply = np.array([row["electrical_screen_pass"] for row in rows])
            ax.plot(x, y, color=color, linestyle="--", linewidth=2)
            ax.plot(x[supply], y[supply], label=label, color=color, linewidth=2.2)
        ax.set(xlabel="转速调制因子 η", ylabel=ylabel, xlim=(0, 0.12))
        ax.set_title(title, loc="left", fontweight="semibold", pad=9)
        ax.legend(fontsize=8, loc="upper left", title="虚线超出电气筛查范围", title_fontsize=8)
    ax = axes[1, 1]
    for wave, label, color in zip(waves, labels, colors):
        plot_phase = wave["shaft_phase_deg"]
        ax.plot(plot_phase, wave["positive_pitch_deg"], label=f"{label} · 正桨", color=color, linewidth=1.7)
        ax.plot(plot_phase, wave["negative_pitch_deg"], label=f"{label} · 反桨", color=color,
                linewidth=1.7, linestyle="--")
    ax.set(xlabel="旋翼方位角 (°)",
           ylabel="几何变距增量 (°)", xlim=(0, 360), xticks=[0, 90, 180, 270, 360])
    ax.set_title("η = 0.10 · 方位角响应", loc="left", fontweight="semibold", pad=9)
    ax.legend(fontsize=8, ncol=2, loc="upper right")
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
    args = parser.parse_args()
    data = args.out / "data"
    figures = args.out / "figures"
    for directory in (data, figures):
        directory.mkdir(parents=True, exist_ok=True)

    blocks = []
    waveforms = []
    convergence = {}
    for design in DESIGNS:
        model = Dynamics(B0, design)
        rows, waves, highest = sweep(model, ETA_GRID)
        blocks.append(rows)
        waveforms.append(waves)
        coefficients = highest[:-1].reshape((-1, 5))
        padding = np.zeros((2, coefficients.shape[1]))
        refined_coefficients = np.vstack((coefficients[:6], padding, coefficients[6:], padding))
        refined_seed = np.r_[refined_coefficients.ravel(), highest[-1]]
        refined_model = Dynamics(B0, design, radial_points=32)
        refined_solution = periodic_solution(refined_model, .12, refined_seed, order=7, samples=96)
        refined, _ = summarize_period(refined_model, .12, refined_solution)
        convergence[design] = {
            metric: abs(rows[-1][metric] - refined[metric])
            for metric in ("mean_pitch_deg_1rev", "flap_amplitude_gap_deg_1rev",
                           "rotor_side_motor_torque_ripple_rms_nm")
        }

    yang_model = Dynamics(YANG, "original")
    yang_rows, _, _ = sweep(yang_model, [0.0, .024, .048, .072, .096, .1])
    benchmark = yang_rows[-2]
    model_lag = benchmark["mean_lag_deg_1rev"]
    sensitivity = []
    for damping in (0.35, 0.50, 0.75, 1.0):
        params = replace(B0, bearing_lag_damping_multiplier=damping)
        alternate, _, _ = sweep(Dynamics(params, "decoupled"), [0., .03, .06, .09, .12])
        sensitivity.append(dict(alternate[-1], bearing_lag_damping_multiplier=damping))
    write_csv(data / "tilt_hinge.csv", [row for block in blocks for row in block])
    write_csv(data / "tilt_hinge_yang_check.csv", yang_rows)
    write_csv(data / "tilt_hinge_bearing_sensitivity.csv", sensitivity)
    wave_output = [
        {"design": design, "eta_target": 0.10, **{key: float(values[i]) for key, values in wave[.1].items()}}
        for design, wave in zip(DESIGNS, waveforms) for i in range(len(wave[.1]["shaft_phase_deg"]))
    ]
    write_csv(data / "tilt_hinge_azimuth.csv", wave_output)

    summary = {
        "b0": {
            "inputs": asdict(B0), "eta_range": [0, .12], "eta_step": .01,
            "data_at_eta_0p10": {design: block[10] for design, block in zip(DESIGNS, blocks)},
            "data_at_eta_0p12": {design: block[-1] for design, block in zip(DESIGNS, blocks)},
            "largest_grid_eta_with_sine_voltage_headroom": {
                design: max(row["eta_target"] for row in block if row["electrical_sine_headroom_pass"])
                for design, block in zip(DESIGNS, blocks)
            },
            "largest_grid_eta_passing_voltage_and_catalog_peak_current_screen": {
                design: max(row["eta_target"] for row in block if row["electrical_screen_pass"])
                for design, block in zip(DESIGNS, blocks)
            },
            "numerical_refinement_delta_at_eta_0p12": convergence,
        },
        "yang_check": {
            "source": "Yang, Li and Duan, 2026, doi:10.13700/j.bh.1001-5965.2024.0230, Tables 2–3 and §3.2",
            "inputs": asdict(YANG), "eta": .096, "paper_experiment_lag_amplitude_deg": 7.4,
            "paper_yang_model_lag_amplitude_deg": 7.0, "paper_legacy_model_lag_amplitude_deg": 6.33,
            "this_model_mean_lag_amplitude_deg_1rev": model_lag,
            "this_model_mean_lag_amplitude_deg_half_pp": (
                benchmark["positive_lag_deg_half_pp"] + benchmark["negative_lag_deg_half_pp"]
            ) / 2,
            "this_model_signed_error_vs_paper_experiment_pct": 100 * (model_lag / 7.4 - 1),
            "case": benchmark,
        },
        "liang_reference": {
            "source": "Liang, Guo and Lyu, arXiv:2511.04251, §§III.C and V.C, Fig. 11",
            "reported_reduction_pct": 62.9, "reported_psd_decrease_db_per_hz": 6,
            "comparison": "Their relocated-flap-hinge assembly versus their no-flap-hinge SPLM "
                          "on their DART bench. Not applied to B0 rotor or used as a comparison to Yang.",
        },
        "model_notes": [
            "Five coordinates: shaft perturbation and independent two-angle blade branches. Eq. (38) "
            "is solved as a Newton–Euler generalized torque residual by periodic harmonic balance. "
            "Blade 3D inertia uses a chord/span rod approximation and hub spin uses a uniform bar.",
            "Eq. (7)–(9) are implemented with signed delta and atan2. Relocating the flap joint "
            "reorders the serial rotations so the lag-pitch map is invariant to flap rotation. "
            "For B0, the small joint separation seen in the geometry is only a scale assumption.",
            "Eq. (26) uses angular and rate perturbations around steady rotation for motor spring "
            "and damping, and actual periodic shaft azimuth for the cosine excitation.",
            "A quasi-steady isolated-hover blade-element load uses Eq. (16) with nonpositive "
            "local pitch at zero induction, approximate section polar and no dynamic inflow, "
            "stall hysteresis, separate hub links, hinge stops, shaft compliance or rotor interference.",
            "Yang blade pitch and construction parameters are taken from Tables 2–3. "
            "The C_beta and C_zeta viscous equivalents and the analytic polar are assumptions. "
            "The source bearing dimensions, fitted polar and experimental damping amplitudes were "
            "unavailable. Comparison does not establish exact reproduction or B0 validation.",
            "B0 collective/twist and gear/motor seed values come from the preceding fixed-axis B0 "
            "selection study (pitch referenced to 0.75R). Rotor mass uses Yang mass per blade planform area. B0 hub mass, "
            "lag damping, scaled motor spring, and hinge accelerations are modeled quantities.",
            "The nominal bearing multiplier 0.50 represents an assumed reduction in equivalent "
            "lag damping. The bearing sensitivity table is a B0 model result.",
            "The B0 voltage headroom check is an equivalent sine-voltage calculation using the "
            "B0 design bus value and X2820 catalog 53 A (30 s) motor peak current. Active current limits, "
            "ESC control law, negative-torque capability, inductance, transient voltage "
            "sag and rate limits are absent. Periodic roots do not establish stability or flight suitability.",
            "RMS shaft torque ripple includes commanded rotor inertia torque. Aerodynamic torque "
            "is also reported. Comparison to a fixture torque sensor requires its measured axis, "
            "structural load path and instrumentation transfer function.",
        ],
    }
    (data / "tilt_hinge_summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8"
    )
    draw_figure(figures / "tilt_hinge.png", blocks, [wave[.1] for wave in waveforms])
    print(f"B0: {sum(map(len, blocks))} periodic solutions. Yang eta=.096 lag from this model: "
          f"{model_lag:.3f} deg; paper simulation 7.0 deg and test 7.4 deg.")


if __name__ == "__main__":
    main()
