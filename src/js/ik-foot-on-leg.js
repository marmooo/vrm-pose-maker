/**
 * 足の裏などを、反対の脚(太もも・膝・すね)に付ける姿勢を探す。
 * 触る側の脚だけでは作れない姿勢が多いので、触られる脚・骨盤・背すじもまとめて解く。目標は触られる脚の上の点なので、
 * 脚が動けば、目標も一緒に動く。立ったまま(触られる脚で立つ)で届かなければ、床に座った姿勢を試す。
 * 呼び出し側は、normalized と raw の骨が一致した状態(vrm.humanoid.update 済み)で渡すこと。
 */
import * as THREE from "three";
import { getBoneLimit } from "./bone-limits.js";

const SAMPLES = 700; // 姿勢ごとに、可動域の中から乱数で試す数
const STARTS = 5; // そのうち良いものを、いくつ初期値にして解くか
const ITERATIONS = 70;
const FD = 1e-4;
const NORMAL_WEIGHT = 0.1; // 足裏の向きのずれ(単位ベクトルの差)を、距離(m)に換算する
const NEUTRAL_WEIGHT = 0.008; // 立ち姿・座り姿から、むやみに離れないための重み(m/rad)
const SUPPORT_WEIGHT = 0.25; // 立つ足を水平に保つ重み
export const REACHED = 0.03; // 足と目標の距離(m)が、これ以下なら届いたとみなす
export const MAX_DEPTH = 0.025; // 脚どうしのめり込み(m)の許容

// 解く関節。sit は、座るときの初期値の中心(rad)
const JOINTS = (active, passive) => [
  { bone: `${active}UpperLeg`, axes: "xyz", sit: [-1.3, 0.4, 0.5] },
  { bone: `${active}LowerLeg`, axes: "x", sit: [1.8] },
  { bone: `${active}Foot`, axes: "xyz", sit: [0.1, 0, 0] },
  { bone: `${passive}UpperLeg`, axes: "xyz", sit: [-1.4, 0, 0] },
  { bone: `${passive}LowerLeg`, axes: "x", sit: [0.6] },
  { bone: `${passive}Foot`, axes: "x", sit: [0] },
  { bone: "hips", axes: "x", sit: [-0.2] },
  { bone: "spine", axes: "x", sit: [0.2] },
];

/** 再現できる乱数(同じ目標なら、同じ姿勢になる) */
function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function solveLinear(A, b) {
  const n = b.length;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) {
      if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    }
    [A[c], A[p]] = [A[p], A[c]];
    [b[c], b[p]] = [b[p], b[c]];
    if (!A[c][c]) continue;
    for (let r = c + 1; r < n; r++) {
      const f = A[r][c] / A[c][c];
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k];
    x[r] = A[r][r] ? s / A[r][r] : 0;
  }
  return x;
}

/**
 * @param {object} o
 *   vrm, side(触る脚), contact: { node, local, normal }(触る点と面の向き。骨の座標),
 *   target: { bone, position, normal }(触られる点。今の姿勢の世界座標), surfaces: 体の当たり判定の部位
 * @returns {Generator} 初期値を 1 つ解くごとに中断し、最後に結果 { sit, error, depth, apply() } か null を返す
 */
