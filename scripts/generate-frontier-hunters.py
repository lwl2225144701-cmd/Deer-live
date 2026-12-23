"""Generate the four articulated 3D forest hunters from the modelling plates.

Run from the repo root with NumPy and ffmpeg. The JPEG inside each GLB is just
a compact encoding of the corresponding art plate. UV landmarks below are in
pixels in the original 1536x1024 plates. No camera-facing planes or impostors.
"""
import argparse
import math
import runpy
import subprocess
from pathlib import Path

import numpy as np

base = runpy.run_path(str(Path(__file__).with_name('generate-frontier-wildlife.py')))
Model, pigment, unit = (base[k] for k in ('Model', 'pigment', 'unit'))
ART = Path("docs/art/frontier-predators")
TAU = math.tau

# Species-specific cross sections. Along +Z from haunch to throat, trace the
# side view from left to right. Each ring specifies y, lateral and vertical
# radius and the corresponding longitudinal/top/bottom texture landmarks.
PROFILES = {
    "tiger": [
        (-.87,.72,.054,.084,798,186,249),(-.80,.737,.165,.201,826,142,257),
        (-.68,.741,.22,.265,867,114,273),(-.54,.74,.227,.275,910,100,271),
        (-.40,.74,.202,.252,962,98,263),(-.26,.735,.193,.24,1008,98,258),
        (-.08,.718,.208,.255,1060,94,267),(.10,.702,.226,.281,1120,91,279),
        (.26,.701,.238,.301,1170,91,296),(.41,.702,.244,.315,1217,91,302),
        (.55,.725,.226,.294,1260,86,275),(.655,.768,.205,.273,1298,78,247),
        (.77,.806,.177,.232,1331,76,229),(.87,.841,.145,.186,1353,74,209),
        (.94,.87,.084,.124,1361,91,195)],
    "leopard": [
        (-.64,.553,.039,.053,902,171,208),(-.59,.557,.106,.142,932,142,234),
        (-.51,.56,.136,.177,968,123,241),(-.40,.56,.146,.188,1011,113,244),
        (-.29,.54,.131,.181,1056,121,248),(-.15,.526,.117,.153,1105,134,243),
        (.02,.501,.133,.175,1169,138,269),(.16,.492,.149,.192,1211,139,279),
        (.26,.493,.159,.211,1245,125,282),(.36,.513,.156,.213,1286,116,266),
        (.46,.553,.135,.189,1314,115,232),(.54,.575,.121,.158,1341,116,209),
        (.63,.606,.088,.121,1368,106,188),(.68,.632,.05,.071,1386,115,172)],
    "wolf": [
        (-.56,.595,.04,.061,914,172,217),(-.515,.60,.102,.157,937,145,256),
        (-.427,.605,.147,.198,972,132,265),(-.32,.592,.144,.20,1012,130,259),
        (-.21,.587,.131,.18,1046,130,260),(-.08,.58,.137,.195,1085,127,260),
        (.07,.57,.151,.218,1138,129,277),(.19,.564,.166,.234,1180,129,289),
        (.30,.56,.174,.245,1225,125,283),(.39,.585,.177,.24,1266,117,262),
        (.47,.643,.173,.228,1299,102,239),(.53,.696,.165,.209,1320,91,210),
        (.59,.74,.128,.165,1341,91,192),(.655,.768,.087,.102,1350,107,176)],
    "bear": [
        (-.735,.6,.075,.104,181,224,286),(-.68,.6,.164,.236,220,181,325),
        (-.58,.605,.266,.332,254,149,330),(-.46,.60,.306,.374,294,132,338),
        (-.32,.586,.306,.38,345,129,340),(-.16,.579,.30,.365,398,124,328),
        (.04,.583,.283,.35,446,114,323),(.195,.60,.272,.356,500,115,305),
        (.33,.628,.275,.353,548,124,294),(.45,.646,.256,.323,587,134,285),
        (.56,.672,.222,.262,621,146,255),(.68,.689,.174,.206,653,159,246),
        (.768,.691,.103,.115,672,170,237)]
}
# Eye line centre X,Y of the front view, pixel distance from centre to eye,
# location of near and far hip roots, side-view leg UV centreline guides.
# The panther's face comes from the low, straight-on ambush view.
MARKS = {
    "tiger": ((271,184,35),.415,-.573,.145,.72,1.012,.897,
              [(1220,168),(1228,249),(1251,308),(1229,368),(1224,410),(1249,431)],
              [(901,177),(896,240),(883,302),(821,360),(854,411),(879,434)]),
    "leopard": ((271,842,54),.302,-.421,.096,.524,.703,.642,
                [(1273,159),(1285,225),(1293,282),(1340,335),(1401,394),(1428,427)],
                [(984,159),(987,229),(957,295),(938,341),(968,395),(1000,428)]),
    "wolf": ((244,101,21),.282,-.387,.099,.576,.706,.803,
             [(1212,178),(1210,248),(1242,285),(1280,329),(1328,377),(1373,410)],
             [(980,163),(989,230),(995,276),(964,326),(918,373),(916,407)]),
    "bear": ((1157,61,19),.335,-.447,.18,.655,.84,.735,
             [(535,163),(539,227),(546,298),(586,350),(645,406),(696,441)],
             [(277,198),(246,253),(212,305),(168,367),(136,408),(142,437)])
}
PAW = dict(tiger="a77850",leopard="2a2221",bear="342923",wolf="a88c6f")


