// CottonPet v2.0 Studio Enhancements (Blender 5.3 + BV1nn486sEbu Lessons 6, 7 & 8)
// Pure Three.js zero-extra-dependency upgrade for DengTa Web & Android:
//   1. Lesson 7 Curved Transparent PNG Anime Expression Decals (Eyes 3x2 + Mouth 2x2 + Cheek Blush)
//      supporting Neutral, Blink, Happy (+pink tongue), Surprised ('o'), Sleepy, Sad (watery eyes), Excited
//   2. 3D Surface-Fitted Coral Velvet Collar + Plush Bow + Little-Lighthouse Golden Bell +
//      Dual Damped-Spring Flowing Ribbons bound to `pet.named.chest`
//   3. Lesson 8 Cozy Pastel Cream Cake Seat Prop (`Cotton_CreamCake_Seat`)
// Strict WebGL resource hygiene: every geometry/material lives in named scene subgroups so
// `pet-runtime.js` disposes every shared resource exactly once (0 leaks, 0 double-disposes).

import * as THREE from 'three';

export const EYE_ATLAS_TILES = Object.freeze({
  Neutral: Object.freeze({ col: 0, row: 0 }),
  Blink: Object.freeze({ col: 1, row: 0 }),
  Happy: Object.freeze({ col: 2, row: 0 }),
  Surprised: Object.freeze({ col: 0, row: 1 }),
  Sleepy: Object.freeze({ col: 1, row: 1 }),
  Sad: Object.freeze({ col: 2, row: 1 }),
  Excited: Object.freeze({ col: 2, row: 0 }),
});

export const MOUTH_ATLAS_TILES = Object.freeze({
  Neutral: Object.freeze({ col: 0, row: 0 }),
  Blink: Object.freeze({ col: 0, row: 0 }),
  Happy: Object.freeze({ col: 1, row: 0 }),
  Surprised: Object.freeze({ col: 0, row: 1 }),
  Sleepy: Object.freeze({ col: 0, row: 0 }),
  Sad: Object.freeze({ col: 1, row: 1 }),
  Excited: Object.freeze({ col: 1, row: 0 }),
});

/**
 * Compute UV offset/repeat for a tile in a (cols x rows) top-down sprite atlas.
 * Three.js UV origin is bottom-left (flipY=true default for PNG), so row=0 maps to top half.
 */
export function computeAtlasTileUv(col, row, cols, rows, inset = 0.008) {
  const repX = 1 / cols - inset * 2;
  const repY = 1 / rows - inset * 2;
  const offX = col / cols + inset;
  const offY = 1 - (row + 1) / rows + inset;
  return { offX, offY, repX, repY };
}

export function resolveActiveV2Expression({
  manualExpression = 'auto',
  mode = 'idle',
  weights = null,
} = {}) {
  if (manualExpression && manualExpression !== 'auto' && Object.hasOwn(EYE_ATLAS_TILES, manualExpression)) {
    return manualExpression;
  }
  if (weights) {
    if ((weights.Sad || 0) >= 0.45) return 'Sad';
    if ((weights.Surprised || 0) >= 0.45) return 'Surprised';
    if ((weights.Happy || 0) >= 0.55 || (weights.Excited || 0) >= 0.65) return 'Happy';
    if ((weights.Sleepy || 0) >= 0.45) return 'Sleepy';
    if ((weights.Blink || 0) >= 0.52) return 'Blink';
  }
  if (mode === 'pet' || mode === 'brush' || mode === 'dance' || mode === 'greet' || mode === 'nod') return 'Happy';
  if (mode === 'rest') return 'Sleepy';
  return 'Neutral';
}

function createCurvedDecalGeometry(width, height, curveDepth, segs = 6) {
  const geo = new THREE.PlaneGeometry(width, height, segs, segs);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i += 1) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const nx = x / Math.max(1e-5, width * 0.5);
    const ny = y / Math.max(1e-5, height * 0.5);
    // Gentle spherical wrap around muzzle/cheeks so edges hug fur cleanly from 3/4 view
    const zCurve = -(nx * nx * 0.72 + ny * ny * 0.28) * curveDepth;
    pos.setZ(i, zCurve);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

