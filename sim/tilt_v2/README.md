# 纵列倾转双旋翼 V2 复算说明

## 运行

在项目仓库根目录使用 Python 3.11，运行所需包为 NumPy、SciPy 和 Matplotlib。本次使用 NumPy 2.2.6、SciPy 1.16.3 和 Matplotlib 3.10.8。B0 资料在 `sim/b0/`。OpenVSP 程序使用 3.57.1 安装包内的 `vspscript.exe` 与 VSPAERO 7.2.2。用 `--vsp-dir` 或 `OPENVSP_DIR` 覆盖安装位置。

```powershell
$runDir = 'E:/TAN_HELI_tilt_v2_2026-12-05/flow_corrected'
py -3.11 cad/openvsp/run_tilt_sweeps.py --out $runDir --phase survey --jobs 3
py -3.11 cad/openvsp/run_tilt_sweeps.py --out $runDir --phase all --jobs 4

py -3.11 sim/tilt_v2/gimbal_and_mount_opt.py --out $runDir
py -3.11 sim/tilt_v2/tilt_hinge_ne_model.py --out $runDir
py -3.11 sim/tilt_v2/oei_wrench_and_airbag.py --out $runDir
py -3.11 sim/tilt_v2/mission_benchmark_v2.py --out $runDir
```

`--phase smoke` 可先从独立空目录试跑，`--phase survey` 为 20 m/s、4° 作前桨开关测点补扫。`--phase raw` 仅生成原始工况，`--phase report` 从已完成的原始工况重建几何、求解代表性候选并出图。用另一个输出目录做空目录复验。预留至少 1 GB 空间。正常求解单工况最多使用四个线程。

## 输入和证据

- `raw/` 按工况保存生成的模型、网格、求解输入、求解记录和原始极曲线。桨盘尾流测点在 `.svy` 文件中，3.57.1 的独立求解器会覆盖同一次扫描前一迎角的测点文件，未直接保留的迎角留空。VSP3 旋翼轴取机体推力方向，独立求解器的尾流法向取反，RPM 绕反向法向也换号。作动盘推力及轴功率由加载的 CT、CP 和 RPM 规定。
- `data/lifting_body_polar.csv` 区分纯机身、机身加边条和完整无桨构型。静稳定性表只拟合通过数值筛选的完整迎角区间。未收敛或物理筛选未通过的结果保留在原始记录。
- `data/cruise.csv` 中只有同时通过几何和二次求解配平的点才填入电功率。电功率模型采用 B0 传动及电调名义效率、82% 电机效率假设与 12 W 航电负载。配平容差为纵向、垂向各 1 N，俯仰力矩 0.35 N·m。尾流差值来自前盘开／关测点，推力变化为定桨距一阶低阶估算。
- `data/geometry_summary.json` 区分同时倾转、单桨倾转而另一桨停在悬停位置，以及独立双桨组合。净空根据刚性理想桨盘和 OpenVSP 表面离散，侧抽只检查给定货舱扫掠盒与边条干涉，尚无实际舱门、滑轨、叶片变形、制造公差或实物重心数据。
- `data/oei_openvsp.csv` 为高迎角求解诊断，`data/oei_summary.json` 为降落和气垫参数敏感性。任务基准表区分来自配平筛选的输入和规划假设。

## V3 迭代复算脚本、数据与学术图表

### 核心脚本（`sim/tilt_v2/`）
- `run_v3_aero_and_trim.py`：OpenVSP 3.57.1 + VSPAERO 7.2.2 V3 高肩融合边条 + 28° V 尾升力体极曲线、纵向静稳定性（$C_{m_\alpha} = -0.069\ \mathrm{rad}^{-1}$）、8–25 m/s 耦合巡航配平与双盘尾流干扰扫描。
- `run_v3_oei_and_clearance.py`：前后盘间最小净距包线（含 -16° 共面过渡点 FOC 90° 锁相）、单桨至机体安全净空与单发失效（OEI）三阶段迫降包线计算。
- `tilt_hinge_ne_model.py`：原斜铰与外置独立挥舞铰解耦斜铰牛顿–欧拉多体动力学降阶对比（正反桨挥舞差降 70.6%、轴侧扭矩脉动 RMS 降 42.4%）。
- `gimbal_and_mount_opt.py`：万向节 2/rev 非等速脉动、最优电机座预置角 $\beta_m^* = 15^\circ$ 极小极大扫描与整舱同轴倾转对比。
- `replot_all_academic_v3.py` / `render_exploded_cad_v3.py`：输出全套 9 张中文航空期刊排版标准 300 DPI PNG 图表（`figures/`）。

### 归档数据集（`sim/tilt_v2/data/`，共 40 份 CSV/JSON/NPZ）
- `v3_lifting_body_polar.csv`、`v3_aero_summary.json`、`v3_cruise_trim.csv`、`v3_cruise_interference.csv`
- `v3_clearance_map.npz`、`v3_oei_clearance_summary.json`、`v3_oei_arrays.npz`、`v3_oei_descent.csv`、`v3_mission_benchmark.csv`
- `tilt_hinge.csv`、`tilt_hinge_azimuth.csv`、`gimbal_and_mount.csv` 及各基础敏感性扫描表。

### 9 张学术图表（`sim/tilt_v2/figures/`）
- `configuration_exploded.png`：基于 OpenVSP V3 STL 的三维分解总装、解耦斜铰与同轴倾转短舱剖视；
- `tilt_hinge.png` / `gimbal_and_mount.png` / `fc_swashplateless_arch.png`：斜铰减振、倾转预置角与双层异频 FOC 飞控架构；
- `lifting_body_polar.png` / `cruise_power.png` / `geometry_clearance.png` / `oei_wrench_and_airbag.png` / `mission_benchmark.png`：气动极曲线、巡航节电（20 m/s 节电 39.8%）、净空包线、OEI 主动改平+0.25 m 气垫吸能与四构型任务效能对比。

### V3 收敛气动与三维几何（`cad/openvsp/v3_lifting_body/`）
- 包含收敛 V3 完整升力体 OpenVSP 参数模型 `case.vsp3`、VSPAERO 算例与极曲线 `case.vspaero` / `case.polar`，以及机身/边条/V 尾 STL（`fuselage.stl`、`strakes.stl`、`vtail.stl`）。
