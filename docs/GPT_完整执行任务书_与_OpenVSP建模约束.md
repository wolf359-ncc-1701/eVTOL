# GPT / Codex 完整执行任务书与 OpenVSP 建模设计约束

> **用途**：本文件直接下发给工作区内的 GPT / Codex 执行。所有几何、气动、动力学、结构与申报书升级任务均已拆解为**可执行、可验收**的具体步骤，且配套文献已存放于 `papers/`，OpenVSP 3.57.1 基础脚本已预置于 `cad/openvsp/tandem_tilt_lifting_body.vspscript`。

---

## 一、 本机工具链与工作区文件约定（已核验）

- **OpenVSP 3.57.1 CLI 路径**：`C:\Users\user\Downloads\OpenVSP-3.57.1-win64-Python3.13\OpenVSP-3.57.1-win64\vspscript.exe`（以及同目录的 `vspaero.exe`）
- **Python 环境**：`C:\Users\user\AppData\Local\Programs\Python\Python311\python.exe`（注意：本机未安装 Python 3.13，因此 OpenVSP 建模与 VSPAERO 分析统一通过 `vspscript.exe -script <file.vspscript>` 调用，或由 Python 生成 `.vspscript` / `.vspaero` 后直接调用 `vspaero.exe -omp 4 <case>` 并解析输出的 `.polar` / `.csv` / `.history` 结果文件）。
- **已实测确认的 OpenVSP 3.57.1 坑点（必读）**：
  1. `VSPAEROSweep` 默认 `Rho = 0.002377`（英制），SI 单位建模必须显式设置 `Rho = 1.225` 与 `ManualVrefFlag = 1`；
  2. OpenVSP `PROP` 默认轴线指向 `+X`，因此竖直向上的旋翼需设置 `Y_Rel_Rotation = -90.0 + tilt_deg`（`tilt_deg < 0` 为向 `-X` 机头前倾，实测 `tilt_deg = -35` 时作动盘法向量为 `(-0.5736, 0, +0.8192)`）；
  3. `SetAnalysisInputDefaults("VSPAEROSweep")` 会把 `.vspaero` 中的作动盘参数恢复为默认 `RotorRPM = -2000, Rotor_CT = 0.4, Rotor_CP = 0.6`；**正式定量扫掠时**，请先用 `vspscript.exe` 生成 `.vsp3` 和 `.vspaero`，再用 Python 改写 `.vspaero` 中的 `RotorRPM / Rotor_CT / Rotor_CP`（如 `1648 / -1648, 0.0211, 0.0049`）以及需要扫掠的 `AoA` 后，直接调用 `vspaero.exe -omp 4 <basename>` 求解！
  4. `VSPAEROComputeGeometry` 中若仅设 `ThinGeomSet = SET_ALL`，只会导出机翼/边条/尾翼 VLM 薄面，不会导出 `FUSELAGE` 机身升力面。若需评估**纯升力体机身气动极曲线**，请将 `GeomSet` 设为包含机身与边条的集合（或导出 `DegenGeom` / 表面网格），并对比“纯机身”与“机身+融合边条”两套结果。
- **坐标系基准（与 `cad/evtol-concept.scad` 及 `docs/总体设计与建模.md` 严格一致）**：
  - `+X`：机头指向机尾（Aft）；机头顶点 `X = 0.00 m`，机尾 `X = 1.30 m`，名义质心 `X_CG = 0.65 m`。
  - `+Y`：向右翼/货舱侧抽开口方向（Starboard）。
  - `+Z`：竖直向上（Up）；滑橇/气垫触地基准面 `Z = 0.00 m`，机身底面 `Z = 0.11 m`。
- **已有文献索引**：`papers/README_文献库索引与核心公式摘录.md`（含 5 份本地 PDF 全文与 4 份检索核验期刊文献）。

---

## 二、 总体技术架构升级定义（必须严格对齐）

将原有“固定轴纵列双旋翼”升级为**“可倾转无斜盘纵列双旋翼升力体货运平台”**，并保留“**先固定基线试飞 → 再逐级验证倾转与模块舱**”的工程收敛纪律：

