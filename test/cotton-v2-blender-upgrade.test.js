import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import * as THREE from 'three';

import { B1857Character } from '../src/cotton/upstream/b1857-character.js';
import {
  EYE_ATLAS_TILES,
  MOUTH_ATLAS_TILES,
  computeAtlasTileUv,
  resolveActiveV2Expression,
  attachCottonV2Enhancements,
} from '../src/cotton/cotton-v2-enhancements.js';
import { EXPRESSION_LABELS } from '../src/cotton/expressions.js';

const rawAsset = JSON.parse(readFileSync(new URL('../public/cotton/b1857.json', import.meta.url)));
const vrmUrl = new URL('../public/cotton/cotton-pomeranian.vrm', import.meta.url);

function parseGlbJson(buf) {
  const magic = buf.readUInt32LE(0);
  const version = buf.readUInt32LE(4);
  const totalLen = buf.readUInt32LE(8);
  assert.equal(magic, 0x46546c67, 'GLB magic must equal glTF');
  assert.equal(version, 2, 'GLB version must be 2');
  assert.equal(totalLen, buf.length, 'GLB header length must match file size');
  const jsonChunkLen = buf.readUInt32LE(12);
  const jsonChunkType = buf.readUInt32LE(16);
  assert.equal(jsonChunkType, 0x4e4f534a, 'first chunk must be JSON');
  const gltf = JSON.parse(buf.subarray(20, 20 + jsonChunkLen).toString('utf8'));
  const binChunkOffset = 20 + jsonChunkLen + 8;
  return { gltf, binChunkOffset };
}

test('VRM 2.0 binary contract: VRM 1.0 meta thumbnail, 5 SpringBone chains, isBinary PNG expressions & restPositionPose', () => {
  const stat = statSync(vrmUrl);
  assert.ok(stat.size > 1_000_000 && stat.size < 6_000_000, `VRM v2 size should stay lean (actual=${stat.size})`);
  const buf = readFileSync(vrmUrl);
  const { gltf, binChunkOffset } = parseGlbJson(buf);

  const vrm = gltf.extensions?.VRMC_vrm;
  const sb = gltf.extensions?.VRMC_springBone;
  assert.ok(vrm, 'VRMC_vrm extension must exist');
  assert.equal(vrm.specVersion, '1.0');
  assert.equal(typeof vrm.meta?.thumbnailImage, 'number', 'Lesson 8 VRM thumbnail must be embedded');
  assert.ok(Object.keys(vrm.humanoid?.humanBones || {}).length >= 17, '17 humanoid bones mapped');

  // Lesson 7 Expressions: isBinary + overrideBlink/overrideMouth anti-stacking
  const presets = vrm.expressions?.preset || {};
  for (const name of ['blink', 'happy', 'surprised', 'relaxed', 'sad', 'aa']) {
    assert.ok(presets[name]?.morphTargetBinds?.length >= 1, `preset ${name} must bind morph targets`);
    assert.equal(presets[name]?.isBinary, true, `preset ${name} must use binary cutout snap`);
  }
  assert.equal(presets.happy.overrideBlink, 'block');
  assert.equal(presets.happy.overrideMouth, 'block');
  assert.equal(presets.sad.overrideBlink, 'block');

  // Lesson 6 Multi-Segment SpringBones & Layered Colliders
  assert.ok(sb, 'VRMC_springBone extension must exist');
  assert.equal(sb.springs.length, 5, '2 ears + 1 tail + 2 collar ribbons = 5 chains');
  const totalJoints = sb.springs.reduce((acc, s) => acc + (s.joints?.length || 0), 0);
  assert.equal(totalJoints, 19, '3+3+5+4+4 = 19 multi-segment SpringBone joints (14 active segments)');
  assert.equal(sb.colliders.length, 5);
  assert.equal(sb.colliderGroups.length, 3);

  // All 7 materials must use MToon 1.0
  assert.ok(gltf.materials.length >= 7);
  for (const mat of gltf.materials) {
    assert.ok(mat.extensions?.VRMC_materials_mtoon, `Material ${mat.name} must enable VRMC_materials_mtoon`);
  }

  // Regression guard against VRM autoPose T-pose paw stretching!
  const parents = new Map();
  gltf.nodes.forEach((n, idx) => {
    for (const c of n.children || []) parents.set(c, idx);
  });
  const worldMat = (idx) => {
    const chain = [];
    let cur = idx;
    while (cur !== undefined) {
      chain.unshift(cur);
      cur = parents.get(cur);
    }
    const m = new THREE.Matrix4();
    for (const ni of chain) {
      const node = gltf.nodes[ni];
      const lm = new THREE.Matrix4();
      const pos = node.translation ? new THREE.Vector3(...node.translation) : new THREE.Vector3();
      const quat = node.rotation ? new THREE.Quaternion(...node.rotation) : new THREE.Quaternion();
      const scl = node.scale ? new THREE.Vector3(...node.scale) : new THREE.Vector3(1, 1, 1);
      lm.compose(pos, quat, scl);
      m.multiply(lm);
    }
    return m;
  };
  const skin = gltf.skins[0];
  const ibmAcc = gltf.accessors[skin.inverseBindMatrices];
  const ibmBv = gltf.bufferViews[ibmAcc.bufferView];
  const ibmStart = binChunkOffset + (ibmBv.byteOffset || 0) + (ibmAcc.byteOffset || 0);
  let checkedPaws = 0;
  for (let ji = 0; ji < skin.joints.length; ji += 1) {
    const ni = skin.joints[ji];
    const bname = gltf.nodes[ni].name;
    if (bname === 'fore.L.paw' || bname === 'fore.R.paw') {
      checkedPaws += 1;
      const wm = worldMat(ni);
      const nodePos = new THREE.Vector3().setFromMatrixPosition(wm);
      const elems = [];
      for (let k = 0; k < 16; k += 1) elems.push(buf.readFloatLE(ibmStart + ji * 64 + k * 4));
      const bindMat = new THREE.Matrix4().fromArray(elems).invert();
      const bindPos = new THREE.Vector3().setFromMatrixPosition(bindMat);
      assert.ok(
        nodePos.distanceTo(bindPos) < 0.015,
        `${bname} must stay in seated restPositionPose (dist=${nodePos.distanceTo(bindPos).toFixed(4)})`,
      );
    }
  }
  assert.equal(checkedPaws, 2, 'must inspect both fore.L.paw and fore.R.paw');
});

