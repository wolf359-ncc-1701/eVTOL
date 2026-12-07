# 文献库索引与核心理论摘录（供 GPT / 仿真 / 申报书扩写调用）

本目录汇总了面向**“可倾转无斜盘纵列双旋翼升力体物流平台”**的已下载原文 PDF 与核验文献摘要，覆盖五大技术模块：**斜铰无斜盘周期变距、纵列/非平行倾转气动干扰、电推进与热约束匹配、倾转单发失效容错与力旋空间、模块化升力体与着陆气垫**。

---

## 一、 已落地工作区的本地 PDF 原文（`papers/` 目录内）

### 1. 斜铰旋翼高置信度动力学建模（核心机理依据）
- **文件**：`papers/Yang2026_BUAA_TiltHingeRotor_NewtonEuler.pdf`
- **文献**：杨毅松, 李建波, 段登燕. 基于牛顿-欧拉递推算法的高置信度斜铰旋翼动力学模型[J]. 北京航空航天大学学报, 2026, 52(6): 2024–2033. DOI: `10.13700/j.bh.1001-5965.2024.0230`
- **关键参数与公式（可直接写入我方申报书立项依据 & Python/MATLAB 仿真）**：
  - 构造：桨毂 + 对称挥舞铰（关节 $2, 2N$）+ 反对称倾斜铰（倾角 $\delta$，关节 $3, 3N$）+ 正/反桨夹 + 桨叶。
  - 姿态耦合运动学（式 7–9）：
    - 正桨变距角 $\theta_p = \arctan\!\left(\frac{-\sin(\delta+\theta_2)\sin\theta_3}{\cos\theta_3}\right)$
    - 正桨摆振角 $\zeta_p = \arctan\!\left(\frac{\sin\theta_3}{\sin(\delta+\theta_2)\tan\delta + \cos(\delta+\theta_2)\cos\theta_3}\right)$
    - 正桨挥舞角 $\beta_p = \arctan\!\left(\frac{\tan(\delta+\theta_2)\cos\theta_3 - \tan\delta}{\tan(\delta+\theta_2)\tan\delta + \cos\theta_3}\right)$
  - 电机余弦波动电压激励（式 26）：$\tau_m = -c_m \dot{\theta}_1 - k_m \theta_1 + Q_0 + K_e \tilde{V}/R_{\text{ohm}}$，其中 $\tilde{V} = A \cos\theta_1$。
  - **关键工程警示**：论文结论第 4 条指出，由于气动阻力造成稳态摆振滞后角，正、反桨夹结构不对称会导致**正桨迎角大于反桨，引起正/反桨叶挥舞幅值差异与振动**；故结构设计应减小稳态摆振滞后角，或引入解耦挥舞铰/限振设计。

### 2. 低振动解耦斜铰结构 + PX4 1 kHz 混控律（工程实现依据）
- **文件**：`papers/Liang2025_arXiv2511.04251_Coaxial_Swashplateless_Tailsitter.pdf`
- **文献**：Liang J, Guo H, Lyu X. *Design and Control of a Coaxial Dual-rotor Reconfigurable Tailsitter UAV Based on Swashplateless Mechanism*. arXiv:2511.04251, 2025.
- **可直接复用的工程突破**：
  - **机构改进**：在摆振-变距斜铰处增加**推力/平面轴承（pressure bearings）**降低高频摩擦；并将**挥舞铰（flapping hinge）移至侧桨毂与桨叶连接处**，在运动学上解耦挥舞与摆振-变距耦合（使 $\Delta\alpha_b/\Delta\zeta = 1$ 线性化），扭矩脉动幅值**降低 62.9%**（振动 PSD 下降 **6 dB/Hz**）——这恰好直接解决了《杨毅松 2026》指出的正反桨挥舞差异与振动难题！
  - **异构推进与能效**：大桨悬停 + 小桨/不同桨距巡航思路可为我方前后桨或倾转工况对比提供参考。

### 3. 双旋翼斜铰 PX4 飞控实测混控与抗风验证
- **文件**：`papers/Chen2023_arXiv2309.13559_Swashplateless_Tailsitter.pdf`
- **文献**：Chen N, Kong F, Li H, et al. *Swashplateless-elevon Actuation for a Dual-rotor Tail-sitter VTOL UAV*. arXiv:2309.13559 (IEEE/RSJ IROS 2023).
- **可直接复用的飞控硬件与混控公式**：
  - 硬件链路：磁编码器（如 AS5600，910 Hz）测转子绝对方位角 $\theta_i$ + IMU 1 kHz 同步运行 Mixer + **DShot600** 电调协议（通信延迟仅 $26.7\,\mu\text{s}$，足以支持高频正弦转速调制）。
  - 电机调制油门公式（式 1）：$U_i = C_i + A_i \cos(\theta_i - \phi_i \pm \gamma_0)$，其中 $\gamma_0$ 为桨叶惯性导致的相位超前角补偿，需在单桨台架上按转速标定。
  - 近地起飞优势：斜铰力矩**不依赖气动舵面气流**，起飞位置误差仅为传统舵面方案的 5.1%（0.04 m vs 0.79 m）。