1. **周期变距机构（复用并优化文献方案）**：
   - 取消传统斜盘与变距舵机，采用《杨毅松 2026》牛顿-欧拉模型与《Liang 2025 / Chen 2023》解耦改进斜铰旋翼：
     - 倾斜铰倾角 $\delta$（初值参考 $45^\circ$，按我方 1.02 m 桨叶惯量再优化）；
     - 在摆振-变距斜铰处增设**推力轴承**降低高频摩擦，并将**挥舞铰外移至侧桨毂-桨叶连接处**，在运动学上解耦挥舞与摆振-变距耦合（消除正反桨挥舞幅值不对称振动）；
     - 电机加装高采样磁编码器（$\ge 910\text{ Hz}$）+ DShot600 电调，执行 1 kHz 正弦调制律 $U_i = C_i + A_i \cos(\theta_i - \phi_i \pm \gamma_0)$。
2. **倾转传动与安装角机构（核心力学优化点）**：
   - 在电机输出轴与旋翼主轴之间设置**倾转传动关节（万向节/等速万向节或整体短舱倾转）+ 大扭矩倾转作动器**。
   - **重要几何与运动学约束**：
     - 构想基准：前后电机座对称向**机身外侧预设安装倾角 $\beta_{\text{mount}}$**（初始假设 $\beta_{\text{mount}} = 45^\circ$，**需通过计算求最优角 $\beta_{\text{mount}}^*$**）。
     - **红线警告**：若采用**单十字轴万向节**，倾转折角 $\beta_{\text{joint}}$ 产生 $2\omega$ 转速波动 $\frac{\omega_{\text{out}}}{\omega_{\text{in}}} = \frac{\cos\beta_{\text{joint}}}{1 - \sin^2\beta_{\text{joint}}\cos^2\phi}$，在 $45^\circ$ 时转速比波动达 $2:1$，会严重污染斜铰 $1\omega$ 调速信号！
     - **GPT 必须验证的两条工程路径**：
       - **路径 1（等速双万向节 / 球笼 CV 节 + 优化 $\beta_{\text{mount}}^*$）**：计算在 $\beta_{\text{mount}} \in [15^\circ, 45^\circ]$ 区间内，正常工作（内倾回正 + 前飞前倾）与单发失效（向外倾转至推力线过 CG）所需的关节最大折角、传动效率损耗与扭振边界；
       - **路径 2（短舱整体倾转 + 应急大角偏置限位）**：悬停/前飞时电机与旋翼轴 $0^\circ$ 共线（零万向节损耗），仅在结构安装座上预设倾转行程（前倾至 $-45^\circ$、单发失效向外偏置至 $+90^\circ$ 沿机身轴线）。
3. **高速升力体气动外形（对标高速 eVTOL）**：
   - 机身由简单矩形盒升级为**融合边条（Chine）宽体升力体**，在正攻角 $\alpha \in [2^\circ, 8^\circ]$ 下产生升力卸载旋翼，减缓前飞大低头姿态与阻力。
4. **单发失效（OEI）无伞迫降 + 可控倾倒 + 气垫缓冲（安全性核心）**：
   - 正常双发工作时，两旋翼通过倾转机构相对电机输出轴内倾至悬停/前飞工作角，前后桨盘错高 $0.16\text{ m}$、轴距 $\ge 0.70\text{ m}$，确保全行程不干涉。
   - 当任一发失效时，幸存旋翼向外倾转至总倾角接近 $90^\circ$（相对于机身纵轴平行，如 $\beta_{\text{mount}}=45^\circ + \beta_{\text{tilt}}=45^\circ = 90^\circ$），使**推力作用线穿过机身轴线上的质心 CG**，消除偏置俯仰力矩，实现**机身轴线垂直于地面**的减速迫降；
   - 离地 $0.5\text{--}1.0\text{ m}$ 时，倾转作动器瞬间输出大扭矩改变推力矢量，诱导机身向**安装有腹下缓冲气垫的一侧主动可控倾倒**，由气垫吸收垂直与侧倒拍击能量。