function buildCollarAccessory(chestRest) {
  const group = new THREE.Group();
  group.name = 'Cotton_Collar_V2';

  // Local offset relative to chest bone [0, 0.265, 0.07]
  const cy = 0.290 - chestRest.y;
  const cz = 0.104 - chestRest.z;

  const ribbonMat = new THREE.MeshToonMaterial({ color: 0xe85a68 });
  const goldMat = new THREE.MeshToonMaterial({ color: 0xf9cd52 });
  const slitMat = new THREE.MeshBasicMaterial({ color: 0x3b2212 });

  // 1. Snug elliptical neck collar ring around Pomeranian chest ruff
  const bandPts = [];
  const segs = 40;
  for (let i = 0; i < segs; i += 1) {
    const a = (i / segs) * Math.PI * 2;
    const sinA = Math.sin(a);
    const cosA = Math.cos(a);
    // Slightly dip downward at +Z front chest so collar rests naturally on ruff
    const x = sinA * 0.140;
    const z = cz + cosA * 0.136;
    const y = cy - cosA * 0.015;
    bandPts.push(new THREE.Vector3(x, y, z));
  }
  const bandCurve = new THREE.CatmullRomCurve3(bandPts, true);
  const bandGeo = new THREE.TubeGeometry(bandCurve, 44, 0.0085, 8, true);
  const bandMesh = new THREE.Mesh(bandGeo, ribbonMat);
  bandMesh.name = 'Collar_Band';
  group.add(bandMesh);

  // 2. Plush Front Bow Knot at front (+Z)
  const bowAnchor = new THREE.Vector3(0, cy - 0.016, cz + 0.144);
  const knotGeo = new THREE.SphereGeometry(0.0115, 12, 10);
  const knot = new THREE.Mesh(knotGeo, ribbonMat);
  knot.scale.set(1.05, 0.88, 0.78);
  knot.position.copy(bowAnchor);
  group.add(knot);

  const loopGeo = new THREE.SphereGeometry(0.019, 14, 10);
  for (const side of [-1, 1]) {
    const loop = new THREE.Mesh(loopGeo, ribbonMat);
    loop.scale.set(1.22, 0.72, 0.44);
    loop.position.set(bowAnchor.x + side * 0.023, bowAnchor.y + 0.002, bowAnchor.z - 0.003);
    loop.rotation.z = side * 0.16;
    loop.rotation.y = -side * 0.22;
    group.add(loop);
  }

  // 3. Little-Lighthouse Golden Bell hanging snugly beneath bow
  const bellAnchor = new THREE.Vector3(0, bowAnchor.y - 0.019, bowAnchor.z + 0.005);
  const bellGeo = new THREE.SphereGeometry(0.013, 16, 12);
  const bell = new THREE.Mesh(bellGeo, goldMat);
  bell.position.copy(bellAnchor);
  group.add(bell);

  const ringGeo = new THREE.TorusGeometry(0.0132, 0.0022, 8, 20);
  const bellRing = new THREE.Mesh(ringGeo, goldMat);
  bellRing.position.copy(bellAnchor);
  bellRing.rotation.x = Math.PI * 0.5;
  group.add(bellRing);

  const slitGeo = new THREE.SphereGeometry(0.0042, 8, 6);
  const slit = new THREE.Mesh(slitGeo, slitMat);
  slit.scale.set(1.4, 0.45, 0.5);
  slit.position.set(bellAnchor.x, bellAnchor.y - 0.005, bellAnchor.z + 0.0115);
  group.add(slit);

  // 4. Dual Flowing Ribbons (pivoted at bow for smooth damped spring physics!)
  const ribbonGeo = new THREE.BoxGeometry(0.013, 0.076, 0.0032);
  ribbonGeo.translate(0, -0.038, 0);
  const ribbonPivots = [];
  for (const side of [-1, 1]) {
    const pivot = new THREE.Group();
    pivot.name = side > 0 ? 'Collar_Ribbon_L' : 'Collar_Ribbon_R';
    pivot.position.set(bowAnchor.x + side * 0.009, bowAnchor.y - 0.006, bowAnchor.z + 0.006);
    pivot.rotation.z = side * 0.28;
    pivot.rotation.x = -0.14;
    const strip = new THREE.Mesh(ribbonGeo, ribbonMat);
    pivot.add(strip);
    group.add(pivot);
    ribbonPivots.push({
      pivot,
      side,
      baseRotZ: side * 0.28,
      baseRotX: -0.14,
      angZ: 0,
      velZ: 0,
      angX: 0,
      velX: 0,
    });
  }

  return { group, ribbonPivots };
}

