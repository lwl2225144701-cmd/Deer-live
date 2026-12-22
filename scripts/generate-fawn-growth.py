"""Rebuild both skinned deer from the live fawn. Run from the repository root with NumPy."""
import argparse
import json
import struct
from pathlib import Path

import numpy as np


MODELS = Path("godot/assets/world3d/models")


def smooth(a, b, v):
    t = np.clip((v - a)/(b - a), 0, 1)
    return t*t*(3-2*t)


def unit(v):
    return v / np.maximum(1e-9, np.linalg.norm(v, axis=-1, keepdims=True))


def grow(points, age):
    # Fawn proportions give way to a deeper barrel, a ruff and a longer muzzle.
    # Evaluate the same continuous field at the rig origins and skin vertices.
    x, y, z = points.T
    chest = smooth(.36, .59, y) * (1-smooth(.8, .93, y))
    neck = smooth(.06, .235, z) * chest
    head = smooth(.82, .945, y)
    ear = smooth(1.022, 1.089, y) * smooth(.04, .083, abs(x))
    torso = chest * (1-smooth(.08, .23, z))
    cheek = np.exp(-((z-.325)/.060)**2 - ((y-.917)/.058)**2)
    ridge = np.exp(-((z-.428)/.055)**2 - ((y-.955)/.042)**2)
    shoulder = np.exp(-((z-.113+.27*(y-.65))/.086)**2 - ((y-.66)/.123)**2)
    haunch = np.exp(-((z+.337)/.084)**2 - ((y-.655)/.15)**2)
    # Increase the cannon and fetlock section around each leg, not the stance width.
    leg = (1-smooth(.34, .51, y))*smooth(.0, .075, y)
    front = z > -.18
    side = np.sign(x)
    axis_z = np.where(front, .092-.02*side, -.482+.021*side) + .095*y
    return np.column_stack((
        x * (1 + age*(.32+.16*torso+.28*neck-.09*head+.31*ear
                      +.093*shoulder+.090*haunch+.124*cheek-.06*ridge)) + age*leg*.33*(x-side*.078),
        y + age*(-.013*ear+.010*ridge+.155*np.minimum(y, .88) + .105*smooth(.53, .83, y)
                 - .032*chest*(1-smooth(.54, .68, y)) + .08*np.maximum(y-.88, 0)),
        z + age*(.355*z-.095*np.maximum(z-.29, 0)+.17*neck*(z-.26)-.013*ear+.24*leg*(z-axis_z))))


def coat(points, age):
    x, y, z = points.T
    mane = smooth(.085, .21, z) * smooth(.43, .65, y) * (1-smooth(.79, .91, y))
    spine = smooth(.745, .825, y) * (1-smooth(.03, .105, abs(x))) * (1-smooth(.13, .24, z))
    flank = smooth(.505, .66, y) * (1-smooth(.79, .94, y))
    blade = np.exp(-((z-.045+.29*(y-.65))/.031)**2 - ((y-.66)/.108)**2)
    shade = .10 + .22*flank + .31*mane + .33*spine + .103*blade
    brow = np.exp(-((y-.965)/.037)**2-((z-.37)/.049)**2)
    shade = np.minimum(.80, shade+.24*brow)
    return 1 - age * np.outer(shade, [1, 1.12, 1.16])


def eyes(origins, age):
    """Concentric cornea, lash line and eyelids. Only the outer rim stays on the skull."""
    pos, normal, tint, coords, bones, weights, indices = [], [], [], [], [], [], []
    count = 22
    # Radius, projection, lid height, skin weight to the eye bone, linear tint.
    rings = [
        (.33, .0115, 1., 1., (.012, .005, .003)),
        (.65, .009, 1., 1., (.070, .025, .007)),
        (1., .004, 1., 1., (.013, .005, .003)),
        (1.05, .006, 1.16, 1., (.021, .007, .004)),
        (1.14, .006, 1.26, .77, (.115, .043, .015)),
        (1.25, .003, 1.36, .37, (.41, .185, .068)),
        (1.40, -.005, 1.52, 0., (.65, .38, .16)),
    ]
    for side, eye in [(1, 16), (-1, 17)]:
        center = origins[eye]
        out = unit(np.array([.84*side, .31, .44]))
        along = unit(np.array([-.44*side, 0., .84]))
        vertical = np.cross(along, out)*side
        scale = .79+.10*age
        start = len(pos)
        for j, (r, depth, height, follow, rgb) in enumerate([(0., .013, 1., 1., (.005,.002,.001))] + rings):
            for k in range(count if j else 1):
                theta = 2*np.pi*k/count
                x = r*np.cos(theta)
                y = r*np.sin(theta) * (1-.39*np.cos(theta)**2)
                # Outer canthus slightly higher than the tear duct.
                h = .018*y*height - .004*x
                inset = depth - .003*x*x - .0015*y*y + .0015*max(0., y)
                point = .0365*x*along + h*vertical + inset*out
                pos.append(center + point*scale)
                normal.append(unit(out + along*(.54*x) + vertical*(.94*y if j <= 3 else .29*y)))
                tint.append(rgb)
                coords.append([.5+x*.5, .5+y*.5])
                bones.append([eye, 3, 0, 0])
                weights.append([follow, 1-follow, 0., 0.])
                if j:
                    a = start+1+(j-1)*count+k
                    b = start+1+(j-1)*count+(k+1)%count
                    # along cross vertical points inward on the left side.
                    face = [start,a,b] if j == 1 else [a-count,a,b, a-count,b,b-count]
                    indices.extend(face[::-1] if side > 0 else face)
    return pos, normal, tint, coords, bones, weights, indices