5. **伯劳式模块化可拆卸货舱（参考 `papers/Shrike_Modular_AerospacePlane_ConceptReport.pdf`）**：
   - 沿用“核心脊梁本体 + 中段可拆换任务载荷舱 + 腹下可换着陆滑橇/气垫模块”的开放式架构；
   - 主体采用拓扑优化轻质主框 + 局部半硬壳蒙皮共同承力；货舱支持侧向快拆盲插更换（长形备件舱 / 多格温控舱 / 增程电池舱）。

---

## 三、 OpenVSP 3.57.1 详细建模与设计约束规范

### 3.1 参数化几何设计约束表（硬边界，不可违反）

| 组件 | OpenVSP 几何类型 | 关键参数与数值约束 | 干涉与物理边界红线 |
| :--- | :--- | :--- | :--- |
| **LiftingBody_Fuselage** | `FUSELAGE` (`XS_ROUNDED_RECTANGLE` / 自定义升力体剖面) | 长度 $L = 1.30\text{ m}$；中段宽 $W = 0.36\text{--}0.40\text{ m}$、高 $H = 0.22\text{--}0.26\text{ m}$；底面 $Z = 0.11\text{ m}$；微下垂机头与微正弯度底面 | 中段内部必须完整包络 `0.56 × 0.31 × 0.23 m` 模块化货舱与上方 `0.276 × 0.138 × 0.044 m` 电池包；尾段不可上翘切入后桨盘下表面 |
| **LiftingBody_Strakes** | `WING`（融合边条/短翼） | 总展长 $b \le 0.64\text{ m}$（**严禁超过 $0.68\text{ m}$**，保持横向狭窄站点通行优势）；根弦 $0.55\text{--}0.65\text{ m}$，梢弦 $0.25\text{--}0.35\text{ m}$；后掠 $28^\circ\text{--}38^\circ$；安装角 $+1.5^\circ\sim +3^\circ$ | 在高速巡航 $\alpha = 4^\circ\text{--}6^\circ$ 时边条不能遮挡侧面货舱抽出通道（需满足 $Y$ 向侧抽净空）；巡航升阻比 $(L/D)_{\max}$ 目标 $\ge 3.5\text{--}5.0$（纯升力体无大翼） |
| **Twin_VStab** | `WING`（双外倾垂尾，`SYM_XZ`） | $X \approx 1.12\text{--}1.25\text{ m}$；外倾角 $15^\circ\text{--}25^\circ$；展高 $\le 0.15\text{ m}$ | 尾翼最高点 $Z$ 必须低于后桨在**最大前倾角（$-45^\circ$）及最大后倾应急角（$+90^\circ$）下的桨尖最低包络**，保留 $\ge 40\text{ mm}$ 安全净空 |
| **Front_Rotor_Disk** | `PROP` (`PROP_DISK` / `PROP_BOTH`) | 直径 $D = 1.02\text{ m}$（备选 $0.96\text{ m}$）；毂中心 $(-0.35, 0, Z_f)$ 即 $X = 0.30\text{ m}$，$Z_f \ge 0.51\text{ m}$；Hub 直径 $0.08\text{ m}$ | 绕倾转支点转角 $\theta_f \in [-45^\circ, +90^\circ]$（负为前倾、正为后倾）全程不得与机身前端、前起落架或后桨扫掠包络碰撞 |
| **Rear_Rotor_Disk** | `PROP` (`PROP_DISK` / `PROP_BOTH`) | 直径 $D = 1.02\text{ m}$；毂中心 $(+0.35, 0, Z_r)$ 即 $X = 1.00\text{ m}$，$Z_r = Z_f + \Delta Z$（$\Delta Z = 0.16\text{--}0.24\text{ m}$） | 后桨必须高于前桨；两桨在同倾转角前倾 $-45^\circ$ 时，垂直轴向投影净距 $\ge 30\text{ mm}$；在悬停倾转角差 $\pm 10^\circ$ 内互不干涉 |
| **Modular_Cargo_Pod** | `POD` / `FUSELAGE` | 外部包络 $0.56 \times 0.31 \times 0.23\text{ m}$，居中于 $X_{\text{CG}} = 0.65\text{ m}$ | 空盒与满载（1.0 kg）切换时，整机质心纵向偏移 $|\Delta X_{\text{CG}}| \le 25\text{ mm}$ |
| **Ventral_Airbag_Module** | `POD`（腹下气垫占位） | 长 $0.80\text{--}0.88\text{ m}$，宽 $0.32\text{--}0.38\text{ m}$，压缩前高度 $0.08\text{--}0.12\text{ m}$ | 位于滑橇与机身底板之间（或包裹滑橇两侧）；飞行收拢/贴合时不阻挡侧抽货舱，且不显著恶化高速迎风阻力 |

