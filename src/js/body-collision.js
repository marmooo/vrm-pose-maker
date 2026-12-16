/**
 * 体との衝突判定の部品(髪などの揺れものは対象外)。
 *
 * - bodyFill: 体(肌・服。髪と両腕を除く)の前後の広がりを、上下・左右の格子ごとに記録する
 * - fillDepth / fillExit: 点が体の中にあるか、あれば何m入っているか・どちらへ出せばよいか
 * - handSamples: 手と指先の判定点
 * - moveWithin: 「動かしてよいか」を返す関数だけで、手前まで進める(判定の中身に依存しない)
 */
import * as THREE from "three";

export const HAND_CLEAR = [
  ["Hand", 0.022],
  ["MiddleProximal", 0.02],
  ["MiddleIntermediate", 0.018],
  ["MiddleDistal", 0.016],
  ["IndexProximal", 0.018],
  ["IndexDistal", 0.016],
  ["RingDistal", 0.016],
  ["LittleDistal", 0.016],
  ["ThumbDistal", 0.016],
];

const FILL_CELL = 0.005; // 体の前後の広がりを調べる格子(m)

/**
 * 体(肌・服。髪と両腕は除く)の、前後方向(体の向き)の広がりを、上下・左右の格子ごとに集める。
 * 手や腕が、体の中(前の面より奥、かつ後ろの面より手前)に入っているかを調べるのに使う。
 * 肌の頂点からの距離だけでは、目穴や大きな面の中ほどから、体の中へ入れてしまうため。
 */
export function bodyFill(vrm) {
  const scale = vrm.scene.scale.x;
  const cell = FILL_CELL * scale;
  const hips = vrm.humanoid.getNormalizedBoneNode("hips");
  const frame = hips
    ? hips.getWorldQuaternion(new THREE.Quaternion()).invert()
    : new THREE.Quaternion();
  const arms = new Set();
  for (const side of ["left", "right"]) {
    vrm.humanoid.getRawBoneNode(`${side}UpperArm`)?.traverse((n) =>
      arms.add(n)
    );
  }
  const front = new Map(), back = new Map();
  const key = (i, j) => (i + 8192) * 16384 + (j + 8192);
  const v = new THREE.Vector3();
  vrm.scene.updateMatrixWorld(true);
  vrm.scene.traverse((o) => {
    if (!o.isSkinnedMesh || !o.visible) return;
    const names = o.name + [o.material].flat().map((m) => m?.name ?? "").join();
    if (/hair/i.test(names)) return;
    o.skeleton.update();
    const { position, skinIndex, skinWeight } = o.geometry.attributes;
    const n = position.count;
    const pts = new Array(n);
    for (let i = 0; i < n; i++) {
      let arm = false;
      if (skinIndex) {
        let best = 0;
        for (let k = 1; k < 4; k++) {
          if (
            skinWeight.getComponent(i, k) > skinWeight.getComponent(i, best)
          ) {
            best = k;
          }
        }
        arm = arms.has(o.skeleton.bones[skinIndex.getComponent(i, best)]);
      }
      if (arm) continue;
      o.getVertexPosition(i, v);
      pts[i] = v.clone().applyMatrix4(o.matrixWorld).applyQuaternion(frame);
    }
    const index = o.geometry.index;
    const count = index ? index.count : n;
    for (let t = 0; t + 2 < count; t += 3) {
      const a = pts[index ? index.getX(t) : t];
      const b = pts[index ? index.getX(t + 1) : t + 1];
      const c = pts[index ? index.getX(t + 2) : t + 2];
      if (!a || !b || !c) continue;
      const i0 = Math.floor(Math.min(a.x, b.x, c.x) / cell);
      const i1 = Math.floor(Math.max(a.x, b.x, c.x) / cell);
      const j0 = Math.floor(Math.min(a.y, b.y, c.y) / cell);
      const j1 = Math.floor(Math.max(a.y, b.y, c.y) / cell);
      if ((i1 - i0 + 1) * (j1 - j0 + 1) > 40000) continue;
      const det = (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          let z;
          if (Math.abs(det) < 1e-12) {
            z = Math.max(a.z, b.z, c.z);
          } else {
            const x = (i + 0.5) * cell, y = (j + 0.5) * cell;
            const l1 = ((b.y - c.y) * (x - c.x) + (c.x - b.x) * (y - c.y)) /
              det;
            const l2 = ((c.y - a.y) * (x - c.x) + (a.x - c.x) * (y - c.y)) /
              det;
            const l3 = 1 - l1 - l2;
            if (l1 < -0.15 || l2 < -0.15 || l3 < -0.15) continue;
            z = l1 * a.z + l2 * b.z + l3 * c.z;
          }
          const k = key(i, j);
          if (!(front.get(k) >= z)) front.set(k, z);
          if (!(back.get(k) <= z)) back.set(k, z);
        }
      }
    }
  });
  return { cell, frame, front, back, key };
}