def rhinarium(age):
    """Rounded triangular nose pad, inset nostrils and a shallow central groove."""
    pos, normal, tint, coords, indices = [], [], [], [], []
    center = grow(np.array([[0., .902, .506]]), age)[0]
    scale = .77 + .13*age
    count = 24
    for j, r in enumerate([0., .33, .57, .72, .87, 1., 1.02, .82]):
        for k in range(count if j else 1):
            theta = k*2*np.pi/count
            x, y = r*np.cos(theta), r*np.sin(theta)
            hollow = np.exp(-((abs(x)-.615)/.17)**2-((y-.10)/.33)**2)
            split = np.exp(-(x/.077)**2) * max(0., -y)
            z = [.025,.024,.022,.020,.016,.010,-.001,-.018][j]
            pad = [.039*x*(1+.28*y), .0245*y+.002*x*x,
                   z-.007*hollow-.004*split-.004*y]
            pos.append(center+scale*np.array(pad))
            normal.append(unit(np.array([.88*x, y+.15, [1.,1.,.93,.83,.61,.37,0.,-.7][j]])))
            tint.append(np.array([.029,.016,.012])*(1-.94*hollow))
            coords.append([.5+x*.5, .5+y*.5])
            if j:
                a = 1+(j-1)*count+k
                b = 1+(j-1)*count+(k+1)%count
                indices.extend([0,a,b] if j == 1 else [a-count,a,b, a-count,b,b-count])
    return pos, normal, tint, coords, indices


def antlers(age):
    positions, normals, colors, uv, faces = [], [], [], [], []
    pedicle = grow(np.array([[.039, 1.031, .330]]), age)[0]

    def beam(side, rings, sides):
        base = len(positions)
        centers = np.array(rings)[:, :3] * ([.93, .86, .93] if age == 1 else [1.03, .94, 1.10]) + pedicle
        centers[:, 0] *= side
        centers[:, 1] += side * (centers[:, 1]-pedicle[1])**2 * .033
        radii = np.array(rings)[:, 3]
        # Keep the grain running along the entire antler, even around the crown.
        distance = np.r_[0., np.cumsum(np.linalg.norm(np.diff(centers, axis=0), axis=1))]
        axes = unit(np.gradient(centers, axis=0))
        slope = np.gradient(radii)/np.linalg.norm(np.gradient(centers, axis=0), axis=1)
        u = np.array([1., 0., 0.])
        for j, (p, t, r) in enumerate(zip(centers, axes, radii)):
            u = unit(u - t*np.dot(t, u))
            v = np.cross(t, u)
            for k in range(sides+1):
                theta = k*2*np.pi/sides
                axis = u*np.cos(theta) + v*np.sin(theta)
                groove = np.sin(4*theta+j*.12)
                positions.append(p + axis*r*(1+.044*groove))
                normals.append(unit(axis - t*slope[j] + v*.056*groove))
                uv.append([k/sides, distance[j]])
                tip = 1-smooth(.002, .017, r)
                bark = np.array([.205, .082, .029]) * (.96+.22*groove+.14*np.sin(theta))
                colors.append(bark*(1-tip) + np.array([.89, .69, .43])*tip)
                if j and k < sides:
                    a = base+(j-1)*(sides+1)+k
                    b = a+1
                    faces.extend([a,b,b+sides+1,a,b+sides+1,a+sides+1])
        last = len(positions)-sides-1
        for k in range(1,sides-1):
            faces.extend([last,last+k,last+k+1,base,base+k+1,base+k])

    for side in [-1, 1]:
        if age < 1:
            beam(side, [(0,0,0,.017),(.004,.026,-.003,.021),(.006,.031,-.004,.023),
                        (.009,.038,-.006,.017),(.02,.074,-.019,.015),(.035,.126,-.045,.013),
                        (.047,.17,-.071,.010),(.056,.204,-.095,.006),(.059,.221,-.111,.001)], 12)
            continue
        beam(side, [(0,0,0,.026),(.006,.024,-.003,.031),(.009,.033,-.006,.037),
                    (.014,.044,-.009,.026),(.05,.091,-.024,.029),(.091,.125,-.066,.024),
                    (.14,.161,-.121,.026),(.166,.181,-.151,.023),(.19,.207,-.18,.022),(.224,.263,-.224,.021),
                    (.234,.289,-.238,.021),(.24,.315,-.248,.020),(.244,.345,-.252,.019),(.243,.37,-.251,.018),(.237,.425,-.239,.014),
                    (.231,.447,-.229,.011),(.223,.466,-.217,.009),(.205,.505,-.185,.001)], 10)
        beam(side, [(.042,.081,-.028,.019),(.063,.116,.013,.016),(.081,.161,.039,.012),
                    (.092,.209,.052,.008),(.095,.256,.055,.001)], 7)
        beam(side, [(.126,.152,-.113,.018),(.150,.202,-.111,.017),(.157,.265,-.101,.014),
                    (.156,.321,-.078,.009),(.146,.373,-.046,.001)], 7)
        beam(side, [(.233,.292,-.241,.015),(.264,.346,-.244,.015),(.286,.395,-.233,.013),
                    (.304,.443,-.208,.008),(.308,.48,-.181,.001)], 7)
    return positions, normals, colors, uv, faces


