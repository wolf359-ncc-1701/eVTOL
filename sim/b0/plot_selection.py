"""Plot the fixed-axis B0 selection sweep without rerunning it."""
import json
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from matplotlib import font_manager

HERE = Path(__file__).resolve().parent
BLUE, GREEN, ORANGE, GRAY = '#18557D', '#087969', '#AE5429', '#617380'
INK = '#182C3A'


def main():
    data = json.loads((HERE / 'selection_results.json').read_text(encoding='utf-8'))
    cases = data['references']
    for name in ('Microsoft YaHei', 'SimHei', 'Noto Sans CJK SC'):
        try:
            font_manager.findfont(name, fallback_to_default=False)
        except ValueError:
            continue
        plt.rcParams['font.family'] = name
        break
    plt.rcParams.update({'axes.unicode_minus': False, 'font.size': 11,
                         'text.color': INK, 'axes.labelcolor': INK,
                         'xtick.color': GRAY, 'ytick.color': GRAY})

    fig, ((diameter, blades), (layout, drive)) = plt.subplots(2, 2, figsize=(13.6, 9.5))
    fig.subplots_adjust(top=.83, bottom=.14, left=.09, right=.94, wspace=.31, hspace=.58)
    fig.text(.09, .943, 'B0 固定构型选型仿真', fontsize=28, fontweight='bold', color=INK)
    fig.text(.09, .896, '名义参考工况  4.30 kg · 叶尖速度 88 m/s · 悬停', fontsize=13, color=GRAY)
    for ax in (diameter, blades, layout, drive):
        ax.set_axisbelow(True)
        ax.grid(axis='y', alpha=.22, color=GRAY)
        ax.spines['top'].set_visible(False)
        ax.spines['right'].set_visible(False)
        for spine in ('left', 'bottom'):
            ax.spines[spine].set_color('#B0BCC5')
        ax.tick_params(length=0, pad=6)

    fixed = cases['diameter']
    scaled = cases['diameter_scaled_layout']
    diameter.plot([r['d_m'] for r in fixed], [r['shaft_w'] for r in fixed], 'o-',
                  color=BLUE, label='固定轴距和高差')
    diameter.plot([r['d_m'] for r in scaled], [r['shaft_w'] for r in scaled], 's--',
                  color=GREEN, label='固定无量纲布局比')
    diameter.set_title('A  桨径 · 0.96 与 1.02 m 功率接近', loc='left', fontweight='bold', pad=10)
    diameter.set(xlabel='旋翼直径（m）', ylabel='双桨轴功率（W）',
                 xticks=[r['d_m'] for r in fixed], ylim=(271, 281))
    diameter.annotate('272.6', (.96, fixed[1]['shaft_w']), xytext=(0, -15),
                      textcoords='offset points', ha='center', color=BLUE)
    diameter.annotate('273.0', (1.02, fixed[2]['shaft_w']), xytext=(0, 10),
                      textcoords='offset points', ha='center', color=BLUE)
    diameter.legend(loc='upper center', frameon=False, fontsize=9, ncol=2)

    n_blades = [r['blades'] for r in cases['blades']]
    for key, style, color, label in (('blades', 'o-', BLUE, '等总实度'),
                                     ('blades_fixed_chord', 's--', GREEN, '等弦长 46.2 mm')):
        blades.plot(n_blades, [r['shaft_w'] for r in cases[key]], style, color=color, label=label)
    for r in cases['blades']:
        blades.annotate(f"{r['shaft_w']:.0f}", (r['blades'], r['shaft_w']), xytext=(0, -16),
                        textcoords='offset points', ha='center', color=BLUE)
    blades.set_title('B  叶片数 · 两叶在两种对照下功率最低', loc='left', fontweight='bold', pad=10)
    blades.set(xlabel='每副旋翼叶片数', ylabel='双桨轴功率（W）', xticks=n_blades,
               xlim=(1.85, 4.15), ylim=(260, 382))
    blades.legend(loc='upper left', frameon=False, fontsize=9)

    equal_mass = [r for r in cases['layouts'] if r['h_m'] == .16 and r['wake_factor'] == 1]
    added_mass = next(r for r in cases['layout_mass'] if r['s_m'] == .8 and r['mass_kg'] < 4.36)
    layout.plot([r['s_m'] for r in equal_mass], [r['shaft_w'] for r in equal_mass], 'o-',
                color=BLUE, label='同为 4.30 kg')
    layout.scatter(added_mass['s_m'], added_mass['shaft_w'], marker='D', color=ORANGE, zorder=3,
                   label='0.80 m 方案增重 50 g')
    for r in equal_mass:
        layout.annotate(f"{r['shaft_w']:.1f} W · 重叠 {r['overlap_pct']:.1f}%",
                        (r['s_m'], r['shaft_w']), xytext=(0, -17),
                        textcoords='offset points', ha='center', color=BLUE, fontsize=9)
    layout.set_title('C  桨盘布局 · 增重会抵消轴距收益', loc='left', fontweight='bold', pad=10)
    layout.set(xlabel='前后桨毂轴距（m）', ylabel='双桨轴功率（W）',
               xticks=(.70, .80, .90), xlim=(.655, .945), ylim=(264, 277))
    layout.legend(loc='upper right', frameon=False, fontsize=9)

    series = (('X2820-III-570', BLUE, 'o', 'X2820-III 570 KV', 4.5),
              ('X4110S-400', GREEN, 's', 'X4110S 400 KV', 3.5))
    for motor, color, marker, label, selected in series:
        rows = sorted((r for r in data['drive'] if r['tip_mps'] == 88 and r['motor'] == motor),
                      key=lambda r: r['ratio'])
        drive.plot([r['ratio'] for r in rows], [100*r['hot_hover_duty'] for r in rows],
                   linestyle='-', marker=marker, color=color, label=label)
        row = next(r for r in rows if r['ratio'] == selected)
        y = 100*row['hot_hover_duty']
        drive.scatter(selected, y, s=125, facecolor='none', edgecolor=ORANGE, linewidth=1.6, zorder=4)
        drive.annotate(f'{y:.1f}%', (selected, y), xytext=(3, -17), textcoords='offset points',
                       fontsize=9, color=color)
    drive.axhline(80, linestyle='--', linewidth=1.3, color=ORANGE, label='80% 模型筛选线')
    drive.axhline(100, linestyle=':', linewidth=1.0, color=GRAY)
    drive.set_title('D  电机与减速比 · 热态低压悬停', loc='left', fontweight='bold', pad=10)
    drive.set(xlabel='减速比（电机转速／旋翼转速）', ylabel='所需电压／带载电池电压（%）',
              xticks=(3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5), ylim=(40, 141))
    drive.legend(loc='upper left', frameon=False, fontsize=9)

    fig.text(.09, .067, 'A–C 为双桨轴功率。C 的后桨高差为 0.16 m，重叠率按单盘面积计。', fontsize=10, color=GRAY)
    fig.text(.09, .041, 'D 圈出首选 4.5∶1 和备选 3.5∶1。数据来自同一批模型计算，实物性能待台架复测。', fontsize=10, color=GRAY)
    fig.savefig(HERE / 'selection_charts.png', dpi=210, facecolor='white')
    plt.close(fig)


if __name__ == '__main__':
    main()