function buildCreamCakeProp() {
  const cakeGroup = new THREE.Group();
  cakeGroup.name = 'Cotton_CreamCake_Seat';
  cakeGroup.visible = false;

  const plateMat = new THREE.MeshToonMaterial({ color: 0xf4e6d8 });
  const spongeMat = new THREE.MeshToonMaterial({ color: 0xf7dca8 });
  const creamMat = new THREE.MeshToonMaterial({ color: 0xfff8ef });
  const berryMat = new THREE.MeshToonMaterial({ color: 0xec5b6c });
  const leafMat = new THREE.MeshToonMaterial({ color: 0x6ea86d });

  const plate = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.24, 0.018, 28), plateMat);
  plate.position.y = -0.098;
  cakeGroup.add(plate);

  const sponge = new THREE.Mesh(new THREE.CylinderGeometry(0.23, 0.236, 0.082, 28), spongeMat);
  sponge.position.y = -0.050;
  cakeGroup.add(sponge);

  const frosting = new THREE.Mesh(new THREE.CylinderGeometry(0.236, 0.232, 0.022, 28), creamMat);
  frosting.position.y = -0.004;
  cakeGroup.add(frosting);

  const dollopGeo = new THREE.SphereGeometry(0.024, 10, 8);
  const berryGeo = new THREE.ConeGeometry(0.019, 0.034, 10);
  const leafGeo = new THREE.CylinderGeometry(0.014, 0.004, 0.008, 6);
  for (let i = 0; i < 10; i += 1) {
    const a = (i / 10) * Math.PI * 2;
    const rx = Math.sin(a) * 0.198;
    const rz = Math.cos(a) * 0.198;
    const dollop = new THREE.Mesh(dollopGeo, creamMat);
    dollop.scale.set(1, 0.78, 1);
    dollop.position.set(rx, 0.012, rz);
    cakeGroup.add(dollop);
    if (i % 2 === 0) {
      const berry = new THREE.Mesh(berryGeo, berryMat);
      berry.position.set(rx * 0.98, 0.032, rz * 0.98);
      berry.rotation.z = i % 4 === 0 ? 0.14 : -0.14;
      cakeGroup.add(berry);
      const leaf = new THREE.Mesh(leafGeo, leafMat);
      leaf.position.set(rx * 0.98, 0.018, rz * 0.98);
      cakeGroup.add(leaf);
    }
  }
  return cakeGroup;
}

/**
 * Attach Cotton v2.0 visual upgrades (Collar+Bell+Spring Ribbons, Lesson-7 PNG Expression Decals,
 * and Lesson-8 Cream Cake Seat Prop) onto an existing B1857Character + Scene.
 */