### 4. 倾转旋翼无人机单发/执行器失效容错与可行力旋空间（安全性依据）
- **文件**：`papers/Mousaei2022_arXiv2205.05533_TiltRotor_ActuatorFailure.pdf`
- **文献**：Mousaei M, Geng J, Keipour A, Bai D, Scherer S. *Design, Modeling and Control for a Tilt-rotor VTOL UAV in the Presence of Actuator Failure*. arXiv:2205.05533 (IEEE/RA / AirLab CMU).
- **核心方法论（可直接迁移至我方单发失效迫降章节）**：
  - 定义**可行力旋空间（Feasible Wrench Space）** $\mathcal{W} = \{w = [M^B, F^B]^T \in \mathbb{R}^6 \mid u \in [u_{\min}, u_{\max}]\}$，分析故障后 ${}^k\mathcal{W}_{\cdot +}$ 的收缩边界。
  - **动态控制分配（Dynamic Control Allocation）**：当第 $k$ 路执行器失效时，将该列从控制效率矩阵 $A$ 中置零得到 ${}^k A$，在线求解带约束最小范数/零空间优化分配，动态调节其余电机转速与**倾转角 $\chi_i$**。
  - 对我方启示：双旋翼纵列布局在单发失效后总升力不足以静态悬停（$T_{\max} < mg$），故不可宣称“单发继续平飞/悬停”，而应严谨定义为**“利用剩余旋翼倾转使推力线对齐重心（消去俯仰失稳力矩）+ 垂直减速迫降 + 接地前主动倾倒至气垫吸能侧”**的受控减损迫降模式。

### 5. 模块化机身与快速换舱概念参考
- **文件**：`papers/Shrike_Modular_AerospacePlane_ConceptReport.pdf`
- **文献**：《楔尾伯劳型模块化空天飞机－设计概念报告》
- **可迁移至小型无人机的四大工程设计思想**（去除了火箭/再入热防护，保留体系精华）：
  1. **开放式架构与核心本体解耦**：将主飞控、供电核心与结构脊梁固化在“本体框架”，中段/腹下留出标准机械-电气盲插接口，实现任务载荷舱独立整舱换装；
  2. **拓扑优化主骨架 + 半硬壳局部蒙皮共承力**：借鉴其第 5 节“全拓扑优化桁架框架 + 局部轻质蒙皮”思路，用于我方倾转电机支座与机身中框减重设计；
  3. **多型任务舱族**：同一载体可快速切换“长形件/管件货舱”“多格精密备件温控舱”“增程电池舱”；
  4. **可拆卸起落架/缓冲模块接口**：借鉴其第 7 节起落装置模块化拆换理念，设计腹下可更换的**滑橇-防撞气垫复合着陆模块**。

---

## 二、 检索核验的 MDPI / 期刊核心文献（未直下 PDF，附 DOI 与核验要点）

1. **非平行纵列双旋翼倾转气动干扰（最贴合我方倾转纵列布局）**
   - Zhu H, Du Y, Nie H, Xin Z, Geng X. *Experimental Investigation of Aerodynamic Interaction in Non-Parallel Tandem Dual-Rotor Systems for Tiltrotor UAV*. Drones, 2025, 9(5): 374. DOI: `10.3390/drones9050374`
   - **核验核心结论**：系统测试了 $0^\circ\text{--}90^\circ$ 倾转角及 1500–3500 rpm 下非平行纵列双旋翼的推力、扭矩与功率干扰；**前倾模式下后桨在倾角达到 $45^\circ$ 后推力恢复显著，而后倾模式需到 $75^\circ$ 才明显恢复**——直接为我方选择“前倾巡航角与前后错高/安装角匹配”提供实验依据。
2. **小型旋翼低雷诺数边界层与转捩敏感性**
   - Pérez Gordillo A M, Escobar J A, Lopez Mejia O D. *Influence of the Reynolds Number on the Aerodynamic Performance of a Small Rotor*. Aerospace, 2023, 10(2): 130. DOI: `10.3390/aerospace10020130`
   - **核验要点**：在 $Re \sim 10^5$ 量级（我方 $0.75R$ 弦长 $Re \approx 2.06\times 10^5$），转捩 SST $k\text{-}\omega$ 与全湍流模型结果存在显著差异，说明小尺寸旋翼数值结果必须经单桨台架标定复测校准。
3. **无刷电机热约束选型与机载效率验证模型**
   - Saemi F, Benedict M. *Brushless DC Motor Sizing Algorithm for Small UAS Conceptual Designers*. Aerospace, 2024, 11(8): 649. DOI: `10.3390/aerospace11080649`
   - Saemi F, Benedict M. *Flight-Validated Electric Powertrain Efficiency Models for Small UASs*. Aerospace, 2024, 11(1): 16. DOI: `10.3390/aerospace11010016`
   - **核验要点**：将电机绕组温升、散热努塞尔数关联与电池内阻压降纳入早期尺寸/KV 筛选，避免仅靠静态峰值推重比选型导致热态失速或低电压余量不足。
4. **纵列侧风干扰与桨叶数效应**
   - Chae S, et al. *Effects of rotor–rotor interaction for a small tandem rotor operating in a crosswind*. Physics of Fluids, 2024, 36(6): 065147. DOI: `10.1063/5.0209882`
   - Li P, et al. *Effect of blade number on rotor efficiency and noise emission at hovering condition*. Physics of Fluids, 2024, 36(2): 027142. DOI: `10.1063/5.0190338`
