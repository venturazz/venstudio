/**
 * VENSTUDIO page contract, in the smallest form that is still honest:
 *
 *   props                       what the worker sends (width, height, fps, durationSec, and in a real
 *                               page shots/beats/font)
 *   init(props)                 builds the scene once, and RETURNS { totalFrames, fps, width, height }
 *   renderFrame(frame)          draws frame N — the ONLY place time advances
 *   measure(frame)              reports on the frame already on screen, without advancing anything
 *
 * `measure` must not re-pose the scene. The worker evaluates it after drawing, so anything it does
 * to the state is a lie about the frame it claims to measure. The mask pass inside measureContract
 * draws with the current camera and then puts the page back.
 */
import * as THREE from "three";
import { maskMaterial, measureContract } from "/lib/silhouette.mjs";

let renderer, scene, camera, cube, mask;
const props = { width: 960, height: 540, fps: 30, durationSec: 6 };

/** Everything that depends on time lives here, and only renderFrame calls it. */
function pose(frame) {
  const t = frame / props.fps;
  cube.position.set(Math.sin(t * 1.4) * 1.6, Math.cos(t * 0.9) * 0.5, 0);
  cube.rotation.set(t * 0.7, t * 1.1, 0);
}

window.VENSTUDIO = {
  props,

  init(overrides = {}) {
    Object.assign(props, overrides);
    const { width, height } = props;

    renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    renderer.setSize(width, height);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    document.body.appendChild(renderer.domElement);

    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x22303c);

    camera = new THREE.PerspectiveCamera(38, width / height, 0.1, 100);
    camera.position.set(0, 1.1, 6.2);
    camera.lookAt(0, 0, 0);

    scene.add(new THREE.HemisphereLight(0xdfe9f5, 0x2a3540, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 1.4);
    key.position.set(3, 5, 4);
    scene.add(key);

    cube = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4), new THREE.MeshStandardMaterial({ color: 0xf0a03c, roughness: 0.45 }));
    scene.add(cube);

    mask = maskMaterial(THREE);

    // The worker refuses a page whose init() resolves to nothing: it wants the timeline it will draw.
    return { totalFrames: props.durationSec * props.fps, fps: props.fps, width, height };
  },

  renderFrame(frame) {
    pose(frame);
    renderer.render(scene, camera);
  },

  /** box, coverage, clipping and brightness of the frame that is on screen right now. */
  measure(frame) {
    const redraw = () => renderer.render(scene, camera);
    const m = measureContract({ THREE, renderer, camera, subjects: [cube], mask, redraw });
    return { frame, ...m };
  },
};