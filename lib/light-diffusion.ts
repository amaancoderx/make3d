import * as THREE from "three";

// Shared by every lit material in the scene: how much the light wraps around
// a surface (0 = hard terminator, higher = softer)
export const LIGHT_WRAP = { value: 0 };

// Highest wrap at Diffusion 1
const MAX_WRAP = 0.6;

// Patch for MeshPhysicalMaterial: a point light has a razor-sharp
// light/shadow terminator, while a diffused source (softbox) shades faces
// gradually. Wraps the diffuse term so faces turn into shade smoothly
export const LIGHT_DIFFUSION_SHADER = {
  onBeforeCompile: (shader: { uniforms: Record<string, THREE.IUniform>; fragmentShader: string }) => {
    shader.uniforms.lightWrap = LIGHT_WRAP;
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform float lightWrap;")
      .replace(
        "float dotNL = saturate( dot( geometryNormal, directLight.direction ) );",
        "float dotNL = saturate( ( dot( geometryNormal, directLight.direction ) + lightWrap ) / ( 1.0 + lightWrap ) );",
      );
  },
  customProgramCacheKey: () => "light-diffusion",
};

export const setLightDiffusion = (diffusion: number) => {
  LIGHT_WRAP.value = Math.min(1, Math.max(0, diffusion)) * MAX_WRAP;
};

// The same patch as the source string for the Get Code export
export const LIGHT_DIFFUSION_EXPORT = `
// Diffused light: wraps the diffuse term so the light/shadow terminator is soft
const lightWrap = { value: ${MAX_WRAP.toFixed(2)} * LIGHT_DIFFUSION_VALUE };
const applyLightDiffusion = (material) => {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.lightWrap = lightWrap;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\\nuniform float lightWrap;')
      .replace(
        'float dotNL = saturate( dot( geometryNormal, directLight.direction ) );',
        'float dotNL = saturate( ( dot( geometryNormal, directLight.direction ) + lightWrap ) / ( 1.0 + lightWrap ) );',
      );
  };
  material.customProgramCacheKey = () => 'light-diffusion';
};
`;