### 3.2 必须用 OpenVSP + VSPAERO 运行的 4 组工况矩阵

GPT 需基于 `cad/openvsp/tandem_tilt_lifting_body.vspscript` 扩展自动化扫描脚本（通过 Python 批量修改参数并调用 `vspscript.exe -script ...`），输出 CSV 与图表：

1. **工况 1：纯升力体机身（无桨）静态气动极曲线与纵稳定性扫描**
   - 来流速度：$V_\infty = 12, 16, 20, 25\text{ m/s}$
   - 迎角扫描：$\alpha \in [-4^\circ, +16^\circ]$（步长 $2^\circ$）
   - 验收指标：$C_L(\alpha)$、$C_D(\alpha)$、$L/D(\alpha)$、$\frac{\partial C_m}{\partial \alpha} < 0$（以 $X_{\text{CG}} = 0.65\text{ m}$ 为参考点，若 $\frac{\partial C_m}{\partial \alpha} > 0$ 则调整边条纵向站位或尾翼面积直到静稳定！）。
2. **工况 2：全机带双作动盘前飞耦合扫描（桨-体-桨气动干扰）**
   - 倾转角组合：$(\theta_f, \theta_r) \in \{(-15^\circ,-15^\circ), (-25^\circ,-25^\circ), (-35^\circ,-35^\circ), (-45^\circ,-45^\circ)\}$ 与差动倾转 $(\theta_f=-35^\circ, \theta_r=-30^\circ)$
   - 机身迎角：$\alpha \in [0^\circ, +8^\circ]$，巡航速度 $18\text{--}25\text{ m/s}$
   - 盘载荷：$T_f, T_r$ 满足巡航配平 $L_{\text{body}} + T_f\cos\theta_f + T_r\cos\theta_r = mg$、$T_f\sin(-\theta_f) + T_r\sin(-\theta_r) = D_{\text{total}}$。
   - 验收指标：对比“纯悬停构型大低头前飞”与“倾转+升力体正攻角前飞”的**整机需用功率 $P_{\text{cruise}}$** 及**后桨因前桨尾流导致的升力/推力折减率**（对照《Zhu 2025, Drones》规律）。
3. **工况 3：桨盘运动空间包络与干涉校核（Geometry / SurfaceIntersection / Distance Check）**
   - 检查前桨与后桨在 $\theta \in [-45^\circ, +90^\circ]$ 全扫描区间内的最小净距 $d_{\min}$；输出安全安装错高 $\Delta Z$ 与最小轴距 $S_{\min}$。
4. **工况 4：单发失效（OEI）气动与推力线对齐几何核验**
   - 仅开启后桨（或仅前桨），将作动盘倾转角设为使得推力轴线过 $X_{\text{CG}}$（接近机身纵轴 $+90^\circ$），机身迎角 $\alpha = -90^\circ$（垂直降落来流），检查大迎角下机身气动阻尼及稳态终端下落速度 $v_{z,\text{term}}$。

---

## 四、 GPT 需同步完成的 Python 数值计算与仿真脚本（`sim/tilt_v2/`）

请在仓库新建 `sim/tilt_v2/` 目录并实现以下 4 个可复算脚本，生成 PNG 高清图（直接用于升级版申报书）：

