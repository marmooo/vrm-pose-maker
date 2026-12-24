/**
 * floor-settle.js - 体(お尻・お腹・背中)を床に付けたあと、床にめり込んだ部位を戻す
 *
 * IK は、めり込みを許したまま解く(そのほうが解きやすい)。解いたあとで
 * 1. 触れる面がちょうど床に来るように、腰を上下させる
 * 2. 床より下に出た部位(つま先・脚・腕・指・頭・胸)の関節を、先端側から少しずつ回して戻す
 * 3. 戻しすぎた関節は、床に触れる手前まで、元の向きへ近づける(脚が宙に浮かないように)
 * こうすると、接地の機能がモデルごと持ち上げて、触れる面が浮くことがない。
 */
import * as THREE from "three";

// 部位ごとに回す関節(先端側から)
const REGIONS = {
  trunk: ["upperChest", "chest", "spine"],
  head: ["head", "neck"],
};
for (const side of ["left", "right"]) {
  REGIONS[`${side}Arm`] = ["Hand", "LowerArm", "UpperArm"].map((n) => side + n);
  REGIONS[`${side}Leg`] = ["Toes", "Foot", "LowerLeg", "UpperLeg"].map((n) =>
    side + n
  );
}
const STEPS = [15, 6, 2].map((d) => d * Math.PI / 180);
const TRUNK_LIMIT = 20 * Math.PI / 180; // 胴の関節は、元の向きからこの角度まで(大きく曲げると、姿勢が崩れる)
const NEAR_FLOOR = 0.02; // 戻すときに、必ず測る頂点の範囲(床からの高さ m)
const TOLERANCE = 0.002; // これ以下のめり込みは、直さない(m)
const CONTACT_RADIUS = 0.15; // 接触点から水平にこの距離までを、触れる面とみなす(m)
const TILT_DEPTH = 0.015; // 関節を曲げても、これ以上沈んだままのときだけ、体ごと起こす(m)
const TILT_LIMIT = 60 * Math.PI / 180; // 体ごと起こす角度の上限(大きく回すと、触れる面が床から離れる)
const MAX_VERTICES = 400; // 部位ごとに測る頂点の数の上限(めり込んでいる頂点は、別に必ず測る)
const AXES = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((a) =>
  new THREE.Vector3(...a)
);
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();

/** ボーン(正規化前)が、どの部位か。指や補助ボーンは、親をたどって決める */
function regionOf(bone, names) {
  for (let o = bone; o; o = o.parent) {
    const name = names.get(o);
    if (!name) continue;
    if (name === "hips") return "hips";
    for (const [region, bones] of Object.entries(REGIONS)) {
      if (bones.includes(name)) return region;
    }
    if (/Shoulder$/.test(name)) return "trunk";
    if (/Eye$|^jaw$/.test(name)) return "head";
  }
  return null;
}

/** ひざから先(すね・足・指)の骨か */
function belowKnee(bone, names) {
  for (let o = bone; o; o = o.parent) {
    if (/LowerLeg$/.test(names.get(o) ?? "")) return true;
  }
  return false;
}

/**
 * 頂点を、速く測れる形にする。仕上げ処理では同じ頂点を何千回も測るので、
 * モーフを反映したバインド時の位置と、ボーン・ウェイトを、先に取り出しておく。
 * ボーンの行列は、測る頂点が使うものだけを、姿勢を変えるたびに 1 回だけ求める。
 */
