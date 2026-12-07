import * as THREE from "three";

// PCSS soft shadows for the whole scene, including POINT lights.
//
// drei's <SoftShadows> only patches `getShadow` (directional/spot lights),
// while a point light's shadows go through `getPointShadow`, which stays
// plain PCF — so the penumbra never grows. This module patches both:
// the standard planar PCSS (same as drei) plus a cube-map adaptation for
// point lights.
//
// The penumbra grows with the distance between the receiver and the
// occluder, so shadows are sharp at contact and fade over a long tail.
// `size`/`samples` are baked into the GLSL as constants — changing them
// must go through a full shader recompile (ShadowSoftnessController
// debounces that).

export const pcssShadowGLSL = (size: number, samples: number) => `
#define PENUMBRA_FILTER_SIZE float(${size.toFixed(1)})
#define PCSS_SAMPLES ${samples | 0}
#define RGB_NOISE_FUNCTION(uv) (randRGB(uv))
vec3 randRGB(vec2 uv) {
  return vec3(
    fract(sin(dot(uv, vec2(12.75613, 38.12123))) * 13234.76575),
    fract(sin(dot(uv, vec2(19.45531, 58.46547))) * 43678.23431),
    fract(sin(dot(uv, vec2(23.67817, 78.23121))) * 93567.23423)
  );
}
vec3 lowPassRandRGB(vec2 uv) {
  vec3 result = vec3(0);
  result += RGB_NOISE_FUNCTION(uv + vec2(-1.0, -1.0));
  result += RGB_NOISE_FUNCTION(uv + vec2(-1.0,  0.0));
  result += RGB_NOISE_FUNCTION(uv + vec2(-1.0, +1.0));
  result += RGB_NOISE_FUNCTION(uv + vec2( 0.0, -1.0));
  result += RGB_NOISE_FUNCTION(uv + vec2( 0.0,  0.0));
  result += RGB_NOISE_FUNCTION(uv + vec2( 0.0, +1.0));
  result += RGB_NOISE_FUNCTION(uv + vec2(+1.0, -1.0));
  result += RGB_NOISE_FUNCTION(uv + vec2(+1.0,  0.0));
  result += RGB_NOISE_FUNCTION(uv + vec2(+1.0, +1.0));
  result *= 0.111111111;
  return result;
}
vec3 highPassRandRGB(vec2 uv) {
  return RGB_NOISE_FUNCTION(uv) - lowPassRandRGB(uv) + 0.5;
}
vec2 vogelDiskSample(int sampleIndex, int sampleCount, float angle) {
  const float goldenAngle = 2.399963;
  float r = sqrt(float(sampleIndex) + 0.5) / sqrt(float(sampleCount));
  float theta = float(sampleIndex) * goldenAngle + angle;
  return vec2(cos(theta), sin(theta)) * r;
}
float penumbraSize(const in float zReceiver, const in float zBlocker) {
  return (zReceiver - zBlocker) / zBlocker;
}
// ── planar shadows (directional / spot) ──
float pcssFindBlocker(sampler2D shadowMap, vec2 uv, float compare, float angle) {
  float texelSize = 1.0 / float(textureSize(shadowMap, 0).x);
  float blockerDepthSum = 0.0;
  float blockers = 0.0;
  for (int i = 0; i < PCSS_SAMPLES; i++) {
    vec2 offset = vogelDiskSample(i, PCSS_SAMPLES, angle) * texelSize * 2.0 * PENUMBRA_FILTER_SIZE;
    float depth = unpackRGBAToDepth(texture2D(shadowMap, uv + offset));
    if (depth < compare) {
      blockerDepthSum += depth;
      blockers++;
    }
  }
  if (blockers > 0.0) {
    return blockerDepthSum / blockers;
  }
  return -1.0;
}
float pcssVogelFilter(sampler2D shadowMap, vec2 uv, float zReceiver, float filterRadius, float angle) {
  float texelSize = 1.0 / float(textureSize(shadowMap, 0).x);
  float shadow = 0.0;
  for (int i = 0; i < PCSS_SAMPLES; i++) {
    vec2 offset = vogelDiskSample(i, PCSS_SAMPLES, angle) * texelSize * (1.0 + filterRadius * PENUMBRA_FILTER_SIZE);
    shadow += step(zReceiver, unpackRGBAToDepth(texture2D(shadowMap, uv + offset)));
  }
  return shadow / float(PCSS_SAMPLES);
}
float PCSS(sampler2D shadowMap, vec4 coords) {
  vec2 uv = coords.xy;
  float zReceiver = coords.z;
  float angle = highPassRandRGB(gl_FragCoord.xy).r * PI2;
  float avgBlockerDepth = pcssFindBlocker(shadowMap, uv, zReceiver, angle);
  if (avgBlockerDepth == -1.0) {
    return 1.0;
  }
  float penumbraRatio = penumbraSize(zReceiver, avgBlockerDepth);
  return pcssVogelFilter(shadowMap, uv, zReceiver, 1.25 * penumbraRatio, angle);
}
// ── cube-map shadows (point lights) ──
// local copy of the chunk's cubeToUV: it is declared later in the chunk
// than this insertion point, and GLSL needs it up front
vec2 pcssCubeToUV(vec3 v, float texelSizeY) {
  vec3 absV = abs(v);
  float scaleToCube = 1.0 / max(absV.x, max(absV.y, absV.z));
  absV *= scaleToCube;
  v *= scaleToCube * (1.0 - 2.0 * texelSizeY);
  vec2 planar = v.xy;
  float almostATexel = 1.5 * texelSizeY;
  float almostOne = 1.0 - almostATexel;
  if (absV.z >= almostOne) {
    if (v.z > 0.0)
      planar.x = 4.0 - v.x;
  } else if (absV.x >= almostOne) {
    // ±X face: only planar.x is remapped, planar.y stays v.y (matches the
    // chunk's cubeToUV exactly)
    float signX = sign(v.x);
    planar.x = v.z * signX + 2.0 * signX;
  } else if (absV.y >= almostOne) {
    float signY = sign(v.y);
    planar.x = v.x + 2.0 * signY + 2.0;
    planar.y = v.z * signY - 2.0;
  }
  return vec2(0.125, 0.25) * planar + vec2(0.375, 0.75);
}
// dp is the biased, normalized receiver depth; depth from the cube map is
// "farther = larger" (see texture2DCompare).
// Offsets are applied in DIRECTION space (rotating bd3D by tangent vectors,
// like three's own kernel does), never in atlas UV space: UV offsets cross
// the cube-face seams when the shadow points along ±X / ±Y and sample a
// neighbouring face — hard dark bands and speckle artifacts
float PCSSPointShadow(sampler2D shadowMap, vec3 bd3D, float dp, float texelSizeY) {
  float angle = highPassRandRGB(gl_FragCoord.xy).r * PI2;
  vec3 up = abs(bd3D.y) > 0.99 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
  vec3 tang1 = normalize(cross(bd3D, up));
  vec3 tang2 = normalize(cross(bd3D, tang1));
  float blockerDepthSum = 0.0;
  float blockers = 0.0;
  for (int i = 0; i < PCSS_SAMPLES; i++) {
    vec2 offset = vogelDiskSample(i, PCSS_SAMPLES, angle) * texelSizeY * 2.0 * PENUMBRA_FILTER_SIZE;
    vec3 dir = normalize(bd3D + tang1 * offset.x + tang2 * offset.y);
    float depth = unpackRGBAToDepth(texture2D(shadowMap, pcssCubeToUV(dir, texelSizeY)));
    if (depth < dp) {
      blockerDepthSum += depth;
      blockers++;
    }
  }
  if (blockers == 0.0) {
    return 1.0;
  }
  float avgBlocker = blockerDepthSum / blockers;
  float filterRadius = 1.25 * penumbraSize(dp, avgBlocker);
  float shadow = 0.0;
  for (int i = 0; i < PCSS_SAMPLES; i++) {
    vec2 offset = vogelDiskSample(i, PCSS_SAMPLES, angle) * texelSizeY * (1.0 + filterRadius * PENUMBRA_FILTER_SIZE);
    vec3 dir = normalize(bd3D + tang1 * offset.x + tang2 * offset.y);
    float depth = unpackRGBAToDepth(texture2D(shadowMap, pcssCubeToUV(dir, texelSizeY)));
    #ifdef USE_REVERSED_DEPTH_BUFFER
      shadow += step(depth, dp);
    #else
      shadow += step(dp, depth);
    #endif
  }
  return shadow / float(PCSS_SAMPLES);
}
`;

