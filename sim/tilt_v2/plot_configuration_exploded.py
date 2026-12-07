"""Render a CAD-informed concept graphic, with all visible offsets for illustration."""
from argparse import ArgumentParser
from math import cos, pi, sin
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


WIDTH, HEIGHT = 1770, 903
BG, WHITE = "#f4f8fa", "#ffffff"
INK, MUTED, EDGE = "#142d3d", "#3b5969", "#779bab"
BLUE, CYAN, OCHRE = "#276782", "#137b82", "#a05824"
FONT = "C:/Windows/Fonts/msyh.ttc"
BOLD = "C:/Windows/Fonts/msyhbd.ttc"


def label(draw, xy, content, size=28, color=INK, bold=False):
    font = ImageFont.truetype(BOLD if bold else FONT, size)
    draw.text(xy, content, font=font, fill=color, anchor="lt")


def projected(point):
    x, y, z = point
    return (64 + 0.92*(125 + 590*x + 253*y), 175 + 0.85*(461 + 105*x + 198*y - 560*z))


def line3(draw, points, color=EDGE, width=2):
    draw.line([projected(p) for p in points], fill=color, width=width)


def face(draw, points, fill, edge=BLUE, width=2):
    draw.polygon([projected(p) for p in points], fill=fill, outline=edge, width=width)


def box(draw, center, dims, colors, edge=BLUE):
    x, y, z = center
    a, b, c = (p/2 for p in dims)
    face(draw, [(x-a,y-b,z+c),(x+a,y-b,z+c),(x+a,y+b,z+c),(x-a,y+b,z+c)], colors[0], edge)
    face(draw, [(x-a,y+b,z+c),(x+a,y+b,z+c),(x+a,y+b,z-c),(x-a,y+b,z-c)], colors[1], edge)
    face(draw, [(x+a,y+b,z+c),(x+a,y-b,z+c),(x+a,y-b,z-c),(x+a,y+b,z-c)], colors[2], edge)


def dotted(draw, start, end, color=EDGE):
    for index in range(0, 22, 2):
        ts = (index/22, (index+1)/22)
        draw.line([tuple(a + t*(b-a) for a,b in zip(start,end)) for t in ts], fill=color, width=2)


def annotate(draw, x, y, number, title, target, note=None):
    draw.line([(x+14,y+14),(x+14,(target[1]+y+14)/2),(target[0],(target[1]+y+14)/2),target], fill=EDGE, width=2)
    draw.ellipse((target[0]-4,target[1]-4,target[0]+4,target[1]+4), fill=CYAN)
    draw.rounded_rectangle((x,y,x+31,y+31), radius=6, fill=BLUE)
    label(draw,(x+7,y+3),number,18,WHITE,True)
    rect = (x+38,y-3,x+43+29*len(title),y+35)
    draw.rectangle(rect, fill=WHITE)
    label(draw,(x+40,y+1),title,25,INK,True)
    if note:
        label(draw,(x+40,y+36),note,19,MUTED)


def rotor(draw, x, z):
    # OpenVSP nominal hover disk center and 1.02 m diameter.
    circle = [(x+.51*cos(i*pi/64),.51*sin(i*pi/64),z) for i in range(129)]
    face(draw,circle,"#e7f4f6","#77acb8",2)
    face(draw, [(x-.015,-.49,z),(x+.022,-.49,z),(x+.022,.49,z),(x-.015,.49,z)], "#2d7b91", BLUE)
    box(draw, (x,0,z), (.065,.065,.026), ("#82afbb","#35768a","#255a70"))


