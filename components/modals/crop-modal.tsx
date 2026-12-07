"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Canvas, useThree, useFrame } from "@react-three/fiber";
import * as THREE from "three";
import { Crop, Download, X } from "lucide-react";
import { toast } from "sonner";
import { useEditorStore } from "@/lib/store";
import { SVGModel } from "@/components/previews/svg-model";
import { SimpleEnvironment } from "@/components/previews/environment-presets";
import {
  EditorEffects,
  LightController,
  ModelRotator,
  Plate,
  ShadowSoftnessController,
} from "@/components/previews/model-preview";
import type { EnvironmentPresetName } from "@/lib/types";

interface CropModalProps {
  open: boolean;
  onClose: () => void;
  fileName: string;
}

const RATIOS = [
  { label: "1:1", w: 1, h: 1 },
  { label: "3:4", w: 3, h: 4 },
  { label: "4:3", w: 4, h: 3 },
  { label: "16:9", w: 16, h: 9 },
  { label: "9:16", w: 9, h: 16 },
];

const MIN_DISTANCE = 30;
const MAX_DISTANCE = 800;
const DEFAULT_WIDTH = 1024;

// string in the format #ffffff or #ffffff00 — mirrors model-preview's helpers
const hexaToAlpha = (color: string) => {
  if (color.length < 9) return undefined;
  return parseInt(color.slice(7, 9), 16) / 255;
};

const colorPart = (color: string) => color.slice(0, 7);

// Camera state shared between the DOM event handlers and the frame loop.
// The pose (position + look-at target) starts from the main editor's camera
// so the crop frame matches what the user sees in the viewport
interface CropCameraState {
  position: THREE.Vector3;
  target: THREE.Vector3;
  dragging: boolean;
  lastX: number;
  lastY: number;
}

// The crop camera starts from the main editor's camera pose. Dragging pans it
// across the view plane, the wheel dollies along the view direction
function CropCamera({ state }: { state: React.MutableRefObject<CropCameraState> }) {
  const { camera, gl } = useThree();
  const fov = useEditorStore((s) => s.cameraFov);

  // Same projection as the main viewport
  useEffect(() => {
    if (camera instanceof THREE.PerspectiveCamera && camera.fov !== fov) {
      camera.fov = fov;
      camera.updateProjectionMatrix();
    }
  }, [camera, fov]);

  useFrame(() => {
    const s = state.current;
    camera.position.copy(s.position);
    camera.lookAt(s.target);
    // Keep the projection in sync with the canvas so the framing is exact
    const canvas = gl.domElement;
    const aspect = canvas.clientWidth / canvas.clientHeight;
    if (
      camera instanceof THREE.PerspectiveCamera &&
      Number.isFinite(aspect) &&
      aspect > 0 &&
      camera.aspect !== aspect
    ) {
      camera.aspect = aspect;
      camera.updateProjectionMatrix();
    }
  });

  useEffect(() => {
    const canvas = gl.domElement;

    const onPointerDown = (e: PointerEvent) => {
      const s = state.current;
      s.dragging = true;
      s.lastX = e.clientX;
      s.lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    };

    const onPointerMove = (e: PointerEvent) => {
      const s = state.current;
      if (!s.dragging) return;
      // Convert CSS pixels to world units at the camera's current distance
      const distance = s.position.distanceTo(s.target);
      const fovRad = ((camera as THREE.PerspectiveCamera).fov * Math.PI) / 180;
      const pxToWorld =
        (2 * Math.tan(fovRad / 2) * distance) / canvas.clientHeight;
      // Pan across the camera's own screen plane (its right and up basis
      // vectors), so the motion stays natural at any adopted angle
      const right = new THREE.Vector3().setFromMatrixColumn(
        camera.matrixWorld,
        0,
      );
      const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
      const move = new THREE.Vector3()
        .addScaledVector(right, -(e.clientX - s.lastX) * pxToWorld)
        .addScaledVector(up, (e.clientY - s.lastY) * pxToWorld);
      s.position.add(move);
      s.target.add(move);
      s.lastX = e.clientX;
      s.lastY = e.clientY;
    };

    const onPointerUp = (e: PointerEvent) => {
      state.current.dragging = false;
      canvas.releasePointerCapture(e.pointerId);
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const s = state.current;
      const factor = Math.exp(e.deltaY * 0.0015);
      // Dolly along the view direction, clamped to the distance bounds
      const dir = new THREE.Vector3().subVectors(s.position, s.target);
      const dist = dir.length();
      const clamped = THREE.MathUtils.clamp(dist * factor, MIN_DISTANCE, MAX_DISTANCE);
      dir.multiplyScalar(clamped / dist);
      s.position.copy(s.target).add(dir);
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerUp);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("wheel", onWheel);
    };
  }, [camera, gl, state]);

  return null;
}

