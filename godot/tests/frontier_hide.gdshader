shader_type spatial;
render_mode diffuse_burley, specular_schlick_ggx;

uniform bool aquatic = false;
uniform float level = -0.22;
varying vec3 local;
varying vec3 world;

void vertex() {
	local = VERTEX;
	world = (MODEL_MATRIX * vec4(VERTEX,1.0)).xyz;
}

float fleck(vec3 p) {
	p = fract(p*vec3(.1031,.11369,.13787));
	p += dot(p,p.yxz+19.19);
	return fract((p.x+p.y)*p.z);
}

void fragment() {
	vec3 albedo = COLOR.rgb;
	float attenuation = 1.0 - smoothstep(5.,19.,length(VERTEX));
	if (aquatic) {
		vec3 cells = local * vec3(33.,43.,26.);
		cells.z += mod(floor(cells.y),2.)*.5;
		vec3 rim = abs(fract(cells)-.5);
		float mottling = .68 + .57 * fleck(floor(cells));
		float ridge = smoothstep(.36,.5,max(rim.z,min(rim.x,rim.y)));
		albedo *= mix(1.,mottling - .18 * ridge,attenuation);
		float depth = level - world.y + .012*sin(world.z*12. + TIME*3.2);
		float dipped = smoothstep(-.005,.19,depth);
		vec3 water = mix(vec3(.072,.14,.135),vec3(.056,.102,.123),smoothstep(.0,.30,depth));
		ALBEDO = mix(albedo*1.13,water,dipped*.89);
		ROUGHNESS = mix(.39,.79,dipped);
		SPECULAR = .38;
	} else {
		vec3 strands = local * vec3(145.,193.,28.);
		strands.y += 34. * local.z + 1.7 * sin(local.z*15.0 + local.y*18.);
		vec3 q = floor(strands);
		float grain = fleck(q) - .5;
		float layer = fleck(floor(strands * .25)) - .5;
		float light = mix(1., 1.0 + .49*grain + .34*layer,attenuation);
		ALBEDO = albedo * light * 1.4;
		ROUGHNESS = .9;
		SPECULAR = .24;
		RIM = .14;
		RIM_TINT = .87;
	}
}