function createSkinner() {
  const slots = new Map(); // 骨格 → ボーンごとの行列の置き場
  let stamp = 0;
  const slotOf = (skeleton, i) => {
    let list = slots.get(skeleton);
    if (!list) slots.set(skeleton, list = []);
    return list[i] ??= {
      bone: skeleton.bones[i],
      inverse: skeleton.boneInverses[i],
      matrix: new THREE.Matrix4(),
      stamp: -1,
    };
  };
  return {
    /** 姿勢を変えたら呼ぶ(覚えた行列を捨てる) */
    invalidate: () => stamp++,
    vertex(mesh, i) {
      const { skinIndex, skinWeight } = mesh.geometry.attributes;
      const at = THREE.Mesh.prototype.getVertexPosition.call(
        mesh,
        i,
        new THREE.Vector3(),
      ).applyMatrix4(mesh.bindMatrix);
      const refs = [];
      for (let k = 0; k < 4; k++) {
        const w = skinWeight.getComponent(i, k);
        if (w) {
          refs.push([slotOf(mesh.skeleton, skinIndex.getComponent(i, k)), w]);
        }
      }
      return { at, refs };
    },
    /** 頂点のワールド座標(返る値は、次の呼び出しで書き換わる) */
    world({ at, refs }) {
      let x = 0, y = 0, z = 0;
      for (const [slot, w] of refs) {
        if (slot.stamp !== stamp) {
          slot.matrix.multiplyMatrices(slot.bone.matrixWorld, slot.inverse);
          slot.stamp = stamp;
        }
        const e = slot.matrix.elements;
        x += w * (e[0] * at.x + e[4] * at.y + e[8] * at.z + e[12]);
        y += w * (e[1] * at.x + e[5] * at.y + e[9] * at.z + e[13]);
        z += w * (e[2] * at.x + e[6] * at.y + e[10] * at.z + e[14]);
      }
      return _p.set(x, y, z);
    },
  };
}

/**
 * @param {object} opts
 * @param {Array<{mesh: THREE.SkinnedMesh, bone: THREE.Object3D, all: number[]}>} opts.groups 体の頂点(揺れ物を除く)
 * @param {THREE.Vector3} opts.contact 触れる点(ワールド)
 * @param {number} opts.floor 床の高さ
 * @param {boolean} [opts.lower] すね・足を触れる面に含めるか(すねなどを選んだとき)
 * @param {Set<string>} [opts.lock] 動かさない関節(触れる点より根元側)
 * @param {Set<string>} opts.fixed 動かさない部位(手や足の目標がある。座るときは胴も)
 * @param {(node: THREE.Object3D, name: string) => void} opts.clamp 関節を可動域に収める
 */
