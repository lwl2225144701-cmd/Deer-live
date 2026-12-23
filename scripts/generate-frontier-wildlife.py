"""Build the articulated wildlife meshes. Run from the project root with NumPy.

Metres, Y up, local +Z faces the snout. Rings describe anatomical sections from
rump to nose. Every mesh is painted at its vertices and shares material slots.
"""
import argparse
import json
import math
import random
import struct
from pathlib import Path

import numpy as np

OUT = Path("godot/assets/world3d/models")
TAU = math.tau


def pigment(hex_color):
    return (np.array(bytes_to_rgb(hex_color)) / 255.0) ** 2.2


def bytes_to_rgb(color):
    return list(bytes.fromhex(color))


def unit(v):
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-10)


class Model:
    def __init__(self, name):
        self.name = name
        self.rng = random.Random(3457)
        self.parts = {}
        self.origins = {}

    def part(self, name, origin=(0, 0, 0), parent=None):
        self.active = name
        self.origins[name] = (np.array(origin, dtype=float), parent)
        self.parts[name] = {}

    def surface(self, vertices, triangles, color, material="Coat"):
        coords = np.asarray(vertices, dtype=float)
        colors = np.broadcast_to(pigment(color), coords.shape) if isinstance(color, str) else np.array(color)
        pos, faces, tints = self.parts[self.active].setdefault(material, ([], [], []))
        faces.extend(np.array(triangles).reshape(-1, 3) + len(pos))
        pos.extend(coords - self.origins[self.active][0])
        tints.extend(colors)

    def rings(self, rows, n, coat, material="Coat", power=1.0):
        verts, tris, shades = [], [], []
        for j, (z, y, rx, ry) in enumerate(rows):
            for k in range(n):
                a = TAU * k / n
                x, h = math.cos(a), math.sin(a)
                verts.append([rx * math.copysign(abs(x)**power, x), y + ry * math.copysign(abs(h)**power, h), z])
                shades.append(coat(z, h, x) * self.rng.uniform(0.92, 1.08))
                if j:
                    p, q = (j-1)*n + k, (j-1)*n + (k+1) % n
                    tris.extend([p, q, q+n, p, q+n, p+n])
        end = (len(rows)-1)*n
        for i in range(1, n-1):
            tris.extend([0, i+1, i, end, end+i, end+i+1])
        self.surface(verts, tris, shades, material)

    def tube(self, path, radii, color, n=8, material="Coat", ratio=1.0):
        points = np.array(path, dtype=float)
        verts, faces, shades = [], [], []
        a = np.array([1., 0., 0.])
        for j, (v, r) in enumerate(zip(points, radii)):
            t = unit(points[min(j+1, len(points)-1)] - points[max(j-1, 0)])
            if abs(t @ a) > .985:
                a = np.array([0., 0., 1.])
            b = unit(np.cross(t, a))
            a = np.cross(b, t)
            for i in range(n):
                theta = TAU*i/n
                verts.append(v + r*(math.cos(theta)*a + math.sin(theta)*ratio*b))
                shades.append(pigment(color) * self.rng.uniform(.87, 1.13))
                if j > 0:
                    p, q = (j-1)*n + i, (j-1)*n + (i+1) % n
                    faces.extend([p,q,q+n, p,q+n,p+n])
        end = (len(points)-1)*n
        for i in range(1, n-1):
            faces.extend([0, i+1, i, end, end+i, end+i+1])
        self.surface(verts, faces, shades, material)

    def oval(self, center, radius, color, material="Coat", n=10, lat=6):
        verts, faces = [], []
        for j in range(lat+1):
            b = math.pi*((j+.015)/(lat+.03) - .5)
            for i in range(n):
                a = TAU*i/n
                verts.append(np.array(center)+np.array(radius)*[math.cos(a)*math.cos(b), math.sin(a)*math.cos(b), math.sin(b)])
                if j:
                    p, q = (j-1)*n+i, (j-1)*n+(i+1)%n
                    faces.extend([p,q,q+n,p,q+n,p+n])
        self.surface(verts, faces, color, material)

    def write(self, out, texture=None):
        doc = dict(asset=dict(version="2.0", generator="DeerLive woodland fauna"), nodes=[], meshes=[],
                   scene=0, scenes=[dict(nodes=[])], materials=[], accessors=[], bufferViews=[])
        data = bytearray()
        ids, materials = {}, {}
        tris = 0

        def pack(arr, kind):
            data.extend(bytes(-len(data) % 4))
            index = kind == "SCALAR"
            a = np.asarray(arr, dtype="<u2" if index else "<f4")
            assert np.isfinite(a).all()
            doc["bufferViews"].append(dict(buffer=0, byteOffset=len(data), byteLength=a.nbytes, target=34963 if index else 34962))
            doc["accessors"].append(dict(bufferView=len(doc["bufferViews"])-1, count=len(a), type=kind,
                                         min=a.min(axis=0).reshape(-1).tolist(), max=a.max(axis=0).reshape(-1).tolist(),
                                         componentType=5123 if index else 5126))
            data.extend(a.tobytes())
            return len(doc["accessors"])-1

        if texture is not None:
            # A single embedded JPEG is shared by the moving joints.
            data.extend(texture)
            doc["bufferViews"].append(dict(buffer=0, byteOffset=0, byteLength=len(data)))
            doc["images"] = [dict(bufferView=0, mimeType="image/jpeg")]
            doc["textures"] = [dict(source=0)]

        for name, parts in self.parts.items():
            origin, parent = self.origins[name]
            ids[name] = len(doc["nodes"])
            if parent is None:
                doc["scenes"][0]["nodes"].append(ids[name])
            else:
                doc["nodes"][ids[parent]].setdefault("children", []).append(ids[name])
                origin = origin - self.origins[parent][0]
            node = dict(name=name, translation=origin.tolist())
            doc["nodes"].append(node)
            if not parts:
                continue
            mesh = dict(name=name, primitives=[])
            node["mesh"] = len(doc["meshes"])
            doc["meshes"].append(mesh)
            for mat, (verts, faces, colors) in parts.items():
                if mat not in materials:
                    materials[mat] = len(materials)
                    rough = {"Eye_Glossy": .12, "Nose": .32, "Scales": .49, "Ivory": .49}.get(mat, .87)
                    doc["materials"].append(dict(name=mat, pbrMetallicRoughness=dict(metallicFactor=0, roughnessFactor=rough)))
                p, f = np.array(verts), np.array(faces)
                assert 0 <= f.min() and f.max() < len(p) < 65535
                a, b, c = p[f].transpose(1, 0, 2)
                cross = np.cross(b-a, c-a)
                normals = np.zeros_like(p)
                for i in range(3):
                    np.add.at(normals, f[:, i], cross)
                normals = unit(normals)
                normals[np.linalg.norm(normals, axis=1)<.5] = [0, 1, 0]
                attrs = dict(POSITION=pack(p, "VEC3"), NORMAL=pack(normals, "VEC3"),
                             COLOR_0=pack(np.clip(colors, 0, 1), "VEC3"))
                if mat == "Fur" and texture is not None:
                    uv = np.array(self.uv[name])
                    assert uv.shape == (len(p), 2) and np.all((0 <= uv) & (uv <= 1))
                    attrs["TEXCOORD_0"] = pack(uv, "VEC2")
                    doc["materials"][materials[mat]]["pbrMetallicRoughness"]["baseColorTexture"] = dict(index=0)
                mesh["primitives"].append(dict(attributes=attrs, indices=pack(f.flatten(), "SCALAR"), material=materials[mat]))
                tris += len(f)
        data.extend(bytes(-len(data) % 4))
        doc["buffers"] = [dict(byteLength=len(data))]
        raw = json.dumps(doc, separators=(",", ":")).encode()
        raw += b" "*(-len(raw) % 4)
        header = struct.pack("<4sIII4s", b"glTF", 2, 28+len(raw)+len(data), len(raw), b"JSON")
        (out / (self.name + "_3d.glb")).write_bytes(header+raw+struct.pack("<I4s",len(data),b"BIN\0")+data)
        print(self.name, tris, "triangles,", len(data)//1024, "KiB")


def boar(out, young=False):
    m = Model("piglet" if young else "boar")
    m.part("Barrel")
    base, shadow, light = (("b07442","6e3e28","f6cc8c") if young else ("795843","392c27","bc9671"))
    def coat(z,h,x):
        shade = pigment(base)*(.75+.23*h)
        if young and abs(h)<.86 and abs(z)<.47:
            stripe = math.cos(16*h+z*2.6+.37*math.sin(15*z))
            shade = pigment(light) if stripe>.27 else pigment(shadow)*1.55
        if h < -.49:
            shade = .67*shade+.33*pigment(light)
        if not young and h > .68:
            shade = .45*shade+.55*pigment(shadow)
        return shade
    rows = [(-.68,.52,.035,.046),(-.64,.525,.129,.143),(-.58,.53,.197,.217),(-.49,.535,.229,.258),
            (-.33,.554,.25,.275),(-.14,.559,.255,.29),(.04,.56,.263,.30),(.19,.57,.262,.314),
            (.285,.579,.239,.301),(.37,.56,.224,.269),(.46,.544,.198,.227),(.52,.528,.164,.171),(.57,.51,.091,.12)]
    m.rings(rows,48 if young else 32,coat)
    # Broken ridge of guard hairs, swept from the poll towards the haunches.
    for i in range(50 if young else 212):
        z = m.rng.uniform(-.56,.42)
        x = m.rng.uniform(-.085,.085)
        y = np.interp(z,[r[0] for r in rows],[r[1]+r[3] for r in rows]) - x*x*2.92
        l = m.rng.uniform(.012,.063)*(.28 if young else (.50+.45*math.sin(3*z+.7)))
        m.tube([(x,y-.035,z),(x,y+.014,z-.026),(x*1.18,y+l,z-.064-l*.57)], [.016,.011,.0006],
               m.rng.choice([base,shadow,shadow,light]),3)
    for k in (-1,1):
        # Metacarpus, fetlock, dewclaws and paired hoof tips.
        for front in (False,True):
            z = .244 if front else -.45
            x = k*.144
            m.part(("Front" if front else "Back")+("L" if k<0 else "R"),(x,.549,z),"Barrel")
            m.tube([(x,.687,z),(x,.54,z),(x,.37,z+(-.02 if front else .049)),(x,.29,z+(.02 if front else .08)),
                    (x,.173,z+(.01 if front else -.036)),(x,.08,z+.03),(x,.044,z+.05)],
                   [.065,.118,.105,.07,.044,.039,.031],base,12,ratio=1.26)
            for side in (-1,1):
                m.tube([(x+side*.018,.085,z+.031),(x+side*.023,.033,z+.056),(x+side*.024,.007,z+.076)],
                       [.02,.029,.026],"302824",8,ratio=1.64)
    m.part("Brush",(0,.664,-.589),"Barrel")
    m.tube([(0,.67,-.57),(.02,.628,-.71),(.035,.534,-.744),(.041,.415,-.757),(.03,.34,-.789)],
           [.025,.018,.013,.029,.001],shadow,7)
    m.part("Poll",(0,.58,.347),"Barrel")
    m.rings([(.30,.551,.144,.153),(.399,.556,.217,.211),(.49,.538,.211,.19),(.581,.51,.182,.162),
             (.654,.477,.155,.131),(.724,.421,.113,.106),(.81,.394,.085,.079),(.87,.384,.083,.068)],
            26,lambda z,h,x: pigment(light if h<-.73 or abs(h-.48)<.10 else base)*(.72+.19*h+.21*x*x))
    m.oval((0,.384,.872),(.091,.067,.031),"946760" if young else "503935","Nose",16)
    m.tube([(0,.345,.718),(0,.32,.813),(0,.327,.86)],[.104,.077,.04],shadow,12,ratio=.27)
    for k in (-1,1):
        m.oval((.043*k,.392,.899),(.019,.013,.006),"231a19","Nose")
        m.oval((k*.176,.571,.599),(.022,.02,.024),"1b1411","Eye_Glossy")
        m.oval((k*.192,.58,.611),(.005,.005,.005),"f4dfbc","Eye_Glossy",6,4)
        m.tube([(.192*k,.58,.544),(.172*k,.605,.588),(.135*k,.598,.64)],[.022,.018,.008],light)
        if not young:
            m.tube([(.099*k,.352,.686),(.145*k,.368,.714),(.164*k,.401,.716),(.173*k,.452,.685)],
                   [.021,.023,.016,.0005],"e6d7ab",8,"Ivory")
        m.part("EarL" if k<0 else "EarR",(.135*k,.666,.456),"Poll")
        m.tube([(.129*k,.637,.47),(.186*k,.73,.451),(.238*k,.822,.416),(.25*k,.876,.365)],
               [.06,.082,.052,.001],shadow,10,ratio=.42)
        m.tube([(.141*k,.683,.488),(.188*k,.735,.479),(.238*k,.81,.41)],
               [.039,.052,.001],"a87963",8,ratio=.27)
    m.write(out)


def crocodile(out):
    m = Model("crocodile")
    m.part("Barrel")
    def hide(z,h,x):
        if h<-.44:
            return pigment("bdad7d")
        return pigment("696d47" if math.sin(21*z+3*h)>.1 else "4b5640")*(.9+.14*h)
    rows = [(-.74,.193,.165,.127),(-.61,.2,.237,.158),(-.43,.213,.29,.181),(-.21,.223,.317,.191),
            (.00,.221,.304,.19),(.21,.228,.249,.169),(.38,.217,.211,.145),(.495,.211,.179,.126)]
    m.rings(rows,24,hide,"Scales",.79)
    def armour(z,y,x,s,peak):
        m.tube([(x,y-.012,z+s*.45),(x,y+.014,z),(x,y+peak,z-s*.55)],[s*.39,s*.32,.001],
               m.rng.choice(["78805a","62694b","444a39","87805a"]),5,"Scales",.73)
    for j in range(14):
        z = -.684 + j*.081
        rx, y, ry = [np.interp(z,[r[0] for r in rows],[r[k] for r in rows]) for k in [2,1,3]]
        for k in (-.78,-.52,-.25,0,.25,.52,.78):
            armour(z,y+ry*(1-abs(k)**2.53)**.395,k*rx,.085,.051 if abs(k)<.62 else .03)
    # The tail is a kinematic chain with overlapping joints and two ridges.
    for i in range(7):
        z = -.685-i*.196
        y = .183-i*.015
        w = .193-i*.025
        h = .141-i*.018
        m.part("Tail%d"%i,(0,y,z),"Barrel" if not i else "Tail%d"%(i-1))
        m.rings([(z-.235,y-.017,.004 if i==6 else w-.029,.006 if i==6 else h-.019),
                 (z-.135,y-.01,w-.014,h-.009),(z,y,w,h),(z+.045,y,w*.92,h*.88)],14,hide,"Scales")
        for k in (-1,1):
            for j in range(3):
                armour(z-j*.068,y+h-.012-j*.011,k*w*.37,min(.08,w),h*.58)
    for k in (-1,1):
        for front in (True,False):
            z = .225 if front else -.526
            s = -1 if front else 1
            m.part(("Front" if front else "Back")+("L" if k<0 else "R"),(k*.22,.201,z),"Barrel")
            m.tube([(k*.174,.226,z),(k*.31,.164,z+.036*s),(k*.409,.103,z+.13*s),
                    (k*.384,.051,z+.012*s),(k*.408,.03,z-.02*s)],
                   [.073,.081,.063,.04,.029],"5e6143",10,"Scales")
            for finger in range(4):
                x = k*(.39+.024*(finger-1))
                m.tube([(k*.394,.037,z),(x,.02,z+.062),(x+k*.02*(finger-1),.012,z+.118-.013*abs(finger-1))],
                       [.024,.015,.004],"6b694a",5,"Scales")
    m.part("Skull",(0,.21,.379),"Barrel")
    m.rings([(.33,.249,.157,.099),(.475,.253,.203,.116),(.55,.243,.194,.104),(.642,.231,.151,.082),
             (.731,.212,.131,.066),(.96,.197,.10,.048),(1.041,.199,.103,.051),(1.094,.193,.08,.047),(1.117,.188,.017,.035)],
            24,hide,"Scales",.76)
    for k in (-1,1):
        m.oval((k*.123,.311,.59),(.05,.056,.076),"797653","Scales")
        m.oval((k*.147,.336,.627),(.023,.022,.027),"ce993d","Eye_Glossy")
        m.oval((k*.159,.339,.642),(.009,.019,.011),"15180f","Eye_Glossy")
        m.oval((k*.059,.243,1.055),(.024,.018,.036),"54543a","Scales")
        m.oval((k*.059,.26,1.057),(.01,.006,.015),"191d16","Nose")
        for i in range(16):
            z = .623+i*.029
            w = .135-.086*(z-.66)
            m.tube([(k*w,.165,z),(k*w,.121+.011*math.sin(i*1.7),z+.003)],[.011,.001],"e1d7ae",5,"Ivory")
    m.part("Mandible",(0,.162,.535),"Skull")
    m.rings([(.412,.159,.137,.062),(.553,.142,.174,.06),(.7,.121,.131,.045),
             (.925,.115,.095,.039),(1.058,.119,.09,.032),(1.104,.12,.028,.021)],18,
            lambda z,h,x: pigment("95766a" if h>.6 else "b0a173"),"Scales",.73)
    for k in (-1,1):
        for i in range(11):
            z = .659+i*.04
            x = k*(.124-.086*(z-.66))
            m.tube([(x,.143,z),(x,.18+.009*math.sin(i),z)],[.01,.001],"ead9a6",5,"Ivory")
    m.write(out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=OUT)
    dest = parser.parse_args().output
    dest.mkdir(parents=True, exist_ok=True)
    boar(dest)
    boar(dest, True)
    crocodile(dest)