const _fp = new THREE.Vector3();
const TIP_OF = [
  ["MiddleDistal", "MiddleIntermediate"],
  ["IndexDistal", "IndexIntermediate"],
  ["RingDistal", "RingIntermediate"],
  ["LittleDistal", "LittleIntermediate"],
  ["ThumbDistal", "ThumbProximal"],
];
/** 手の判定点: 手・指の関節と、指先(遠位の骨を先へ延ばした点) */
export function handSamples(vrm, side) {
  const out = [];
  for (const [name] of HAND_CLEAR) {
    const n = vrm.humanoid.getRawBoneNode(`${side}${name}`);
    if (n) out.push(n.getWorldPosition(new THREE.Vector3()));
  }
  for (const [d, m] of TIP_OF) {
    const a = vrm.humanoid.getRawBoneNode(`${side}${d}`);
    const b = vrm.humanoid.getRawBoneNode(`${side}${m}`);
    if (!a || !b) continue;
    const pa = a.getWorldPosition(new THREE.Vector3());
    out.push(
      pa.clone().add(
        pa.clone().sub(b.getWorldPosition(new THREE.Vector3())).multiplyScalar(
          0.6,
        ),
      ),
    );
  }
  return out;
}

/** p を体の外へ出す、いちばん近い面への向きと深さ(world)。外なら null */
export function fillExit(fill, p, tolerance = 0) {
  if (!fill || fill.front.size === 0) return null;
  _fp.copy(p).applyQuaternion(fill.frame);
  const k = fill.key(
    Math.floor(_fp.x / fill.cell),
    Math.floor(_fp.y / fill.cell),
  );
  const f = fill.front.get(k);
  if (f === undefined) return null;
  const b = fill.back.get(k);
  const up = f - _fp.z, down = _fp.z - b;
  if (Math.min(up, down) <= tolerance) return null;
  const inv = fill.frame.clone().invert();
  const depth = Math.min(up, down);
  return new THREE.Vector3(0, 0, up < down ? 1 : -1)
    .applyQuaternion(inv).multiplyScalar(depth);
}

/** p が体の中にあるとき、いちばん近い面までの深さ(m)。体の外なら 0 */
export function fillDepth(fill, p, tolerance = 0) {
  if (!fill || fill.front.size === 0) return 0;
  _fp.copy(p).applyQuaternion(fill.frame);
  const k = fill.key(
    Math.floor(_fp.x / fill.cell),
    Math.floor(_fp.y / fill.cell),
  );
  const f = fill.front.get(k);
  if (f === undefined) return 0;
  const b = fill.back.get(k);
  const d = Math.min(f - _fp.z, _fp.z - b);
  return d > tolerance ? d : 0;
}

/**
 * from(問題ない位置)から to へ動かしたい。ok(位置) が true の、いちばん先まで進めた位置を返す。
 * to がそのまま問題なければ to。途中から先がだめなら、二分探索で境目の手前を返す(from は ok とみなす)。
 */
export function moveWithin(from, to, ok, steps = 4) {
  if (ok(to)) return to.clone();
  let lo = 0, hi = 1;
  const p = new THREE.Vector3();
  for (let i = 0; i < steps; i++) {
    const mid = (lo + hi) / 2;
    p.copy(from).lerp(to, mid);
    if (ok(p)) lo = mid;
    else hi = mid;
  }
  return from.clone().lerp(to, lo);
}

/**
 * p から体の面までの、前後方向の符号つきの距離(m)。体の中なら正(近い面までの深さ)、外なら負。
 * 体の前後の広がりが無い所(体の横など)は -Infinity。腕の太さ(半径)を足して、腕の表面のめり込みを見るのに使う。
 */
export function fillSigned(fill, p) {
  if (!fill || fill.front.size === 0) return -Infinity;
  _fp.copy(p).applyQuaternion(fill.frame);
  const k = fill.key(
    Math.floor(_fp.x / fill.cell),
    Math.floor(_fp.y / fill.cell),
  );
  const f = fill.front.get(k);
  if (f === undefined) return -Infinity;
  return Math.min(f - _fp.z, _fp.z - fill.back.get(k));
}
