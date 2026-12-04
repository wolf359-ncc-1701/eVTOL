# eVTOL：短距高时效小件投送研究

本项目研究纵列双旋翼布局与动力匹配，关注横向受限场地中细长小件的装卸、载荷重心和从请求到签收的总耗时。B0 固定轴构型是目前的数值仿真基线；园区备件是候选场景之一，倾转是后续研究方向。

- [项目路线](docs/项目路线.md)和[现场任务记录空表](docs/现场任务记录模板.csv)
- [B0 选型依据](sim/b0/选型仿真与设计依据.md)和[对比图](sim/b0/selection_charts.png)
- [气动与动力结果 JSON](sim/b0/selection_results.json)和[动力组合 CSV](sim/b0/drive_sweep.csv)

## 本地复算

在仓库根目录用 Python 3.12 运行下列命令。建议在虚拟环境中安装依赖。

```sh
python -m pip install -r requirements.txt
python sim/b0/sweep_design.py
```

脚本读取同目录的电机规格，并重新生成结果 JSON 和 CSV。基线预期为 214 个气动工况、160 个动力组合，其中 67 个通过模型筛选。不同环境下浮点末位可能不同。

重新绘图可另装 `matplotlib>=3.9,<4`，然后运行 `python sim/b0/plot_selection.py`。绘制中文标签需要微软雅黑、黑体或 Noto Sans CJK SC。

当前证据范围为悬停工况数值筛选，模型结果待台架实测验证。
