"""B0 fixed-axis design screening, not a test or flight clearance."""
import argparse
import csv
import itertools
import json
import math
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
RHO, MU, G = 1.225, 1.81e-5, 9.80665
D0, CHORD, S0, H0, MASS = 1.02, .0462, .70, .16, 4.30
SIGMA = 2 * CHORD / (math.pi * D0 / 2)
RE = (3e4, 5e4, 7e4, 1e5, 1.5e5, 2e5, 3e5, 5e5)
CD = (.030, .022, .017, .014, .0125, .0115, .0105, .0098)
MOTORS = ('X2820-III-570', 'X3520-III-560', 'X4110S-400', 'V3508-380')
RATIOS = (3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5)


def overlap(a, b, d):
    if d >= a + b:
        return 0.
    if d <= abs(a - b):
        return math.pi * min(a, b)**2
    u = (d*d + a*a - b*b) / (2*d*a)
    v = (d*d + b*b - a*a) / (2*d*b)
    return (a*a * math.acos(u) + b*b * math.acos(v)
            - .5 * math.sqrt((-d+a+b)*(d+a-b)*(d-a+b)*(d+a+b)))


def hover(rows, sections=80):
    """Vectorized sweep with separate trim and closed positive-lift annuli."""
    inputs = np.array(rows)
    d, b, s, h, mass, tip, twist, wake, drag, cg, fixed_chord = inputs.T
    r = d / 2
    area = np.pi * r*r
    weight = mass * G
    front = weight * (.5 - cg / s)
    rear = weight - front
    vi = np.sqrt(front/(2*RHO*area))
    # Legacy empirical wake magnitude only. Positive rear height is not
    # interpreted as the rear rotor being in the front rotor's downwash.
    compression = 1 + h / np.sqrt(h*h+r*r)
    wake_fraction = np.array([overlap(a / math.sqrt(c), a, x) / (math.pi*a*a)
                              for a, c, x in zip(r, compression, s)])
    wake_mps = wake * wake_fraction * vi * compression
    target = np.r_[front, rear][:, None]
    flow = np.r_[np.zeros(len(r)), wake_mps][:, None]
    rp, bp, vp, tp, dp, fallback_chord = (np.tile(arr, 2)[:, None]
                                           for arr in (r, b, tip, twist, drag, fixed_chord))
    chord = np.where(fallback_chord > 0, fallback_chord, SIGMA*np.pi*rp/bp)
    solidity = bp*chord/(np.pi*rp)
    re075 = RHO * .75 * vp * chord / MU
    cd0 = dp * np.interp(np.log(re075), np.log(RE), CD)
    x = np.linspace(.18, .985, sections)[None, :]
    axial = flow / vp
    thrust_scale = RHO * np.pi * rp**2 * vp**2

    def aero(pitch, power=False):
        theta = np.radians(pitch + tp * (x-.75))
        low, high = np.zeros_like(theta), np.full_like(theta, .5)

        def loads(induced):
            lam = axial + induced
            alpha = theta - np.arctan2(lam, x)
            cl = np.maximum(0., np.minimum(5.6 * alpha, 1.05))
            cl *= np.exp(-8 * np.maximum(np.abs(alpha)-np.radians(12), 0)**2)
            loss = np.clip((2/np.pi)*np.arccos(np.exp(-.5*bp*(1-x)/(x*np.maximum(lam, 1e-6)))), .05, 1)
            ct = .5 * solidity * cl * x*x
            return ct - 4*loss*x*induced*lam, ct, lam, alpha

        for _ in range(27):
            mid = (low+high)/2
            above = loads(mid)[0] > 0
            low, high = np.where(above, mid, low), np.where(above, high, mid)
        resid, ct, lam, alpha = loads((low+high)/2)
        t = np.trapezoid(ct, x, axis=1)[:, None]*thrust_scale
        if not power:
            return t
        if np.max(np.where(ct > 1.e-7, np.abs(resid), 0)) > 3.e-8:
            raise ArithmeticError('Annular closure residual')
        cp = lam*ct + .5*solidity*(cd0 + .45*alpha*alpha)*x**3
        return t.ravel(), (np.trapezoid(cp, x, axis=1)[:, None]*thrust_scale*vp).ravel()

    low, high = np.zeros_like(target), np.full_like(target, 14)
    measurable = (aero(low) <= target) & (target <= aero(high))
    for _ in range(22):
        mid = (low+high)/2
        below = aero(mid) < target
        low, high = np.where(below, mid, low), np.where(below, high, mid)
    pitch = (low+high)/2
    thrust, power = aero(pitch, True)
    if np.max(np.where(measurable.ravel(), np.abs(thrust-target.ravel()), 0)) > 1e-3:
        raise ArithmeticError('Required thrust not closed')
    result = []
    n = len(rows)
    for i, raw in enumerate(rows):
        keys = ('d_m','blades','s_m','h_m','mass_kg','tip_mps','twist_deg','wake_factor','cd0_factor','cg_aft_m','fixed_chord_m')
        row = dict(zip(keys, raw))
        row.update(rpm=float(tip[i]*60/(np.pi*d[i])), chord_mm=1000*float(chord[i,0]),
                   re075=float(re075[i,0]), solidity=float(solidity[i,0]), valid=bool(measurable[i,0] and measurable[i+n,0]),
                   front_n=float(front[i]), rear_n=float(rear[i]), front_w=float(power[i]),
                   rear_w=float(power[i+n]), shaft_w=float(power[i]+power[i+n]),
                   front_pitch=float(pitch[i,0]), rear_pitch=float(pitch[i+n,0]),
                   overlap_pct=100*overlap(r[i],r[i],s[i])/area[i], span_m=d[i], length_m=d[i]+s[i],
                   rear_inflow_mps=float(wake_mps[i]))
        result.append(row)
    return result