test('Public v2.0 PNG expression atlases & baked fur texture exist with valid PNG signatures', () => {
  const files = ['cotton_eyes_atlas.png', 'cotton_mouth_atlas.png', 'cotton_blush_decal.png', 'cotton_fur_2k.png'];
  for (const name of files) {
    const data = readFileSync(new URL(`../public/cotton/${name}`, import.meta.url));
    assert.equal(data[0], 0x89, `${name} PNG signature byte 0`);
    assert.equal(data[1], 0x50, `${name} PNG signature byte 1`);
    assert.equal(data[2], 0x4e, `${name} PNG signature byte 2`);
    assert.equal(data[3], 0x47, `${name} PNG signature byte 3`);
    assert.ok(data.length > 5_000, `${name} should be non-empty high-res PNG`);
  }
});

test('Cotton v2.0 enhancements: UV tile mapping, Sad/Excited resolution, collar spring sway & named cake prop', () => {
  assert.equal(EXPRESSION_LABELS.Sad, '委屈汪');
  assert.ok(EYE_ATLAS_TILES.Sad && MOUTH_ATLAS_TILES.Sad);

  const sadUv = computeAtlasTileUv(2, 1, 3, 2, 0.008);
  assert.ok(sadUv.offX > 0.66 && sadUv.offX < 0.68);
  assert.ok(sadUv.offY > 0 && sadUv.offY < 0.02);

  assert.equal(resolveActiveV2Expression({ manualExpression: 'Sad' }), 'Sad');
  assert.equal(resolveActiveV2Expression({ manualExpression: 'auto', weights: { Happy: 0.9 } }), 'Happy');
  assert.equal(resolveActiveV2Expression({ manualExpression: 'auto', mode: 'rest' }), 'Sleepy');
  assert.equal(resolveActiveV2Expression({ manualExpression: 'auto', mode: 'idle' }), 'Neutral');

  const scene = new THREE.Scene();
  const pet = new B1857Character({ asset: rawAsset });
  scene.add(pet.group);
  const v2 = attachCottonV2Enhancements({ scene, pet, baseUrl: '/' });

  assert.equal(v2.collarGroup.name, 'Cotton_Collar_V2');
  assert.equal(v2.decalGroup.name, 'Cotton_Expression_Decals_V2');
  assert.equal(v2.cakeSeat.name, 'Cotton_CreamCake_Seat', 'named cake group preserves empty-name InteractionProps lookup');
  assert.equal(v2.cakeSeat.visible, false);

  v2.setCakeSeat(true);
  assert.equal(v2.cakeSeat.visible, true);

  // Verify collar ribbon spring impulse produces smooth bounded rotation
  const ribL = v2.collarGroup.getObjectByName('Collar_Ribbon_L');
  assert.ok(ribL, 'Collar_Ribbon_L must exist');
  const restZ = ribL.rotation.z;
  v2.impulse(1.6, 0.5);
  v2.update(0.033, { manualExpression: 'Sad', beatEnergy: 0.9, swayX: 0.5, petX: 0.12, petZ: -0.05 });
  assert.notEqual(ribL.rotation.z, restZ, 'ribbon spring responds dynamically to impulse');
  assert.equal(v2.cakeSeat.position.x, 0.12);

  v2.markDisposed();
  const geos = new Set();
  const mats = new Set();
  scene.traverse((obj) => {
    if (obj.geometry) geos.add(obj.geometry);
    for (const m of [].concat(obj.material || [])) if (m) mats.add(m);
  });
  geos.forEach((g) => g.dispose());
  mats.forEach((m) => m.dispose());
  pet.skeleton.dispose();
});