export function attachCottonV2Enhancements({ scene, pet, baseUrl = '/', onTexturesReady = null }) {
  const chestRest = pet?.rest?.chest || new THREE.Vector3(0, 0.265, 0.07);
  const headRest = pet?.rest?.head || new THREE.Vector3(0, 0.365, 0.14);

  // 1. Coral Velvet Collar + Bow + Golden Bell + Dual Spring Ribbons
  const collar = buildCollarAccessory(chestRest);
  if (pet?.named?.chest) {
    pet.named.chest.add(collar.group);
  } else {
    scene.add(collar.group);
  }

  // 2. Lesson 8 Cream Cake Seat Prop (named group so InteractionProps empty-name lookup stays intact!)
  const cakeSeat = buildCreamCakeProp();
  scene.add(cakeSeat);

  // 3. Lesson 7 High-Res Transparent PNG Expression Decal Rig attached 100% cleanly to `pet.named.head`
  const decalGroup = new THREE.Group();
  decalGroup.name = 'Cotton_Expression_Decals_V2';
  decalGroup.visible = false; // Reveals once browser PNG textures finish loading (safe in headless Node tests!)

  const eyeGeo = createCurvedDecalGeometry(0.039, 0.039, 0.0055, 6);
  const mouthGeo = createCurvedDecalGeometry(0.038, 0.030, 0.006, 6);
  const blushGeo = createCurvedDecalGeometry(0.028, 0.018, 0.004, 4);
  const socketMaskGeo = new THREE.CircleGeometry(0.0155, 16);

  const eyeMatL = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    alphaTest: 0.38,
    side: THREE.DoubleSide,
    depthWrite: true,
  });
  const eyeMatR = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    alphaTest: 0.38,
    side: THREE.DoubleSide,
    depthWrite: true,
  });
  const mouthMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    alphaTest: 0.36,
    side: THREE.DoubleSide,
    depthWrite: true,
  });
  const blushMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.88,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  // Soft cream fur mask right behind PNG eyes so old flat dark vertex eyes never ghost behind happy/blink arcs!
  const maskMat = new THREE.MeshToonMaterial({
    color: 0xfdf6ec,
    side: THREE.DoubleSide,
  });

  const eyeL = new THREE.Mesh(eyeGeo, eyeMatL);
  eyeL.position.set(0.039 - headRest.x, 0.3845 - headRest.y, 0.215 - headRest.z);
  eyeL.rotation.y = 0.25;
  decalGroup.add(eyeL);

  const eyeR = new THREE.Mesh(eyeGeo, eyeMatR);
  eyeR.position.set(-0.039 - headRest.x, 0.3845 - headRest.y, 0.215 - headRest.z);
  eyeR.rotation.y = -0.25;
  decalGroup.add(eyeR);

  for (const side of [-1, 1]) {
    const mask = new THREE.Mesh(socketMaskGeo, maskMat);
    mask.position.set(side * 0.039 - headRest.x, 0.384 - headRest.y, 0.2115 - headRest.z);
    mask.rotation.y = side * 0.25;
    decalGroup.add(mask);
  }

  const mouth = new THREE.Mesh(mouthGeo, mouthMat);
  mouth.position.set(0 - headRest.x, 0.341 - headRest.y, 0.252 - headRest.z);
  mouth.rotation.x = 0.14;
  decalGroup.add(mouth);

  const blushMeshes = [];
  for (const side of [-1, 1]) {
    const blush = new THREE.Mesh(blushGeo, blushMat);
    blush.position.set(side * 0.058 - headRest.x, 0.362 - headRest.y, 0.203 - headRest.z);
    blush.rotation.y = side * 0.42;
    blush.visible = false; // P1-2: keep hidden until cotton_blush_decal.png loads (zero white rectangle flash!)
    decalGroup.add(blush);
    blushMeshes.push(blush);
  }

  if (pet?.named?.head) {
    pet.named.head.add(decalGroup);
  } else {
    scene.add(decalGroup);
  }

  let disposed = false;
  let eyeTexL = null;
  let eyeTexR = null;
  let mouthTex = null;
  let blushTex = null;
  let lastExpr = '';
  let loadedCount = 0;

  function applyExpressionUv(exprName, force = false) {
    if (!force && exprName === lastExpr) return;
    lastExpr = exprName;
    const eTile = EYE_ATLAS_TILES[exprName] || EYE_ATLAS_TILES.Neutral;
    const mTile = MOUTH_ATLAS_TILES[exprName] || MOUTH_ATLAS_TILES.Neutral;
    const eUv = computeAtlasTileUv(eTile.col, eTile.row, 3, 2, 0.008);
    const mUv = computeAtlasTileUv(mTile.col, mTile.row, 2, 2, 0.01);

    if (eyeTexL) {
      eyeTexL.repeat.set(eUv.repX, eUv.repY);
      eyeTexL.offset.set(eUv.offX, eUv.offY);
    }
    if (eyeTexR) {
      // Mirror horizontally for symmetrical right eye wing & catchlight!
      eyeTexR.repeat.set(-eUv.repX, eUv.repY);
      eyeTexR.offset.set(eUv.offX + eUv.repX, eUv.offY);
    }
    if (mouthTex) {
      mouthTex.repeat.set(mUv.repX, mUv.repY);
      mouthTex.offset.set(mUv.offX, mUv.offY);
    }
  }

  function hideLegacyEyeSparks() {
    for (const spark of pet?.eyeSparks || []) {
      if (spark) spark.visible = false;
    }
  }

  // Load high-res transparent PNG atlases ONLY in real browser/WebView (never fires fetch in Node tests!)
  if (typeof window !== 'undefined' && typeof Image !== 'undefined') {
    const loader = new THREE.TextureLoader();
    const prefix = `${baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`}cotton/`;
    const onPartLoaded = () => {
      loadedCount += 1;
      if (disposed) return;
      // P0-2: Always force UV crop whenever ANY atlas finishes loading so full 3x2/2x2 sheet is never shown!
      applyExpressionUv(lastExpr || 'Neutral', true);
      if (loadedCount >= 2) {
        decalGroup.visible = true;
        hideLegacyEyeSparks();
        onTexturesReady?.();
      }
    };

    loader.load(
      `${prefix}cotton_eyes_atlas.png`,
      (tex) => {
        if (disposed) { tex.dispose(); return; }
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        eyeTexL = tex;
        eyeTexR = tex.clone();
        eyeTexR.wrapS = THREE.RepeatWrapping;
        eyeTexR.wrapT = THREE.ClampToEdgeWrapping;
        eyeTexR.needsUpdate = true;
        eyeMatL.map = eyeTexL;
        eyeMatL.needsUpdate = true;
        eyeMatR.map = eyeTexR;
        eyeMatR.needsUpdate = true;
        onPartLoaded();
      },
      undefined,
      () => { /* Keep graceful fallback to B1857 vertex eyes if image unreachable */ },
    );

    loader.load(
      `${prefix}cotton_mouth_atlas.png`,
      (tex) => {
        if (disposed) { tex.dispose(); return; }
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        mouthTex = tex;
        mouthMat.map = mouthTex;
        mouthMat.needsUpdate = true;
        onPartLoaded();
      },
      undefined,
      () => {},
    );

    loader.load(
      `${prefix}cotton_blush_decal.png`,
      (tex) => {
        if (disposed) { tex.dispose(); return; }
        tex.colorSpace = THREE.SRGBColorSpace;
        blushTex = tex;
        blushMat.map = blushTex;
        blushMat.needsUpdate = true;
        for (const blush of blushMeshes) blush.visible = true;
        if (decalGroup.visible) onTexturesReady?.();
      },
      undefined,
      () => {},
    );
  }

  let clock = 0;

  return {
    collarGroup: collar.group,
    decalGroup,
    cakeSeat,
    setCakeSeat(visible) {
      cakeSeat.visible = Boolean(visible);
    },
    setNightMode(night) {
      maskMat.color.setHex(night ? 0xd9d2e8 : 0xfdf6ec);
    },
    impulse(ix = 0, iy = 0) {
      for (const r of collar.ribbonPivots) {
        r.velZ += ix * 2.4 + r.side * Math.abs(iy) * 1.1;
        r.velX += iy * 1.6;
      }
    },
    update(dt, {
      manualExpression = 'auto',
      mode = 'idle',
      weights = null,
      swayX = 0,
      beatEnergy = 0,
      petX = 0,
      petZ = 0,
    } = {}) {
      if (disposed) return;
      const safeDt = Math.min(0.05, Math.max(0, Number(dt) || 0));
      clock += safeDt;

      // 1. Sync Lesson-7 PNG Expression Decal UV to active emotion & suppress legacy 3D eye sparks
      const activeExpr = resolveActiveV2Expression({ manualExpression, mode, weights });
      applyExpressionUv(activeExpr);
      if (decalGroup.visible) hideLegacyEyeSparks();

      // 2. Damped harmonic secondary spring physics on the Dual Collar Ribbons!
      const stiffness = 36;
      const damping = 5.4;
      for (const r of collar.ribbonPivots) {
        const driveZ = swayX * 0.45 + Math.sin(clock * 6.2 + r.side) * beatEnergy * 0.28;
        const driveX = -Math.abs(swayX) * 0.25 - beatEnergy * 0.18;
        const accZ = (driveZ - r.angZ) * stiffness - r.velZ * damping;
        const accX = (driveX - r.angX) * stiffness - r.velX * damping;
        r.velZ += accZ * safeDt;
        r.velX += accX * safeDt;
        r.angZ = THREE.MathUtils.clamp(r.angZ + r.velZ * safeDt, -0.58, 0.58);
        r.angX = THREE.MathUtils.clamp(r.angX + r.velX * safeDt, -0.45, 0.45);
        r.pivot.rotation.z = r.baseRotZ + r.angZ;
        r.pivot.rotation.x = r.baseRotX + r.angX;
      }

      // 3. Keep Cake Seat centered beneath Cotton when active
      if (cakeSeat.visible) {
        cakeSeat.position.x = petX;
        cakeSeat.position.z = petZ + 0.01;
      }
    },
    markDisposed() {
      disposed = true;
    },
  };
}
