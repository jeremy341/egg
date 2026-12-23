/**
 * The three.js side of the hero egg. This module (and `three` itself) is only ever loaded through a
 * dynamic import from hero-egg.tsx, after the page has painted.
 *
 * Each cell of the pixel egg is a rounded cube lit by a soft studio environment, in the page's ink colour.
 * The egg flies together on a spring, follows a pointer that is over it, sways a little on its own and
 * opens slightly as the hero scrolls away.
 */
import {
  AmbientLight,
  DirectionalLight,
  Group,
  Mesh,
  MeshPhysicalMaterial,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  WebGLRenderer,
} from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { CUBES, ENTRANCE_SECONDS, isSoftwareRenderer, pixelRatio, poseOf } from "./hero-egg-pose";

/** The canvas is this much larger than the 6-unit egg box, so cubes have room to fly and turn. */
export const BLEED = 1.6;
const EGG_HEIGHT = 6;
const FOV = 20;
/** Cubes are a hair smaller than their cell, so the pixels stay apart as in the flat mark. */
const CUBE = 0.92;

/**
 * Black, like the ink of the page (Mira's #1f1f1f), with a deeper tone for a few cubes so the egg reads as many
 * cubes and not one block. On a dark theme the page ink is light, so the egg turns light too.
 */
const TONES = {
  black: { front: 0x252525, side: 0x121212 },
  white: { front: 0xececec, side: 0xc4c4c4 },
} as const;

export type EggSceneOptions = {
  canvas: HTMLCanvasElement;
  /** Black on a light page, light on a dark one. */
  tone: keyof typeof TONES;
  /** False starts with the egg already assembled. */
  entrance: boolean;
  /** 0 while the hero is in place, rising to 1 as it scrolls away. */
  spread: () => number;
  onFirstFrame: () => void;
  /** The GPU context was lost: the page should show the flat mark. */
  onContextLost: () => void;
};

export type EggScene = {
  setRunning: (running: boolean) => void;
  /** Pointer position over the egg, each axis from -1 to 1. (0, 0) is the resting angle. */
  setPointer: (x: number, y: number) => void;
  resize: () => void;
  dispose: () => void;
};

export function createEggScene(options: EggSceneOptions): EggScene {
  const { canvas } = options;
  // Throws when WebGL is not available, or only as slow software rendering (no usable graphics card),
  // where drawing this would keep the processor busy. The caller keeps the flat mark then.
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, failIfMajorPerformanceCaveat: true });
  renderer.setClearColor(0x000000, 0);
  const gl = renderer.getContext();
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  if (isSoftwareRenderer(String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)))) {
    renderer.dispose();
    renderer.forceContextLoss();
    throw new Error("WebGL runs in software here");
  }

  const scene = new Scene();
  const generator = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const environment = generator.fromScene(room, 0.035);
  scene.environment = environment.texture;
  scene.environmentIntensity = 0.55;

  const base = new AmbientLight(0xe6ecff, 0.5);
  const key = new DirectionalLight(0xffffff, 1.05);
  key.position.set(10, 16, 30);
  const fill = new DirectionalLight(0x9db3ec, 0.8);
  fill.position.set(-30, -8, 12);
  scene.add(base, key, fill);

  const camera = new PerspectiveCamera(FOV, 1, 1, 400);
  camera.position.z = (EGG_HEIGHT * BLEED) / 2 / Math.tan((FOV * Math.PI) / 360);

  const egg = new Group();
  scene.add(egg);

  const geometry = new RoundedBoxGeometry(CUBE, CUBE, CUBE * 1.15, 5, 0.16);
  const tone = TONES[options.tone];
  const material = new MeshPhysicalMaterial({ color: tone.front, roughness: 0.3, clearcoat: 0.55, clearcoatRoughness: 0.35 });
  const sideMaterial = new MeshPhysicalMaterial({ color: tone.side, roughness: 0.34, clearcoat: 0.4, clearcoatRoughness: 0.4 });
  const meshes = CUBES.map((cube, index) => {
    const mesh = new Mesh(geometry, (index * 7) % 5 === 0 ? sideMaterial : material);
    egg.add(mesh);
    return { cube, mesh };
  });

  let frame = 0;
  let elapsed = options.entrance ? 0 : ENTRANCE_SECONDS;
  let previous = 0;
  let spread = options.spread();
  const pointer = { x: 0, y: 0 };
  const eased = { x: 0, y: 0 };
  let painted = false;
  let disposed = false;

  function draw(step: number) {
    const follow = 1 - Math.exp(-step * 4.5);
    eased.x += (pointer.x - eased.x) * follow;
    eased.y += (pointer.y - eased.y) * follow;
    spread += (options.spread() - spread) * (1 - Math.exp(-step * 9));

    for (const { cube, mesh } of meshes) {
      const pose = poseOf(cube, elapsed, spread);
      mesh.position.set(pose.position.x, pose.position.y, pose.position.z);
      mesh.rotation.set(pose.rotation.x, pose.rotation.y, pose.rotation.z);
      mesh.scale.setScalar(pose.scale);
      mesh.visible = pose.scale > 0;
    }
    egg.rotation.set(
      0.06 + eased.y * 0.28 + Math.sin(elapsed * 0.53) * 0.04,
      -0.28 + eased.x * 0.5 + Math.sin(elapsed * 0.37) * 0.12 + spread * 0.5,
      Math.sin(elapsed * 0.29) * 0.025,
    );
    egg.position.y = Math.sin(elapsed * 0.8) * 0.12;
    renderer.render(scene, camera);
    if (!painted) {
      painted = true;
      options.onFirstFrame();
    }
  }

  function tick(now: number) {
    frame = requestAnimationFrame(tick);
    // The first step after a pause is short, and a long gap (a hidden tab) is cut to a tenth of a second.
    const step = previous ? Math.min(0.1, (now - previous) / 1000) : 0;
    previous = now;
    elapsed += step;
    draw(step);
  }

  function onLost(event: Event) {
    event.preventDefault();
    options.onContextLost();
  }
  canvas.addEventListener("webglcontextlost", onLost);

  function resize() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    renderer.setPixelRatio(pixelRatio(window.devicePixelRatio, width, height));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (!frame) draw(0);
  }
  resize();

  return {
    setRunning(running) {
      if (disposed) return;
      if (running && !frame) {
        previous = 0;
        frame = requestAnimationFrame(tick);
      } else if (!running && frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    },
    setPointer(x, y) {
      pointer.x = x;
      pointer.y = y;
    },
    resize,
    dispose() {
      disposed = true;
      cancelAnimationFrame(frame);
      frame = 0;
      canvas.removeEventListener("webglcontextlost", onLost);
      geometry.dispose();
      material.dispose();
      sideMaterial.dispose();
      environment.dispose();
      room.dispose();
      generator.dispose();
      renderer.dispose();
    },
  };
}