export function* planFootOnLeg({ vrm, side, contact, target, surfaces }) {
  const passive = side === "left" ? "right" : "left";
  const hm = vrm.humanoid;
  const node = (name) => hm.getNormalizedBoneNode(name);
  const flip = vrm.meta?.metaVersion === "0" ? -1 : 1;
  const hips = node("hips");
  const targetNode = node(target.bone);
  if (!hips || !targetNode) return null;
  vrm.scene.updateMatrixWorld(true);

  const inverse = targetNode.matrixWorld.clone().invert();
  const targetLocal = target.position.clone().applyMatrix4(inverse);
  const normalLocal = target.normal.clone().transformDirection(inverse);

  // 触られる脚の当たり判定を、normalized の骨についていく形にする
  const obstacles = [];
  for (const s of surfaces ?? []) {
    if (s.other || !s.node || !s.offset) continue;
    if (!new RegExp(`^${passive}(UpperLeg|LowerLeg|Foot)$`).test(s.name)) {
      continue;
    }
    const bone = node(s.name);
    if (!bone) continue;
    s.node.updateWorldMatrix(true, false);
    const relative = bone.matrixWorld.clone().invert()
      .multiply(s.node.matrixWorld).multiply(s.offset);
    obstacles.push({
      bone,
      relative,
      shape: s.shape,
      matrix: new THREE.Matrix4(),
    });
  }

  const position = (name) => node(name).getWorldPosition(new THREE.Vector3());
  const length =
    position(`${side}UpperLeg`).distanceTo(position(`${side}LowerLeg`)) +
    position(`${side}LowerLeg`).distanceTo(position(`${side}Foot`));
  const scale = length / 0.8;
  // 触る脚の、めり込みを調べる点 [骨, 次の骨, 位置の割合, 半径]
  const probes = [
    ["UpperLeg", "LowerLeg", 0.6, 0.05],
    ["UpperLeg", "LowerLeg", 0.85, 0.042],
    ["LowerLeg", "Foot", 0.15, 0.037],
    ["LowerLeg", "Foot", 0.5, 0.033],
    ["LowerLeg", "Foot", 0.85, 0.025],
    ["Foot", "Foot", 0, 0.022],
  ].map(([a, b, t, r]) => {
    const from = node(`${side}${a}`);
    const local = a === b
      ? new THREE.Vector3()
      : node(`${side}${b}`).position.clone().multiplyScalar(t);
    return { from, local, r: r * scale };
  });

  const joints = JOINTS(side, passive).filter((j) =>
    node(j.bone) && getBoneLimit(j.bone)
  );
  const params = joints.flatMap((j) => {
    const limit = getBoneLimit(j.bone);
    return [...j.axes].map((axis, i) => {
      const k = "xyz".indexOf(axis);
      const [lo, hi] = limit[axis]; // 可動域は、読み込み時にラジアンになっている
      return { joint: j, k, lo, hi, sit: j.sit[i] };
    });
  });
  const eulers = new Map(
    joints.map((
      j,
    ) => [j.bone, new THREE.Euler(0, 0, 0, getBoneLimit(j.bone).order)]),
  );
  const write = (x) => {
    for (const e of eulers.values()) e.x = e.y = e.z = 0;
    params.forEach((
      p,
      i,
    ) => (eulers.get(p.joint.bone)["xyz"[p.k]] = x[i] *
      (p.k === 1 ? 1 : flip))
    );
    for (const [bone, e] of eulers) node(bone).quaternion.setFromEuler(e);
    hips.updateWorldMatrix(false, true);
  };

  const up = new THREE.Vector3(0, 1, 0);
  const restUp = (name) =>
    up.clone().applyQuaternion(
      node(name).getWorldQuaternion(new THREE.Quaternion()).invert(),
    );
  // 立つ足の「上」の向き(足の骨の座標)。T ポーズの向きから決める
  const saved = joints.map((j) => node(j.bone).quaternion.clone());
  write(params.map(() => 0));
  const soleUp = restUp(`${passive}Foot`);
  const ankleHeight = Math.max(
    0.03,
    position(`${passive}Foot`).y - vrm.scene.position.y,
  );

  const P = new THREE.Vector3(),
    N = new THREE.Vector3(),
    T = new THREE.Vector3(),
    TN = new THREE.Vector3();
  const V = new THREE.Vector3(),
    D = new THREE.Vector3(),
    F = new THREE.Vector3(),
    H = new THREE.Vector3();
  const measure = (x, sit) => {
    write(x);
    P.copy(contact.local).applyMatrix4(contact.node.matrixWorld);
    N.copy(contact.normal).transformDirection(contact.node.matrixWorld);
    T.copy(targetLocal).applyMatrix4(targetNode.matrixWorld);
    TN.copy(normalLocal).transformDirection(targetNode.matrixWorld);
    const r = [T.x - P.x, T.y - P.y, T.z - P.z];
    r.push(
      -(TN.x + N.x) * NORMAL_WEIGHT,
      -(TN.y + N.y) * NORMAL_WEIGHT,
      -(TN.z + N.z) * NORMAL_WEIGHT,
    );
    for (const o of obstacles) {
      o.matrix.multiplyMatrices(o.bone.matrixWorld, o.relative);
    }
    let depth = 0;
    for (const probe of probes) {
      V.copy(probe.local).applyMatrix4(probe.from.matrixWorld);
      let worst = 0;
      for (const o of obstacles) {
        const d = o.shape.calculateCollision(o.matrix, V, probe.r, D);
        if (d < worst) worst = d;
      }
      depth = Math.max(depth, -worst);
      r.push(worst);
    }
    // 床: 立つときは、立つ足の裏の高さ。座るときは、お尻の高さ
    H.setFromMatrixPosition(hips.matrixWorld);
    F.setFromMatrixPosition(node(`${passive}Foot`).matrixWorld);
    const floor = sit ? H.y - 0.1 * scale : F.y - ankleHeight;
    for (
      const name of [
        `${side}Foot`,
        `${side}LowerLeg`,
        `${passive}Foot`,
        `${passive}LowerLeg`,
      ]
    ) {
      V.setFromMatrixPosition(node(name).matrixWorld);
      r.push(
        Math.max(0, floor + 0.04 * scale - V.y) *
          (!sit && name === `${passive}Foot` ? 0 : 1),
      );
    }
    if (!sit) {
      V.copy(soleUp).transformDirection(node(`${passive}Foot`).matrixWorld);
      r.push(
        -V.x * SUPPORT_WEIGHT,
        (1 - V.y) * SUPPORT_WEIGHT,
        -V.z * SUPPORT_WEIGHT,
      );
      // 立つ足の上に、腰がある(倒れない)
      r.push(Math.max(0, Math.hypot(H.x - F.x, H.z - F.z) - 0.15 * scale));
    }
    params.forEach((p, i) =>
      r.push(-(x[i] - (sit ? p.sit : 0)) * NEUTRAL_WEIGHT)
    );
    const error = P.distanceTo(T);
    const facing = -N.dot(TN);
    return { r, loss: r.reduce((a, v) => a + v * v, 0), error, depth, facing };
  };

  const clamp = (v, p) => Math.min(p.hi, Math.max(p.lo, v));
  const optimize = (start, sit) => {
    let x = start.slice();
    let cur = measure(x, sit);
    let lambda = 1e-3;
    for (let it = 0; it < ITERATIONS && lambda < 10; it++) {
      const J = cur.r.map(() => new Array(params.length).fill(0));
      for (let c = 0; c < params.length; c++) {
        const next = x.slice();
        next[c] += FD;
        const m = measure(next, sit);
        // r は「目標 − 今」なので、今の値の変化は −Δr
        for (let i = 0; i < J.length; i++) J[i][c] = (cur.r[i] - m.r[i]) / FD;
      }
      let accepted = false;
      while (!accepted && lambda < 10) {
        const A = params.map((_, a) =>
          params.map((_, b) =>
            J.reduce((s, row) => s + row[a] * row[b], a === b ? lambda : 0)
          )
        );
        const g = params.map((_, a) =>
          J.reduce((s, row, i) => s + row[a] * cur.r[i], 0)
        );
        const step = solveLinear(A, g);
        const next = x.map((v, i) =>
          clamp(v + Math.max(-0.3, Math.min(0.3, step[i])), params[i])
        );
        const m = measure(next, sit);
        if (m.loss < cur.loss * 0.999) {
          x = next;
          cur = m;
          lambda = Math.max(1e-5, lambda * 0.3);
          accepted = true;
        } else lambda *= 6;
      }
    }
    return { x, sit, ...measure(x, sit) };
  };

  const good = (s) =>
    s.error <= REACHED && s.depth <= MAX_DEPTH && s.facing > 0.3;
  const score = (s) => s.error + s.depth + Math.max(0, 0.8 - s.facing) * 0.03;
  let best = null;
  for (const sit of [false, true]) {
    const rand = random(sit ? 7 : 3);
    const starts = [];
    for (let i = 0; i < SAMPLES; i++) {
      const x = params.map((p) =>
        clamp(
          sit ? p.sit + (rand() - 0.5) * 1.6 : p.lo + rand() * (p.hi - p.lo),
          p,
        )
      );
      starts.push({ x, loss: measure(x, sit).loss });
    }
    starts.sort((a, b) => a.loss - b.loss);
    for (const start of starts.slice(0, STARTS)) {
      const s = optimize(start.x, sit);
      if (
        !best || (good(s) && !good(best)) ||
        (good(s) === good(best) && score(s) < score(best))
      ) best = s;
      joints.forEach((j, i) => node(j.bone).quaternion.copy(saved[i]));
      hips.updateWorldMatrix(false, true);
      yield;
    }
    if (best && good(best)) break; // 立ったまま届くなら、座らない
  }
  joints.forEach((j, i) => node(j.bone).quaternion.copy(saved[i]));
  hips.updateWorldMatrix(false, true);
  if (!best || !good(best)) return null;
  return {
    sit: best.sit,
    error: best.error,
    depth: best.depth,
    apply: () => write(best.x),
  };
}