// Patches three's shadowmap chunk: PCSS for planar lights (drei-style early
// return in getShadow) and for point lights (PCSSPointShadow call replacing
// the fixed 9-tap kernel in getPointShadow). Returns the patched chunk.
export const patchShadowChunk = (chunk: string, size: number, samples: number) => {
  const glsl = pcssShadowGLSL(size, samples);
  let out = chunk.replace("#ifdef USE_SHADOWMAP", "#ifdef USE_SHADOWMAP\n" + glsl);
  // planar: early return before the per-type branches
  out = out.replace(
    "#if defined( SHADOWMAP_TYPE_PCF )",
    "\nreturn PCSS(shadowMap, shadowCoord);\n#if defined( SHADOWMAP_TYPE_PCF )",
  );
  // point: run PCSS and skip the fixed kernel via a dead #elif branch
  // (the kernel line is nested 4 tabs deep inside getPointShadow)
  out = out.replace(
    "#if defined( SHADOWMAP_TYPE_PCF ) || defined( SHADOWMAP_TYPE_PCF_SOFT ) || defined( SHADOWMAP_TYPE_VSM )\n\t\t\t\tvec2 offset = vec2( - 1, 1 ) * shadowRadius * texelSize.y;",
    "#if 1\n\t\t\t\tshadow = PCSSPointShadow( shadowMap, bd3D, dp, texelSize.y );\n\t\t\t#elif 0\n\t\t\t\tvec2 offset = vec2( - 1, 1 ) * shadowRadius * texelSize.y;",
  );
  return out;
};