def electrical(m, ratio, a, hot=False):
    if not a['valid']:
        return None
    kv = m['kv']
    voc, pack_r, r_mul = (21., .018, 1.25) if hot else (22.92, .010, 1.)
    rpm_m = a['rpm']*ratio
    k = 60/(2*math.pi*kv)
    emf = rpm_m/kv
    i0 = 10*m['io_a_10v']*max(rpm_m/(10*kv),.25)**1.5/emf
    equivalent = [p/(rpm_m*2*math.pi/60*.96*k)+i0 for p in (a['front_w'],a['rear_w'])]
    req = [emf+i*m['rm_mohm']*.001*r_mul for i in equivalent]
    powers = [v*i/.97 for v,i in zip(req,equivalent)]
    p = sum(powers)+12
    disc = voc*voc-4*pack_r*p
    if disc <= 0:
        return None
    voltage = (voc+math.sqrt(disc))/2
    return dict(power_w=p, duty=max(req)/voltage, pack_v=voltage, esc_bus_a=max(powers)/voltage,
                esc_bus_w=max(powers), equiv_a=max(equivalent), pack_a=p/voltage)


def point(d=D0,b=2,s=S0,h=H0,m=MASS,t=88,tw=-5,w=1,cd=1,cg=0,chord=0):
    return d,b,s,h,m,t,tw,w,cd,cg,chord