def bake(gltf, append, name, poses):
    # Match the runtime rig, including planted hooves. Avoid redundant channels.
    time = append(np.arange(len(poses))/30, "SCALAR")
    gltf["accessors"][time].update(min=[0.0], max=[(len(poses)-1)/30])
    clip = dict(name=name, channels=[], samplers=[])
    for joint in gltf["skins"][0]["joints"]:
        node = gltf["nodes"][joint]
        for index, kind in enumerate(["translation", "rotation", "scale"]):
            values = np.array([pose[node["name"]][index] for pose in poses], dtype=float)
            assert np.isfinite(values).all()
            default = [[0,0,0], [0,0,0,1], [1,1,1]][index]
            if np.allclose(values, node.get(kind, default), atol=1e-6):
                continue
            if kind == "rotation":
                values = unit(values)
                for i in range(1, len(poses)):
                    if values[i-1] @ values[i] < 0:
                        values[i] *= -1
            output = append(values, "VEC4" if kind == "rotation" else "VEC3")
            clip["channels"].append(dict(sampler=len(clip["samplers"]), target=dict(node=joint, path=kind)))
            clip["samplers"].append(dict(input=time, output=output, interpolation="LINEAR"))
    gltf["animations"] = [clip]


def build(name, age, poses):
    source = (MODELS/"fawn_3d_hero.glb").read_bytes()
    size = struct.unpack_from("<I", source, 12)[0]
    gltf = json.loads(source[20:20+size])
    data = bytearray(source[28+size:])
    accessors, views = gltf["accessors"], gltf["bufferViews"]

    def floats(i):
        a = accessors[i]
        offset = views[a["bufferView"]]["byteOffset"]+a.get("byteOffset", 0)
        width = {"VEC3":3, "VEC4":4, "MAT4":16}[a["type"]]
        return np.frombuffer(data, "<f4", a["count"]*width, offset).reshape(-1, width)

    def append(values, kind="VEC3", component=5126, bounds=False):
        array = np.asarray(values, dtype={5126:"<f4",5123:"<u2",5121:"u1"}[component])
        data.extend(bytes(-len(data)%4))
        a = dict(bufferView=len(views), componentType=component, count=len(array), type=kind)
        if bounds:
            a.update(min=array.min(0).tolist(), max=array.max(0).tolist())
        views.append(dict(buffer=0, byteOffset=len(data), byteLength=array.nbytes))
        data.extend(array.tobytes())
        accessors.append(a)
        return len(accessors)-1

    def ear_vertices(attrs):
        # The two pinnae are separate UV islands weighted to EarL and EarR.
        a = accessors[attrs["JOINTS_0"]]
        dtype = {5121:"u1", 5123:"<u2"}[a["componentType"]]
        offset = views[a["bufferView"]]["byteOffset"]+a.get("byteOffset", 0)
        joints = np.frombuffer(data, dtype, 4*a["count"], offset).reshape(-1, 4)
        return np.any(np.isin(joints, [4,5]) & (floats(attrs["WEIGHTS_0"]) > 0), axis=1)

    mesh = gltf["meshes"][0]
    mesh["name"] = gltf["nodes"][0]["name"] = name
    for primitive in mesh["primitives"]:
        material = gltf["materials"][primitive["material"]]["name"]
        if material in ("Eye_Glossy", "Nose"):
            continue  # Rebuilt below around the transformed eye pivots.
        attrs = primitive["attributes"]
        p = floats(attrs["POSITION"]).astype(float)
        new = grow(p, age)
        jac = np.stack([(grow(p+e, age)-new)*1e5 for e in np.eye(3)*1e-5], axis=1)
        normal = floats(attrs["NORMAL"]).copy()
        floats(attrs["NORMAL"])[:] = unit((np.linalg.inv(jac) @ normal[...,None])[...,0])
        floats(attrs["POSITION"])[:] = new
        bounds = new.astype("f")
        accessors[attrs["POSITION"]].update(min=bounds.min(0).tolist(), max=bounds.max(0).tolist())
        if material == "Dappled_Coat":
            attrs["COLOR_0"] = append(coat(p, age))
            # Undeformed side coordinates keep facial markings stable while chewing.
            uv = p[:, [2, 1]].copy()
            ear = ear_vertices(attrs)
            x, y, _ = p[ear].T
            u, v = np.abs(x)-.055, y-1.02
            uv[ear, 0] = (.835*u-.55*v-.002)/.041
            uv[ear, 1] = 3 + (.55*u+.835*v-.075)/.085
            attrs["TEXCOORD_1"] = append(uv, "VEC2")

    skin = gltf["skins"][0]
    inverse = skin["inverseBindMatrices"]
    # Joint numbers below are indices in the skin, not node indices.
    names = [gltf["nodes"][i]["name"] for i in skin["joints"]]
    assert [names[i] for i in (3,4,5,16,17)] == ["Head","EarL","EarR","EyeL","EyeR"]
    origins = grow(-floats(inverse)[:,12:15], age)
    floats(inverse)[:,12:15] = -origins
    parent = {c:i for i,node in enumerate(gltf["nodes"]) for c in node.get("children", [])}
    by_node = dict(zip(skin["joints"], origins))
    for i, p in by_node.items():
        gltf["nodes"][i]["translation"] = (p-by_node.get(parent.get(i), 0)).tolist()

    def detail(geometry, material, skin_weights=None):
        pos, normals, colors, uv, indices = geometry
        joints, weights = skin_weights or ([[3,0,0,0]]*len(pos), [[1,0,0,0]]*len(pos))
        attrs = dict(POSITION=append(pos, bounds=True), NORMAL=append(normals), COLOR_0=append(colors),
                     TEXCOORD_0=append(uv, "VEC2"), JOINTS_0=append(joints, "VEC4", 5121),
                     WEIGHTS_0=append(weights, "VEC4"))
        return dict(attributes=attrs, indices=append(indices, "SCALAR", 5123), material=material)

    gltf["materials"].append(dict(name="Antler", pbrMetallicRoughness=dict(metallicFactor=0, roughnessFactor=.66)))
    materials = {m["name"]: i for i, m in enumerate(gltf["materials"])}
    primitives = mesh["primitives"]
    for i, prim in enumerate(primitives):
        mat = prim["material"]
        if mat == materials["Eye_Glossy"]:
            pos, norm, color, uv, bones, weights, faces = eyes(origins, age)
            primitives[i] = detail((pos,norm,color,uv,faces), mat, (bones, weights))
        elif mat == materials["Nose"]:
            primitives[i] = detail(rhinarium(age), mat)
        else:
            continue
        gltf["materials"][mat]["pbrMetallicRoughness"].pop("baseColorTexture", None)
    primitives.append(detail(antlers(age), materials["Antler"]))
    assert sum(accessors[p["indices"]]["count"] for p in primitives) <= 36000
    if poses:
        bake(gltf, append, "AntlerSweep" if age == 1 else "AntlerJab", poses)
    data.extend(bytes(-len(data)%4))
    gltf["buffers"][0]["byteLength"] = len(data)
    js = json.dumps(gltf, separators=(",", ":")).encode()
    js += b" "*(-len(js)%4)
    header = struct.pack("<4sIIII", b"glTF", 2, 28+len(js)+len(data), len(js), 0x4E4F534A)
    (MODELS/(name+".glb")).write_bytes(header+js+struct.pack("<II",len(data),0x004E4942)+data)
    print(name, sum(accessors[p["indices"]]["count"] for p in mesh["primitives"])//3, "triangles")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clips", type=Path, help="JSON from fawn_growth_preview.gd")
    clips = parser.parse_args().clips
    takes = json.loads(clips.read_text()) if clips else {}
    build("fawn_3d_yearling", .48, takes.get("yearling"))
    build("fawn_3d_stag", 1, takes.get("stag"))