test('P0-2 & P1-2 regression: async TextureLoader crops initial Neutral UV, fires onTexturesReady, hides blush until loaded & hides legacy eyeSparks', () => {
  const prevWindow = globalThis.window;
  const prevImage = globalThis.Image;
  const origLoad = THREE.TextureLoader.prototype.load;
  const queued = [];
  let readyCalls = 0;

  globalThis.window = {};
  globalThis.Image = class {};
  THREE.TextureLoader.prototype.load = function mockLoad(url, onLoad) {
    queued.push({ url, onLoad });
    return new THREE.Texture();
  };

  const scene = new THREE.Scene();
  const pet = new B1857Character({ asset: rawAsset });
  scene.add(pet.group);

  try {
    const v2 = attachCottonV2Enhancements({
      scene,
      pet,
      baseUrl: '/',
      onTexturesReady: () => { readyCalls += 1; },
    });

    // Simulate frame 1 running BEFORE async TextureLoader resolves (P0-2 repro!)
    v2.update(0.016, { manualExpression: 'auto', mode: 'idle' });
    assert.equal(v2.decalGroup.visible, false);
    assert.equal(queued.length, 3, 'should request eyes, mouth & blush PNGs');

    // Blush meshes must stay hidden before blush PNG resolves (P1-2 repro!)
    const blushMeshes = v2.decalGroup.children.filter((m) => m.material?.opacity === 0.88);
    assert.equal(blushMeshes.length, 2);
    assert.ok(blushMeshes.every((m) => m.visible === false));

    // Resolve eyes + mouth textures
    const eyesTex = new THREE.Texture();
    const mouthTex = new THREE.Texture();
    const blushTex = new THREE.Texture();
    queued.find((q) => q.url.includes('cotton_eyes_atlas.png')).onLoad(eyesTex);
    queued.find((q) => q.url.includes('cotton_mouth_atlas.png')).onLoad(mouthTex);

    // P0-2 verified: Neutral tile MUST be cropped (repeat < 0.4, NOT full 1.0 atlas!)
    assert.equal(v2.decalGroup.visible, true);
    assert.ok(eyesTex.repeat.x < 0.35 && eyesTex.repeat.y < 0.5, `eyes UV must be cropped (repeat=${eyesTex.repeat.x},${eyesTex.repeat.y})`);
    assert.ok(mouthTex.repeat.x < 0.5 && mouthTex.repeat.y < 0.5, `mouth UV must be cropped (repeat=${mouthTex.repeat.x},${mouthTex.repeat.y})`);
    assert.equal(readyCalls, 1, 'onTexturesReady fires to redraw static/reducedMotion frames');
    assert.ok((pet.eyeSparks || []).every((s) => s.visible === false), 'legacy 3D eyeSparks hidden once PNG eyes active');
    assert.ok(blushMeshes.every((m) => m.visible === false), 'blush remains hidden until blush PNG loads');

    // Resolve blush texture -> blush becomes visible and triggers redraw
    queued.find((q) => q.url.includes('cotton_blush_decal.png')).onLoad(blushTex);
    assert.ok(blushMeshes.every((m) => m.visible === true));
    assert.equal(readyCalls, 2);

    v2.markDisposed();
    const geos = new Set();
    const mats = new Set();
    const texs = new Set();
    scene.traverse((obj) => {
      if (obj.geometry) geos.add(obj.geometry);
      for (const m of [].concat(obj.material || [])) {
        if (!m) continue;
        mats.add(m);
        for (const val of Object.values(m)) if (val?.isTexture) texs.add(val);
      }
    });
    geos.forEach((g) => g.dispose());
    texs.forEach((t) => t.dispose());
    mats.forEach((m) => m.dispose());
    pet.skeleton.dispose();
  } finally {
    THREE.TextureLoader.prototype.load = origLoad;
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    if (prevImage === undefined) delete globalThis.Image; else globalThis.Image = prevImage;
  }
});