1. **`gimbal_and_mount_opt.py`（万向节运动学与最佳安装角优化）**：
   - 计算单万向节 vs 双等速万向节在电机座外倾角 $\beta_{\text{mount}} \in [0^\circ, 50^\circ]$ 下，悬停/前飞/单发迫降三个工况的关节折角与 $2\omega$ 转速波动幅值；
   - 输出最优 $\beta_{\text{mount}}^*$ 决策图（明确指出单万向节在 $45^\circ$ 的危害及工程解法）。
2. **`tilt_hinge_ne_model.py`（斜铰牛顿-欧拉与解耦改进仿真）**：
   - 复现《杨毅松 2026》式 (7)–(9)、(26)、(38) 并代入我方 B0 桨叶参数（$R=0.51\text{ m}, c=46.2\text{ mm}, \varpi=172.6\text{ rad/s}$），对比“原斜铰”与“《Liang 2025》挥舞解耦斜铰”在转速调制因子 $\eta \in [0, 0.12]$ 下的周期变距幅值、正反桨挥舞差与扭矩脉动对比曲线。
3. **`oei_wrench_and_airbag.py`（单发失效可行力旋空间与气垫着陆冲击仿真）**：
   - 借鉴《Mousaei 2022》构建 6-DOF Wrench Space，对比“传统固定轴单发失控翻滚” vs “倾转对齐重心垂直减速 + 离地 0.8 m 大扭矩倾倒至气垫吸能”；
   - 计算不同单发剩余推重比下的终端坠落速度 $v_z$，以及腹下气垫（压缩行程 $h_{\text{bag}} = 0.10\text{ m}$、泄压阀阈值压 $p_{\text{vent}}$）对峰值过载 $a_{\max}$ 的削减曲线（确保峰值冲击 $< 6\text{--}8g$ 保护货舱载荷）。
4. **`mission_benchmark_v2.py`（全构型性能对比与能源核算）**：
   - 将 B0 固定轴纵列、常规四旋翼、传统重载支奴干思路、本机（倾转+升力体）在同一 1 kg 载荷、不同航程（0.5 km / 2 km / 5 km）下的飞行时间、续航能耗、场地横向占地进行定量对比。

---

## 五、 申报书图表与章节升级交付清单（对标徐崧翔省级标准）

GPT 执行完上述仿真与模型迭代后，需输出以下 **6 项直接可贴入《2027 大创申报书》的资产**：

1. **图 1**：总体构型与伯劳式模块化拆解爆炸图（含：升力体机身、前/后倾转短舱、万向节/斜铰局部剖视、侧抽货舱、腹下气垫模块）。
2. **图 2**：斜铰周期变距与万向节折角-转速波动对比曲线（由 `tilt_hinge_ne_model.py` 与 `gimbal_and_mount_opt.py` 生成）。
3. **图 3**：OpenVSP 升力体气动极曲线（$C_L, C_D, L/D, C_m\text{--}\alpha$）及倾转巡航功率对比图（由 VSPAERO 结果绘制）。
4. **图 4**：单发失效（OEI）倾转对齐重心时序与气垫着陆过载缓冲曲线（由 `oei_wrench_and_airbag.py` 生成）。
5. **图 5**：关键承力件（倾转外架/电机倾转座）静力学应力云图与拓扑优化密度迭代曲线（对接 SolidWorks + ANSYS/OptiStruct，由丁亚鹏与机械组员完成）。
6. **新版申报书正文定稿（Markdown / Word）**：
   - 补齐 10+ 个编号核心力学/控制公式；
   - 团队扩编建议至 5 人（补机械加工与现场调研席位）、预算重构为 **4,500–6,000 元**（设备购置压缩或标注学院依托，补足论文出版与专利申请业务费）；
   - 技术路线保持**“一期固定轴/单桨台架冻结控制基线 → 同步完成升力体/倾转/气垫缩比或分项台架验证”**，避免评审认为一年做不完而一刀毙掉。