def main(output):
    image = Image.new("RGB",(WIDTH,HEIGHT), BG)
    draw = ImageDraw.Draw(image)
    label(draw,(44,32),"纵列双旋翼升力体与可换模块",46,INK,True)
    label(draw,(46,94),"构型示意图   基于 OpenVSP 外形站位及 OpenSCAD 模块接口",25,MUTED)
    draw.rounded_rectangle((35,151,1141,835), radius=15, fill=WHITE, outline="#d5e3e9", width=2)
    draw.rounded_rectangle((1156,151,1734,835), radius=15, fill=WHITE, outline="#d5e3e9", width=2)

    for a,b in [((.23,-.16,.11),(.23,-.16,-.18)),((1.07,.16,.11),(1.07,.16,-.18)),
                ((.40,.15,.17),(.40,.52,.17)),((.90,.15,.17),(.90,.52,.17)),
                ((.30,0,.40),(.30,0,.52)),((1.,0,.40),(1.,0,.68))]:
        dotted(draw,projected(a),projected(b))

    # Offset only the detachable module for clarity. Housing section heights use OpenVSP.
    rounded = [(x,y,z) for x,y,z in [
        (.20,-.16,-.17),(.24,-.185,-.17),(1.04,-.185,-.17),(1.08,-.16,-.17),
        (1.08,.16,-.17),(1.04,.185,-.17),(.24,.185,-.17),(.20,.16,-.17)]]
    face(draw,[(x,y,z-.065) for x,y,z in rounded],"#56949b",CYAN,2)
    face(draw,rounded,"#a9d6d9",CYAN,2)
    for y in (-.13,.13):
        line3(draw,[(.265,y,-.167),(1.015,y,-.167)],"#76b1ba",3)

    rotor(draw,1.,.80)
    rotor(draw,.30,.64)
    for x,z in ((.30,.61),(1.,.77)):
        box(draw,(x,0,z-.082),(.145,.13,.085),("#f4d1a6","#c48451","#a75a2b"),OCHRE)
        box(draw,(x,0,z-.138),(.17,.18,.027),("#95b6c4","#4e7d93","#376279"))
        dotted(draw,projected((x,0,z-.143)),projected((x,0,.36)))

    # Loft envelope simplified from the OpenVSP six-station rounded rectangular body.
    sections = [(0,0,.204,.204),(.182,.13,.15,.31),(.364,.19,.11,.35),(.936,.19,.11,.35),
                (1.144,.12,.15,.31),(1.30,0,.249,.249)]
    top = [(x,-w,zt) for x,w,zb,zt in sections] + [(x,w,zt) for x,w,zb,zt in reversed(sections)]
    face(draw, top, "#9ec2d0")
    for i in (0,1,3,4):
        a,b = sections[i],sections[i+1]
        face(draw,[(a[0],a[1],a[3]),(b[0],b[1],b[3]),(b[0],b[1],b[2]),(a[0],a[1],a[2])],"#6498ae")
    face(draw,[(.364,.19,.35),(.936,.19,.35),(.936,.19,.11),(.364,.19,.11)],"#204960")
    face(draw,[(.34,-.14,.25),(.49,-.28,.25),(.79,-.28,.24),(.95,-.14,.23)],"#6e9caf")
    face(draw,[(.35,.14,.25),(.49,.28,.25),(.79,.28,.24),(.96,.14,.23)],"#9cbecb")
    for y in (-.11,.11):
        face(draw,[(1.12,y,.24),(1.17,y*1.48,.37),(1.26,y*1.48,.37),(1.28,y,.24)],"#6693a9")

    for x in (.43,.86):
        line3(draw,[(x,.05,.125),(x,.19,.125),(x,.50,.125)],"#acc1ca",8)
    box(draw,(.65,.54,.239),(.56,.31,.23),("#f7deb2","#d89654","#c37a3e"),OCHRE)
    box(draw,(.65,.695,.193),(.08,.015,.028),("#f2ce9f","#8c4a28","#a35d31"),OCHRE)

    annotate(draw,64,197,"1","前倾转短舱",projected((.30,.00,.555)))
    annotate(draw,822,199,"2","后倾转短舱",projected((1.,.00,.715)))
    annotate(draw,65,632,"3","升力体与融合边条",projected((.23,.145,.22)))
    annotate(draw,811,689,"4","侧抽货舱",projected((.82,.67,.23)), "沿 +Y 方向移出")
    annotate(draw,343,763,"5","腹下气垫模块",projected((.66,.16,-.195)))
    label(draw,(62,784),"机头 ←          +X 向机尾",19,MUTED)

    label(draw,(1185,177),"局部剖视示意",34,INK,True)
    label(draw,(1186,231),"A   整舱同轴倾转",25,BLUE,True)
    draw.line((1220,367,1657,367), fill=EDGE, width=2)
    draw.rounded_rectangle((1258,296,1588,389),radius=9,fill="#edf4f7",outline=BLUE,width=3)
    draw.rounded_rectangle((1350,310,1498,371),radius=5,fill="#f7dfc1",outline=OCHRE,width=3)
    draw.rectangle((1415,271,1435,311), fill="#6498ae",outline=BLUE,width=2)
    draw.line((1425,267,1425,379), fill=OCHRE, width=3)
    draw.ellipse((1277,329,1327,379),fill="#87acbc",outline=BLUE,width=3)
    draw.ellipse((1520,329,1570,379),fill="#87acbc",outline=BLUE,width=3)
    label(draw,(1202,402),"外架 / 横向支承",20,MUTED)
    label(draw,(1450,402),"电机–桨轴共线",20,MUTED)
    draw.line((1185,449,1699,449),fill="#d7e5eb",width=2)
    label(draw,(1186,475),"B   外置挥舞铰构想",25,BLUE,True)
    draw.rectangle((1222,549,1355,583), fill="#6693a9",outline=BLUE,width=3)
    draw.polygon([(1341,549),(1386,520),(1410,563),(1368,592)],fill="#e7b782",outline=OCHRE,width=3)
    draw.line((1354,586,1400,519),fill=OCHRE,width=5)
    draw.rectangle((1413,548,1469,583),fill="#9dc1ce",outline=BLUE,width=3)
    draw.ellipse((1467,543,1511,587),fill="#6eafb0",outline=CYAN,width=3)
    draw.polygon([(1510,551),(1657,545),(1679,559),(1655,575),(1510,575)],fill="#9dc1ce",outline=BLUE,width=3)
    draw.line((1367,593,1367,617,1292,617),fill=EDGE,width=2)
    draw.line((1488,586,1488,618,1542,618),fill=EDGE,width=2)
    label(draw,(1190,629),"斜置铰与推力轴承",20,MUTED)
    label(draw,(1501,629),"挥舞铰",20,MUTED)
    draw.line((1185,674,1699,674),fill="#d7e5eb",width=2)
    label(draw,(1186,711),"按名义悬停站位绘制，分解偏移仅用于辨识。",20,MUTED)
    label(draw,(1186,748),"双万向节传动作为比较路线，见图 2a。",20,MUTED)
    label(draw,(44,855),"几何来源  tandem_tilt_lifting_body.vspscript  /  evtol-concept.scad",22,MUTED)
    output.parent.mkdir(parents=True,exist_ok=True)
    image.save(output,dpi=(280,280))


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("output",type=Path)
    main(parser.parse_args().output)