// Registers the PNG export function: re-renders the scene at the chosen
// pixel size, captures it, then restores the preview size
function ExportBridge({
  register,
}: {
  register: (
    fn: (width: number, height: number) => string | null,
  ) => void;
}) {
  const { gl, scene, camera } = useThree();

  useEffect(() => {
    register((width, height) => {
      try {
        const size = new THREE.Vector2();
        gl.getSize(size);
        const prevPixelRatio = gl.getPixelRatio();

        gl.setPixelRatio(1);
        gl.setSize(width, height, false);
        gl.render(scene, camera);
        const dataURL = gl.domElement.toDataURL("image/png");

        gl.setPixelRatio(prevPixelRatio);
        gl.setSize(size.x, size.y);
        gl.render(scene, camera);
        return dataURL;
      } catch (error) {
        console.error("Crop PNG export failed:", error);
        return null;
      }
    });
  }, [gl, scene, camera, register]);

  return null;
}

// Scene clear color from the store, with alpha support (#rrggbbaa)
function CropBackground() {
  const { gl } = useThree();
  const backgroundColor = useEditorStore((state) => state.backgroundColor);

  useEffect(() => {
    const bg = backgroundColor || "#000000";
    gl.setClearColor(colorPart(bg), hexaToAlpha(bg));
  }, [gl, backgroundColor]);

  return null;
}

// Tone mapping exposure from the store
function CropExposure() {
  const { gl } = useThree();
  const exposure = useEditorStore((s) => s.exposure);
  useEffect(() => {
    gl.toneMappingExposure = exposure;
  }, [gl, exposure]);
  return null;
}