class Hunter(Model):
    def __init__(self, kind):
        super().__init__(kind)
        self.uv = {}
        self.face, self.shoulder, self.hip, self.track, self.joint, self.head, self.eye, *self.legs = MARKS[kind]
        self.cat = kind in ("leopard","tiger")
        self.bear = kind == "bear"

    def loft(self, sections, n=20):
        pts, faces, uv = [], [], []
        for j, ring in enumerate(sections):
            for i in range(n):
                a = TAU*i/n
                v, tex = ring(math.cos(a),math.sin(a))
                pts.append(v)
                uv.append(tex)
                if j:
                    p, q = (j-1)*n+i, (j-1)*n+(i+1)%n
                    faces.extend([p,q,q+n,p,q+n,p+n])
        end = n*(len(sections)-1)
        for i in range(1,n-1):
            faces.extend([0,i+1,i,end,end+i,end+i+1])
        self.uv.setdefault(self.active,[]).extend(np.array(uv)/[1536,1024])
        self.surface(pts,faces,"ffffff","Fur")

    def trunk(self):
        self.part('Spine',(0,self.joint,self.hip))
        def section(z,y,w,r,u,top,bottom):
            return lambda c,s: ((c*w*(1-.065*s),y+r*s,z),(u,top+(bottom-top)*(.5-.5*s)))
        self.loft([section(*row) for row in PROFILES[self.name]],36)
        if self.bear:
            # A moon bear's V sits on the breast, below the throat.
            for side in (-1,1):
                self.tube([(side*.005,.479,.605),(side*.077,.512,.642),
                           (side*.125,.565,.662),(side*.178,.624,.646)],
                          [.021,.033,.029,.001],"edd0a0",9,ratio=.76)

    def limb(self,front,side):
        origin = self.shoulder if front else self.hip
        x = self.track * side
        h = self.joint
        name = ("Fore" if front else "Hind")+("L" if side < 0 else "R")
        atlas = np.array(self.legs[int(not front)])
        radius = dict(tiger=.128,leopard=.080,wolf=.077,bear=.149)[self.name]
        # At each height specify longitudinal centre, lateral width and depth.
        # Elbows fold back, stifles forward, hocks back. Overlap the two sockets.
        upper = [(-.26,0,.34,.67),(-.15,0,.81,1.21),(.045,0,1,1.39),
                 (.222,-.039,.91,1.15),(.35,-.093,.73,.92),(.45,-.111,.56,.72),(.52,-.11,.30,.42)] if front else [
                 (-.24,-.017,.37,.76),(-.11,-.022,.90,1.23),(.08,.037,1.09,1.57),
                 (.23,.111,.99,1.31),(.35,.14,.85,1.0),(.46,.13,.61,.72),(.51,.122,.37,.43)]
        lower = [(.337,-.096,.48,.65),(.42,-.11,.64,.75),(.51,-.099,.57,.72),
                 (.65,-.062,.46,.57),(.78,-.033,.413,.48),(.85,-.017,.45,.48),(.94,.022,.38,.54)] if front else [
                 (.338,.134,.5,.65),(.412,.14,.66,.79),(.526,.065,.61,.80),
                 (.664,-.077,.493,.59),(.716,-.099,.442,.52),(.766,-.095,.36,.48),(.90,-.036,.376,.51),(.945,.013,.365,.46)]
        def section(t,z,w,d):
            uv = [np.interp(t,[-.18,.17,.43,.65,.85,.986],axis) for axis in atlas.T]
            def ring(c,s):
                y = h*(1-t)
                u,v = uv
                half = max(5,min(28, d*radius*174))
                # Avoid the paper showing between the feet in the stride view.
                if self.name == 'tiger' and t > .25:
                    u,v = (1245-19*t,244+42*t) if front else (872-19*t,211+70*t)
                    half *= .65
                elif self.name == 'wolf' and t > .24:
                    u,v = (1216-4*t,229+45*t) if front else (982+8*t,201+52*t)
                    half *= .62
                elif self.name == 'bear':
                    u,v = (533+24*t,175+115*t) if front else (291-78*t,179+137*t)
                    half *= .69
                elif self.name == 'leopard' and t > .23:
                    u,v = (1263+28*t,211+60*t) if front else (973-11*t,165+122*t)
                    half *= .55
                return ((x*(1-.06*c*c)+radius*w*c,y,origin+h*z+radius*d*s),
                        (u+s*half,v))
            return ring
        elbow_z = origin+h*(-.105 if front else .134)
        self.part(name,(x,h,origin),'Spine')
        self.loft([section(*r) for r in upper],16)
        self.part(name+'Shin',(x,.6*h,elbow_z),name)
        self.loft([section(*r) for r in lower],14)
        r = dict(tiger=.083,leopard=.058,bear=.118,wolf=.057)[self.name]
        self.part(name+'Paw',(x,r*.82,origin),name+'Shin')
        self.oval((x,r*.63,origin+r*.34),(r*.91,r*.625,r*1.21),PAW[self.name],n=14)
        for j in range(4):
            z = origin + r*(1.21-.09*(j-1.5)**2)
            tx = x+(j-1.5)*r*.426
            self.oval((tx,r*.388,z),(r*.271,r*.388,r*.549),PAW[self.name],n=8,lat=4)
            if self.bear or self.name=="wolf":
                self.tube([(tx,.404*r,z+.31*r),(tx,.36*r,z+.595*r),(tx,.143*r,z+.81*r)],
                          [.125*r,.106*r,.003],"a08864",6,"Ivory")

    def tail(self):
        if self.bear:
            self.oval((0,.678,-.724),(.062,.099,.066),"372c26")
            return
        # Path and sampled fur centre/half-width. The last two tiger rings
        # curl back up. Broad, tapered tail on a canid, long whip on a cat.
        samples = {
            'tiger':[(-.78,.805,.071,827,172,11),(-.893,.736,.063,791,203,21),
                     (-.967,.608,.057,767,236,19),(-1.055,.49,.052,746,261,20),
                     (-1.17,.39,.049,727,288,19),(-1.302,.33,.055,698,308,18),
                     (-1.43,.345,.057,660,313,19),(-1.504,.413,.056,642,302,16),
                     (-1.494,.504,.044,645,280,11),(-1.452,.542,.005,657,278,3)],
            'wolf':[(-.48,.678,.073,947,172,16),(-.61,.62,.097,900,190,23),
                    (-.715,.516,.109,857,218,25),(-.807,.389,.109,813,261,27),
                    (-.885,.292,.087,785,298,24),(-.994,.21,.056,754,335,17),
                    (-1.064,.162,.003,741,355,4)],
            'leopard':[(-.578,.604,.04,931,152,9),(-.68,.558,.039,891,167,11),
                       (-.78,.415,.037,850,207,12),(-.89,.274,.033,804,277,13),
                       (-1.018,.161,.031,742,338,14),(-1.16,.108,.035,692,359,14),
                       (-1.27,.13,.037,654,355,12),(-1.306,.19,.032,645,338,12),
                       (-1.29,.232,.009,659,316,4)]}[self.name]
        a = np.array(samples)
        directions = unit(np.gradient(a[:,:2],axis=0))
        def section(k):
            z,y,r,u,v,width = samples[k]
            dz,dy = directions[k]
            tangent = unit(np.gradient(a[:,3:5],axis=0))[k]
            return lambda c,s: ((c*r,y+dz*r*s,z-dy*r*s),
                                (u+tangent[1]*width*s*.62,v-tangent[0]*width*s*.62))
        for i in range(len(samples)-1):
            z,y = samples[i][:2]
            self.part('Tail%d'%i,(0,y,z),'Tail%d'%(i-1) if i else 'Spine')
            if not self.cat:
                self.loft([section(i),section(i+1)],14)
                continue
            # The tightly curled tip leaves very few reliable texture pixels.
            # Paint complete wraparound bands across the shared cross sections.
            points, faces, shades = [], [], []
            for j in range(8):
                t = j/7
                for n in range(16):
                    c, s = math.cos(TAU*n/16), math.sin(TAU*n/16)
                    start, end = (np.array(section(k)(c,s)[0]) for k in (i,i+1))
                    points.append(start+(end-start)*t)
                    if self.name == "tiger":
                        stripe = i+t+.053*math.cos(3*c+2*i+2*t)
                        # Cream under the tail, brighter toward the dark tip.
                        shade = "261e1b" if stripe%1<.37 or i>=8 else (
                            "c0a078" if s>0 or i>=5 else "af6f36")
                    else:
                        shade = "302728" if i<6 else "231f21"
                    shades.append(pigment(shade)*self.rng.uniform(.89,1.05))
                    if j:
                        b, d = (j-1)*16+n, (j-1)*16+(n+1)%16
                        faces.extend([b,d,d+16,b,d+16,b+16])
            self.surface(points,faces,shades)

    def skull(self):
        kind = self.name
        r = dict(tiger=.187,leopard=.122,wolf=.127,bear=.171)[kind]
        length = dict(tiger=1.21,leopard=1.21,wolf=1.51,bear=1.34)[kind]
        u,v,pixel = self.face
        gap = .432 if self.cat else .455
        def at(x,y,z):
            return (x*r,self.eye+y*r,self.head+z*r)
        def ellipsoid(point,dims,ink,slot="Coat",n=12):
            self.oval(at(*point),np.array(dims)*r,ink,slot,n,7)
        self.part("Skull",at(0,-.21,-.67),"Spine")
        # Face projected from the front view. Narrow the muzzle independently
        # of the cranium and keep the eye corners pinned to the artwork.
        def contour(z,y,w,h):
            def ring(c,s):
                x = c*w
                b = y+s*h
                if kind == "leopard":
                    return at(x,b,z),(1141+x*66,191-b*38+z*6)
                if self.bear:
                    return at(x,b,z),(476+x*57,202-b*40+z*12)
                temple = min(0,z)
                return at(x,b,z),(u+x*pixel/gap*(1+temple*.24),v-b*pixel/gap+temple*21)
            return ring
        self.loft([contour(*row) for row in [
            (-1.25,-.15,.695,.73),(-.88,-.15,.896,.952),(-.445,-.097,1,.982),
            (-.165,-.133,1.038,.957),(.198,-.18,.99,.929),(.488,-.23,.871,.864),
            (.653,-.23,.715,.703),(.784,-.31,.541,.482),
            (length*.839,-.473,.457,.376),(length*.98,-.555,.436,.297),
            (length,-.567,.264,.21)]],32)
        shade = "aa8662" if kind=="tiger" else ("af997c" if kind=="wolf" else ("997458" if self.bear else "514037"))
        dark = "281d19"
        self.part("Jaw",at(0,-.623,.26),"Skull")
        ellipsoid((0,-.813,length*.687),(.403,.184,.444*length),shade)
        ellipsoid((0,-.752,length*.772),(.394,.05,.34*length),"402624")
        self.active="Skull"
        for k in [-1,1]:
            ellipsoid((k*.216,-.597,length*.905),(.264,.193,.208),shade)
            ellipsoid((k*gap,.004,.688),(.144,.094,.085),"191612","Eye_Glossy")
            ellipsoid((k*gap,0,.743),(.085,.074,.048),"b78240" if not self.bear else "9e6934","Eye_Glossy")
            ellipsoid((k*gap,0,.777),(.044,.066,.022),"171410","Eye_Glossy")
            ellipsoid((k*gap-.028,.031,.8),(.016,.015,.013),"fffadd","Eye_Glossy",6)
            if self.cat:
                for i in range(4):
                    start = at(k*.335,-.524-i*.058,length+.04)
                    self.tube([start,at(k*.744,-.467-i*.08,length+.23),at(k*(1.22-.073*i),-.5-i*.125,length+.33)],
                              [.0012,.00094,.00021],"eadbc7",4,"Ivory")
            self.part("Ear"+("R" if k>0 else "L"),at(k*.61,.44,-.20),"Skull")
            if kind=="wolf":
                self.tube([at(k*.57,.395,-.176),at(k*.69,.826,-.164),at(k*.801,1.392,-.249)],
                          np.array([.36,.298,.02])*r,"7a6450",12,ratio=.48)
                self.tube([at(k*.577,.49,.004),at(k*.68,.81,-.008),at(k*.789,1.245,-.143)],
                          np.array([.211,.213,.015])*r,"473632",9,ratio=.27)
            else:
                ear = .396 if self.bear else .313
                ellipsoid((k*.744,.629,-.195),(ear,ear*1.09,.184),dark)
                ellipsoid((k*.733,.641,-.096),(.8*ear,.815*ear,.112),"5d443b" if kind!="leopard" else "392e2a")
                if kind=="tiger":
                    ellipsoid((k*.765,.695,-.344),(.155,.104,.052),"eee1c6")
            self.active="Skull"
        ellipsoid((0,-.425,length+.041),(.235,.142,.103),"251b18","Nose")
        if kind=="tiger":
            ellipsoid((0,-.402,length+.114),(.186,.095,.043),"b3725b","Nose")
        for k in (-1,1):
            ellipsoid((k*.132,-.428,length+.14),(.057,.044,.025),"161315","Nose")
        if not self.cat:
            # Feather the neck where the head rotates against the shoulders.
            for k in (-1,1):
                for _ in range(24):
                    a = self.rng.uniform(-1.05,.48)
                    b = self.rng.uniform(-.65,.05)
                    x = .93*math.cos(a)
                    y = -.181+.941*math.sin(a)
                    self.tube([at(k*x,y,b),at(k*x*1.10,y-.123,b-.215),
                               at(k*x*1.14,y-self.rng.uniform(.30,.53),b-.641)],
                              np.array([.097,.109,.002])*r,
                              self.rng.choice(["ac997e","958066","ad987c","c6b99f"] if kind=="wolf" else ["42312a","382b25","574232"]),5)

    def generate(self,out):
        self.trunk()
        self.tail()
        for side in (-1,1):
            for front in (True,False):
                self.limb(front,side)
        self.skull()
        tex = subprocess.check_output(["ffmpeg","-v","error","-i",str(ART/(self.name+".png")),
                                       "-frames:v","1","-q:v","2","-f","mjpeg","-"])
        self.write(out,tex)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=base['OUT'])
    out = parser.parse_args().output
    out.mkdir(parents=True,exist_ok=True)
    for species in PROFILES:
        Hunter(species).generate(out)