export function settleOnFloor(
  vrm,
  {
    groups,
    contact,
    floor,
    fixed,
    clamp,
    lower = false,
    radius = CONTACT_RADIUS,
    lock = new Set(),
  },
) {
  const hm = vrm.humanoid;
  const names = new Map();
  for (const name of Object.keys(hm.humanBones ?? {})) {
    const raw = hm.getRawBoneNode(name);
    if (raw) names.set(raw, name);
  }
  vrm.scene.updateMatrixWorld(true);
  const skinner = createSkinner();
  const regions = new Map();
  // 複数のメッシュが同じ頂点データを共有するモデルでは、同じ頂点は 1 回だけ測る
  const seen = new Map();
  // 触れる面の候補: 腰・胴・太もも。足は入れない(尻の近くにあると、足が床に合わさり、尻が浮く)
  const surface = [];
  for (const g of groups) {
    const region = regionOf(g.bone, names);
    if (!region) continue;
    if (!regions.has(region)) regions.set(region, []);
    const key = g.mesh.geometry.attributes.skinIndex;
    if (!seen.has(key)) seen.set(key, new Set());
    const touches = lower ||
      (/^(hips|trunk|leftLeg|rightLeg)$/.test(region) &&
        !belowKnee(g.bone, names));
    for (const i of g.all) {
      if (seen.get(key).has(i)) continue;
      seen.get(key).add(i);
      const v = skinner.vertex(g.mesh, i);
      regions.get(region).push(v);
      if (touches) surface.push(v);
    }
  }

  const update = () => {
    vrm.scene.updateMatrixWorld(true); // 腰の位置は、ワールド座標で実際のボーンへ渡るので、先に更新する
    hm.update();
    vrm.scene.updateMatrixWorld(true);
    skinner.invalidate();
  };
  const world = skinner.world;

  // 触れる面: 候補のうち、接触点の真下のあたり
  const hips = hm.getNormalizedBoneNode("hips");
  update();
  const near = surface.filter((v) => {
    const p = world(v);
    return Math.hypot(p.x - contact.x, p.z - contact.z) < radius;
  });
  if (!near.length) return;
  const place = () => {
    update();
    let low = Infinity;
    for (const v of near) low = Math.min(low, world(v).y);
    const at = hips.getWorldPosition(new THREE.Vector3());
    at.y += floor - low;
    hips.position.copy(hips.parent.worldToLocal(at));
    update();
  };

  // 回し始める前の向き(戻しすぎたときに、近づける先)
  const original = new Map();
  for (const bones of Object.values(REGIONS)) {
    for (const name of bones) {
      const node = hm.getNormalizedBoneNode(name);
      if (node) original.set(node, node.quaternion.clone());
    }
  }

  /** 付け根の側の関節から順に、めり込みが増えない範囲で、元の向きへ近づける(二分探索) */
  const relax = (region) => {
    const all = regions.get(region);
    if (!all || fixed.has(region)) return;
    const stride = Math.max(1, Math.floor(all.length / MAX_VERTICES));
    let sample = [];
    const deepest = () => {
      update();
      let d = 0;
      for (const v of sample) d = Math.max(d, floor - world(v).y);
      return d;
    };
    for (const name of [...REGIONS[region]].reverse()) {
      const node = hm.getNormalizedBoneNode(name);
      if (!node || lock.has(name)) continue;
      const from = node.quaternion.clone();
      const to = original.get(node);
      if (from.angleTo(to) < 0.01) continue;
      // 測るのは、間引いた頂点と、回す前か後で床の近くに来る頂点だけ
      const low = new Set();
      for (const q of [to, from]) {
        node.quaternion.copy(q);
        update();
        for (const v of all) if (world(v).y < floor + NEAR_FLOOR) low.add(v);
      }
      sample = all.filter((v, n) => n % stride === 0 || low.has(v));
      const limit = Math.max(TOLERANCE, deepest());
      let ok = 0, ng = 1;
      node.quaternion.copy(to);
      if (deepest() <= limit) continue;
      for (let k = 0; k < 6; k++) {
        const t = (ok + ng) / 2;
        node.quaternion.copy(from).slerp(to, t);
        if (deepest() <= limit) ok = t;
        else ng = t;
      }
      node.quaternion.copy(from).slerp(to, ok);
    }
  };

  const bend = (region) => {
    const all = regions.get(region);
    if (!all || fixed.has(region)) return;
    const stride = Math.max(1, Math.floor(all.length / MAX_VERTICES));
    let sample = [];
    // めり込みの大きさ(深さの 2 乗の平均と、いちばん深いところ)
    const cost = () => {
      update();
      let sum = 0, deepest = 0;
      for (const v of sample) {
        const d = floor - world(v).y;
        if (d <= 0) continue;
        sum += d * d;
        deepest = Math.max(deepest, d);
      }
      return { deepest, value: deepest * deepest + sum / sample.length };
    };
    for (const step of STEPS) {
      for (let pass = 0; pass < 12; pass++) {
        update();
        sample = all.filter((v, n) => n % stride === 0 || world(v).y < floor);
        let now = cost();
        if (now.deepest <= TOLERANCE) return;
        let improved = false;
        for (const name of REGIONS[region]) {
          const node = hm.getNormalizedBoneNode(name);
          if (!node || lock.has(name)) continue;
          const start = node.quaternion.clone();
          let best = null;
          for (const axis of AXES) {
            for (const sign of [1, -1]) {
              node.quaternion.copy(start).multiply(
                _q.setFromAxisAngle(axis, sign * step),
              );
              clamp(node, name);
              if (
                region === "trunk" &&
                node.quaternion.angleTo(original.get(node)) > TRUNK_LIMIT
              ) continue;
              const c = cost();
              if (c.value < (best ?? now).value * 0.995) {
                best = { ...c, q: node.quaternion.clone() };
              }
            }
          }
          node.quaternion.copy(best ? best.q : start);
          if (best) {
            now = best;
            improved = true;
          }
        }
        if (!improved) break;
      }
    }
  };

  // 脚を曲げると太ももの裏(触れる面)も動くので、置き直して、もう一度戻す
  const sunk = (depth = TOLERANCE * 2, every = false) => {
    update();
    for (const [region, all] of regions) {
      if (!every && (!REGIONS[region] || fixed.has(region))) continue;
      for (const v of all) if (floor - world(v).y > depth) return true;
    }
    return false;
  };
  /**
   * 触れる点を支点に、体全体を床から起こす(関節を曲げても戻しきれない、体ごと沈んだ姿勢のとき)。
   * 水平な軸まわりに少しずつ回して、床に沈んだ量が減る向きへ進める。
   */
  const tilt = () => {
    const all = [...regions.values()].flat();
    const stride = Math.max(1, Math.floor(all.length / 1500));
    const sample = all.filter((_v, n) => n % stride === 0);
    const pivot = new THREE.Vector3(contact.x, floor, contact.z);
    const cost = () => {
      update();
      let sum = 0;
      for (const v of sample) {
        const d = floor - world(v).y;
        if (d > 0) sum += d * d;
      }
      return sum;
    };
    const q0 = hips.quaternion.clone(), p0 = hips.position.clone();
    const parentQ = hips.parent.getWorldQuaternion(new THREE.Quaternion());
    const rotate = (axis, angle) => {
      const delta = new THREE.Quaternion().setFromAxisAngle(axis, angle);
      const at = hips.getWorldPosition(new THREE.Vector3());
      at.sub(pivot).applyQuaternion(delta).add(pivot);
      const worldQ = hips.getWorldQuaternion(new THREE.Quaternion())
        .premultiply(delta);
      hips.quaternion.copy(parentQ.clone().invert().multiply(worldQ));
      hips.position.copy(hips.parent.worldToLocal(at));
    };
    let now = cost();
    for (const step of [10, 4, 1.5].map((d) => d * Math.PI / 180)) {
      for (let pass = 0; pass < 12 && now > TOLERANCE * TOLERANCE; pass++) {
        const q = hips.quaternion.clone(), p = hips.position.clone();
        let best = null;
        for (const axis of [AXES[0], AXES[2]]) {
          for (const sign of [1, -1]) {
            hips.quaternion.copy(q);
            hips.position.copy(p);
            rotate(axis, sign * step);
            if (hips.quaternion.angleTo(q0) > TILT_LIMIT) continue;
            const c = cost();
            if (c < (best?.c ?? now) * 0.99) {
              best = {
                c,
                q: hips.quaternion.clone(),
                p: hips.position.clone(),
              };
            }
          }
        }
        hips.quaternion.copy(best?.q ?? q);
        hips.position.copy(best?.p ?? p);
        if (!best) break;
        now = best.c;
      }
    }
    update();
    return !hips.quaternion.equals(q0) || !hips.position.equals(p0);
  };
  for (let round = 0; round < 3; round++) {
    place();
    if (round > 0 && !sunk()) break;
    for (const region of Object.keys(REGIONS)) bend(region);
    for (const region of Object.keys(REGIONS)) relax(region);
    // 曲げても戻しきれないときは、体ごと起こす(座る姿勢は、すでに戻っているので動かさない)
    if (!fixed.has("trunk") && sunk(TILT_DEPTH, true) && tilt()) {
      for (const region of Object.keys(REGIONS)) bend(region);
      for (const region of Object.keys(REGIONS)) relax(region);
    }
  }
  place();
}