export function CropModal({ open, onClose, fileName }: CropModalProps) {
  const svgData = useEditorStore((s) => s.svgData);
  const [ratioIndex, setRatioIndex] = useState(0);
  const [width, setWidth] = useState(DEFAULT_WIDTH);

  const modelGroupRef = useRef<THREE.Group | null>(null);
  const cameraState = useRef<CropCameraState>({
    position: new THREE.Vector3(0, 0, 150),
    target: new THREE.Vector3(0, 0, 0),
    dragging: false,
    lastX: 0,
    lastY: 0,
  });
  const exportFnRef = useRef<((width: number, height: number) => string | null) | null>(null);

  // Adopt the main editor's camera pose when the modal opens: same spherical
  // mapping as the viewport's CameraController (target X/Y at depth 0)
  useEffect(() => {
    if (!open) return;
    const s = useEditorStore.getState();
    const sinPolar = Math.sin(s.cameraPolar);
    cameraState.current.position.set(
      s.cameraTargetX + s.cameraDistance * sinPolar * Math.sin(s.cameraAzimuth),
      s.cameraTargetY + s.cameraDistance * Math.cos(s.cameraPolar),
      s.cameraDistance * sinPolar * Math.cos(s.cameraAzimuth),
    );
    cameraState.current.target.set(s.cameraTargetX, s.cameraTargetY, 0);
  }, [open]);

  const registerExport = useMemo(
    () => (fn: (width: number, height: number) => string | null) => {
      exportFnRef.current = fn;
    },
    [],
  );

  const ratio = RATIOS[ratioIndex];
  const ratioValue = ratio.w / ratio.h;
  const exportHeight = Math.round(width / ratioValue);

  const store = useEditorStore();

  const handleExport = () => {
    if (width <= 0 || !Number.isFinite(width)) {
      toast.error("WIDTH MUST BE A POSITIVE NUMBER");
      return;
    }
    const dataURL = exportFnRef.current?.(width, exportHeight);
    if (!dataURL) {
      toast.error("FAILED TO GENERATE IMAGE");
      return;
    }
    const baseName = fileName.replace(".svg", "");
    const link = document.createElement("a");
    link.download = `${baseName}-crop.png`;
    link.href = dataURL;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    toast.success(`EXPORTED ${baseName}-crop.png ${width}×${exportHeight}`);
  };

  if (!open || !svgData) return null;

  // Landscape ratios are width-bound (capped so the frame fits the modal
  // without scrolling); portrait ones are height-bound
  const previewStyle: React.CSSProperties =
    ratioValue >= 1
      ? {
          width: `min(100%, ${Math.round(480 * ratioValue)}px)`,
          aspectRatio: `${ratio.w} / ${ratio.h}`,
        }
      : { height: 420, maxWidth: "100%", aspectRatio: `${ratio.w} / ${ratio.h}` };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/80 backdrop-blur-sm" onClick={onClose} />

      <div className="relative z-10 mx-4 flex max-h-[92vh] w-full max-w-3xl flex-col border border-neutral-800 bg-black font-mono text-[14px] tracking-wide uppercase sm:mx-6">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-neutral-800 px-4 py-3">
          <div className="flex items-center gap-2 text-white">
            <Crop className="h-4 w-4" />
            <span>CROP EXPORT</span>
          </div>
          <button
            onClick={onClose}
            className="text-neutral-500 transition-colors hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="overflow-y-auto p-4">
          {/* Aspect ratio presets */}
          <div className="mb-4 flex items-center gap-1.5">
            <span className="mr-2 text-[11px] tracking-[0.12em] text-white/35">RATIO</span>
            {RATIOS.map((r, i) => (
              <button
                key={r.label}
                onClick={() => setRatioIndex(i)}
                className={`border px-2.5 py-1 text-[12px] transition-colors ${
                  i === ratioIndex
                    ? "border-white bg-white text-black"
                    : "border-neutral-700 text-neutral-400 hover:border-neutral-500 hover:text-white"
                }`}>
                {r.label}
              </button>
            ))}
          </div>

          {/* Scene preview — the canvas itself carries the selected ratio, so
              what the frame shows is exactly what gets exported. Drag pans the
              camera on two axes, the wheel dollies it */}
          <div
            className="relative mx-auto cursor-grab border border-white/30 shadow-[0_0_0_1px_rgba(0,0,0,1),0_0_24px_rgba(255,255,255,0.06)] active:cursor-grabbing"
            style={previewStyle}>
            <Canvas
              shadows="soft"
              camera={{ position: [0, 0, 150], fov: 50 }}
              dpr={typeof window !== "undefined" ? window.devicePixelRatio || 1.5 : 1.5}
              gl={{
                antialias: true,
                outputColorSpace: "srgb",
                toneMapping: THREE.AgXToneMapping,
                toneMappingExposure: 1.0,
                preserveDrawingBuffer: true,
                alpha: true,
                powerPreference: "high-performance",
                precision: "highp",
                stencil: false,
              }}
              style={{ width: "100%", height: "100%", position: "absolute", inset: 0 }}>
              <SuspenseFallback>
                <CropBackground />
                <CropExposure />
                <CropCamera state={cameraState} />
                <ExportBridge register={registerExport} />

                <LightController />
                {/* Same debounced PCSS softness as the main preview so the
                    crop frame is WYSIWYG */}
                <ShadowSoftnessController />
                <ambientLight intensity={0.35} color="#ffffff" />

                {store.useEnvironment && (
                  <SimpleEnvironment
                    environmentPreset={store.environmentPreset as EnvironmentPresetName}
                    customHdriUrl={store.customHdriUrl}
                  />
                )}

                {store.sceneGridEnabled && (
                  <gridHelper args={[400, 40, "#ffffff", "#444444"]} position={[0, -40, 0]} />
                )}

                <group
                  ref={modelGroupRef}
                  rotation={[store.modelRotationX, store.modelRotationY, store.modelRotationZ]}
                  position={[store.positionOffsetX, store.positionOffsetY, store.positionOffsetZ]}>
                  <SVGModel
                    svgData={svgData}
                    depth={store.depth * 5}
                    bevelEnabled={store.bevelEnabled}
                    bevelThickness={store.bevelThickness}
                    bevelSize={store.bevelSize}
                    bevelSegments={store.bevelSegments}
                    customColor={store.useCustomColor ? store.customColor : undefined}
                    roughness={store.roughness}
                    metalness={store.metalness}
                    clearcoat={store.clearcoat}
                    transmission={store.transmission}
                    envMapIntensity={store.useEnvironment ? store.envMapIntensity : 0.2}
                    receiveShadow={store.lightRenderShadows}
                    castShadow
                    isHollowSvg={store.isHollowSvg}
                    spread={0}
                    isMobile={false}
                    textureEnabled={store.textureEnabled}
                    texturePreset={store.texturePreset}
                    textureScale={store.textureScale}
                    textureDepth={store.textureDepth}
                  />

                  {store.plateEnabled && <Plate groupRef={modelGroupRef} />}
                </group>

                <ModelRotator groupRef={modelGroupRef} />

                <EditorEffects isMobile={false} isSafariMobileDevice={false} />
              </SuspenseFallback>
            </Canvas>

            {/* Crop frame overlay */}
            <div className="pointer-events-none absolute inset-0">
              <div className="absolute inset-0 border border-white/40" />
              {["top-0 left-0 border-t-2 border-l-2", "top-0 right-0 border-t-2 border-r-2", "bottom-0 left-0 border-b-2 border-l-2", "bottom-0 right-0 border-b-2 border-r-2"].map(
                (pos) => (
                  <div key={pos} className={`absolute h-4 w-4 border-white ${pos}`} />
                ),
              )}
              <span className="absolute bottom-2 right-2 bg-black/60 px-1.5 py-0.5 text-[10px] tracking-[0.12em] text-white/70">
                {ratio.label}
              </span>
            </div>
          </div>
        </div>

        {/* Footer: width input + export */}
        <div className="border-t border-neutral-800 p-4">
          <div className="mb-3 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <span className="text-[12px] tracking-[0.06em] text-white/50">WIDTH</span>
              <input
                type="number"
                min={16}
                step={16}
                value={width}
                onChange={(e) => setWidth(parseInt(e.target.value, 10))}
                className="w-24 border border-neutral-700 bg-transparent px-2 py-1 text-[12px] text-white tabular-nums outline-none focus:border-neutral-400"
              />
              <span className="text-[12px] tracking-[0.06em] text-white/50">PX</span>
            </div>
            <span className="text-[12px] tabular-nums text-white/40">
              HEIGHT {exportHeight} PX
            </span>
          </div>
          <button
            onClick={handleExport}
            className="flex w-full items-center justify-center gap-2 border border-white bg-white py-2.5 text-[12px] text-black transition-colors hover:bg-neutral-200">
            <Download className="h-3.5 w-3.5" />
            EXPORT PNG
          </button>
        </div>
      </div>
    </div>
  );
}

// Local Suspense wrapper so async resources (environment HDRI, textures) keep
// the canvas mounted while loading
function SuspenseFallback({ children }: { children: React.ReactNode }) {
  return <React.Suspense fallback={null}>{children}</React.Suspense>;
}