def run():
    catalog = json.loads((HERE/'motor_catalog.json').read_text(encoding='utf-8'))
    motors = {f"{x['model']}-{x['kv']}":x for x in catalog if f"{x['model']}-{x['kv']}" in MOTORS}
    if set(motors) != set(MOTORS) or any(m['cells'] != '6S' for m in motors.values()):
        raise ValueError('6S catalogue verification failed')
    # Mass additions are hypotheses, not measured component weights.
    refs = {'diameter': [point(d=d) for d in (.90,.96,1.02,1.12)],
            'diameter_scaled_layout': [point(d=d,s=S0*d/D0,h=H0*d/D0) for d in (.90,.96,1.02,1.12)],
            'blades_fixed_chord': [point(b=b,chord=CHORD) for b in (2,3,4)],
            'baseline_chord': [point(chord=c) for c in (.039,.042,.0462)],
            'diameter_mass': [point(d=d,m=MASS+dm) for d,dm in ((.90,-.15),(.96,-.08),(1.02,0),(1.12,.08),(1.12,.18),(1.12,.30))],
            'blades': [point(b=b) for b in (2,3,4)],
            'blades_mass': [point(b=b,m=MASS+dm) for b,dm in ((2,0),(3,.10),(4,.20))],
            'layouts': [point(s=s,h=h,w=w) for s,h,w in itertools.product((.70,.80,.90),(.16,.20,.24),(0,1,1.5))],
            'layout_mass': [point(s=s,m=MASS+dm) for s,dm in ((.80,.05),(.80,.10),(.90,.05),(.90,.10),(.90,.15))],
            'mass': [point(m=m) for m in (3.55,3.80,4.30,4.60,4.90)],
            'cg': [point(cg=cg) for cg in (-.03,0,.03)],
            'uncertainty': [point(d=d,b=b,tw=tw,w=w,cd=cd) for d,b,tw,w,cd in itertools.product((.90,.96,1.02,1.12),(2,3,4),(-5,0),(0,1.5),(.85,1.15))],
            'speed': [point(t=t) for t in (75,80,85,88,90,95)]}
    keyed = {p for v in refs.values() for p in v}
    # Drive sweep includes different motor masses relative to the X2820 pair.
    drive_inputs = {}
    for name,m in motors.items():
        base = MASS+2*(m['mass_g']-motors['X2820-III-570']['mass_g'])/1000
        for tip in (80,85,88,90,95):
            family = (point(m=base,t=tip), point(m=base*1.25,t=tip,cg=.03),
                      point(m=base*1.25,t=tip,cg=.03,tw=0,w=1.5,cd=1.15))
            drive_inputs[name,tip] = family
            keyed.update(family)
    ordered = sorted(keyed)
    by_key = dict(zip(ordered,hover(ordered)))
    comparisons = {name:[by_key[p] for p in v] for name,v in refs.items()}
    drive = []
    for (name,tip), points in drive_inputs.items():
        m=motors[name]
        a, stress, upper = (by_key[p] for p in points)
        for ratio in RATIOS:
            nom, hot, load, high = (electrical(m,ratio,k,flag)
                                    for k,flag in ((a,False),(a,True),(stress,True),(upper,True)))
            if not all((nom,hot,load,high)):
                continue
            # These are planning screens, not catalogue continuous ratings.
            reasons=[]
            if hot['duty'] > .80: reasons.append('hover_voltage')
            if max(load['duty'],high['duty']) > .90: reasons.append('margin_voltage')
            if high['esc_bus_a'] > .70*m['imax_a']: reasons.append('catalog_current_screen')
            if high['esc_bus_w'] > .70*m['pmax_w']: reasons.append('catalog_power_screen')
            drive.append(dict(motor=name,ratio=ratio,tip_mps=tip,rotor_rpm=a['rpm'],mass_kg=a['mass_kg'],
                              nominal_w=nom['power_w'],hot_hover_w=hot['power_w'],
                              hot_hover_duty=hot['duty'],stress_w=load['power_w'],stress_duty=load['duty'],
                              adverse_w=high['power_w'],adverse_duty=high['duty'],
                              adverse_esc_bus_a=high['esc_bus_a'],adverse_equiv_a=high['equiv_a'],
                              hover_rear_pitch=a['rear_pitch'], adverse_max_pitch=max(upper['front_pitch'],upper['rear_pitch']),
                              passed=not reasons,reasons=';'.join(reasons)))
    mesh=[hover([point()],n)[0]['shaft_w'] for n in (40,80,160)]
    assert abs(mesh[1]-mesh[2])/mesh[2]<.005
    assert overlap(.51,.51,1.02) == 0
    assert math.isclose(overlap(.51,.51,0), math.pi*.51**2)
    assert all(x['valid'] for rows in comparisons.values() for x in rows)
    assert len(drive) == len(MOTORS)*len(RATIOS)*5
    assert by_key[point(w=0)]['shaft_w'] < by_key[point()]['shaft_w']
    assert by_key[point(cg=.03)]['rear_n'] > by_key[point(cg=0)]['rear_n']
    payload=dict(references=comparisons,drive=drive,mesh_shaft_w=mesh,unique_aero_points=len(ordered),
                 motors={k:{a:b for a,b in v.items() if a not in ('bench','props')} for k,v in motors.items()})
    (HERE/'selection_results.json').write_text(json.dumps(payload,ensure_ascii=False,indent=2,allow_nan=False)+'\n',encoding='utf-8')
    with (HERE/'drive_sweep.csv').open('w',newline='',encoding='utf-8-sig') as f:
        wr=csv.DictWriter(f,drive[0].keys()); wr.writeheader(); wr.writerows(drive)
    print(f'Aero: {len(ordered)}; drive: {len(drive)}; pass: {sum(x["passed"] for x in drive)}; mesh: {mesh}')


if __name__ == '__main__':
    argparse.ArgumentParser(description=__doc__).parse_args()
    run()