// drei's SoftShadows reset: dispose every material and recompile, so the
// patched chunk takes effect
export const resetShadowMaterials = (
  gl: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
) => {
  scene.traverse((object) => {
    const material = (object as THREE.Mesh).material as
      | THREE.Material
      | THREE.Material[]
      | undefined;
    if (!material) return;
    gl.properties.remove(material as unknown as object);
    const materials = Array.isArray(material) ? material : [material];
    materials.forEach((m) => m.dispose());
  });
  if (gl.info.programs) gl.info.programs.length = 0;
  gl.compile(scene, camera);
};

// The chunk patch is GLOBAL to the THREE module, and several canvases share
// it (main viewport + crop modal): patching twice injects the GLSL twice and
// the shader fails to compile with "function already has a body". So the
// patch is applied once per size and reference-counted; it is restored only
// when the last user unmounts.
let originalChunk: string | null = null;
let appliedSize = -1;
let pcssRefCount = 0;

export const acquirePcssShadow = (
  gl: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  size: number,
  samples: number,
) => {
  pcssRefCount++;
  ensurePatched(size, samples);
  // this canvas's materials may still be compiled against an older chunk
  // (e.g. the other canvas applied a new softness) — always recompile here
  resetShadowMaterials(gl, scene, camera);
  return () => {
    pcssRefCount--;
    if (pcssRefCount <= 0) {
      pcssRefCount = 0;
      if (originalChunk) {
        THREE.ShaderChunk.shadowmap_pars_fragment = originalChunk;
        originalChunk = null;
        appliedSize = -1;
        resetShadowMaterials(gl, scene, camera);
      }
    }
  };
};

const ensurePatched = (size: number, samples: number) => {
  if (size === appliedSize) return;
  if (!originalChunk) {
    originalChunk = THREE.ShaderChunk.shadowmap_pars_fragment;
  }
  THREE.ShaderChunk.shadowmap_pars_fragment = patchShadowChunk(
    originalChunk,
    size,
    samples,
  );
  appliedSize = size;
};
