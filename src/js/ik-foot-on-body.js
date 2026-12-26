/**
 * 足(足裏・つま先・かかと・膝・すね)を、自分の体のほかの部位(反対の脚・胴・顔・腕・手のひら)に付ける姿勢を探す。
 * 触る側の脚だけでは作れない姿勢が多いので、立つ脚・骨盤・背すじ・首、触られる側の腕や脚もまとめて解く。
 * 目標は触られる部位の上の点なので、その部位が動けば、目標も一緒に動く。
 * 立ったまま(もう片方の脚で立つ)で届かなければ、床に座った姿勢を試す。
 * 呼び出し側は、normalized と raw の骨が一致した状態(vrm.humanoid.update 済み)で渡すこと。
 */
import * as THREE from "three";
import { getBoneLimit } from "./bone-limits.js";

const SAMPLES = 1200; // 姿勢ごとに、可動域の中から乱数で試す数
const STARTS = 8; // そのうち良いものを、いくつ初期値にして解くか
const TRUNK_SPAN = 0.6; // 胴・首・腕は、可動域のこの割合の中から試す(曲げすぎない)
const LIMB_RADIUS = 0.045; // 膝・すねで触れるときの、骨から表面までの半径(m。標準の体)
const MARGIN = 0.012; // 触れる相手の部位は、これ(m)までめり込んでも、めり込みとみなさない
const ITERATIONS = 70;
const FD = 1e-4;
const NORMAL_WEIGHT = 0.1; // 足裏の向きのずれ(単位ベクトルの差)を、距離(m)に換算する
const NEUTRAL_WEIGHT = 0.008; // 立ち姿・座り姿から、むやみに離れないための重み(m/rad)
const TRUNK_WEIGHT = 0.02; // 同、胴・首(今の姿勢から)
const ARM_WEIGHT = 0.04; // 同、腕(今の姿勢から。足を寄せる前に、手が動きすぎないように)
const SUPPORT_WEIGHT = 0.25; // 立つ足を水平に保つ重み
export const REACHED = 0.03; // 足と目標の距離(m)が、これ以下なら届いたとみなす
export const MAX_DEPTH = 0.025; // 体どうしのめり込み(m)の許容
export const NEAR = 0.08; // 届かなかったときも、これ(m)以内まで寄せた姿勢は、足が床のままよりはるかに良いので、近づいた姿勢として返す
const MAX_UNDER = 0.02; // 床の下へ入る量(m)の許容

const LEG = /^(left|right)(UpperLeg|LowerLeg|Foot)$/;
const ARM = /^(left|right)(Shoulder|UpperArm|LowerArm|Hand)$/;

/**
 * 解く関節。sit は、座るときの初期値の中心(rad)。span は、乱数で試す範囲の割合
 * 立つ脚は、立ち姿から離れすぎないよう、膝・太ももも動かせる(腰を下げる・傾ける)
 */
function jointsFor(side, passive, kind, targetSide) {
  const legs = [
    { bone: `${side}UpperLeg`, axes: "xyz", sit: [-1.3, 0.4, 0.5] },
    { bone: `${side}LowerLeg`, axes: "x", sit: [1.8] },
    { bone: `${side}Foot`, axes: "xyz", sit: [0.1, 0, 0] },
    { bone: `${passive}UpperLeg`, axes: "xyz", sit: [-1.4, 0, 0] },
    { bone: `${passive}LowerLeg`, axes: "x", sit: [0.6] },
    { bone: `${passive}Foot`, axes: "x", sit: [0] },
  ];
  // 脚に付けるときは、腰と背すじの前後だけ。それ以外(頭・胴・腕)に付けるときは、体幹と首も動かす
  const torso = kind === "leg"
    ? [
      { bone: "hips", axes: "x", sit: [-0.2] },
      { bone: "spine", axes: "x", sit: [0.2] },
    ]
    : [
      {
        bone: "hips",
        axes: "xyz",
        sit: [-0.2, 0, 0],
        span: TRUNK_SPAN,
        weight: TRUNK_WEIGHT,
      },
      {
        bone: "spine",
        axes: "xyz",
        sit: [0.2, 0, 0],
        span: TRUNK_SPAN,
        weight: TRUNK_WEIGHT,
      },
      {
        bone: "chest",
        axes: "xyz",
        sit: [0, 0, 0],
        span: TRUNK_SPAN,
        weight: TRUNK_WEIGHT,
      },
      {
        bone: "upperChest",
        axes: "xyz",
        sit: [0, 0, 0],
        span: TRUNK_SPAN,
        weight: TRUNK_WEIGHT,
      },
      {
        bone: "neck",
        axes: "xyz",
        sit: [0, 0, 0],
        span: TRUNK_SPAN,
        weight: TRUNK_WEIGHT,
      },
      {
        bone: "head",
        axes: "xyz",
        sit: [0, 0, 0],
        span: TRUNK_SPAN,
        weight: TRUNK_WEIGHT,
      },
    ];
  const arm = kind === "arm"
    ? ["UpperArm", "LowerArm", "Hand"].map((b) => ({
      bone: `${targetSide}${b}`,
      axes: "xyz",
      sit: [0, 0, 0],
      span: TRUNK_SPAN,
      weight: ARM_WEIGHT,
    }))
    : [];
  return [...legs, ...torso, ...arm];
}

/** 再現できる乱数(同じ目標なら、同じ姿勢になる) */
export function random(seed) {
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
 *   vrm, side(触る脚), limb(膝・すねで触れるか),
 *   contact: { node, local, normal }(触る点と面の向き。骨の座標),
 *   target: { bone, position, normal }(触られる点。今の姿勢の世界座標), surfaces: 体の当たり判定の部位
 * @returns {Generator} 初期値を 1 つ解くごとに中断し、最後に結果 { sit, error, depth, apply() } か null を返す
 */
export function* planFootOnBody(
  { vrm, side, limb = false, contact, target, surfaces },
) {
  const passive = side === "left" ? "right" : "left";
  const hm = vrm.humanoid;
  const node = (name) => hm.getNormalizedBoneNode(name);
  const flip = vrm.meta?.metaVersion === "0" ? -1 : 1;
  const hips = node("hips");
  const targetNode = node(target.bone);
  if (!hips || !targetNode) return null;
  vrm.scene.updateMatrixWorld(true);

  // 触る相手: 反対の脚 / 腕 / それ以外(胴・頭)
  const armOf = ARM.exec(target.bone);
  const legOf = LEG.exec(target.bone);
  const kind = armOf ? "arm" : legOf ? "leg" : "trunk";
  const targetSide = (armOf ?? legOf)?.[1];

  const inverse = targetNode.matrixWorld.clone().invert();
  const targetLocal = target.position.clone().applyMatrix4(inverse);
  const normalLocal = target.normal.clone().transformDirection(inverse);

  // 触る脚以外の体の当たり判定を、normalized の骨についていく形にする
  const obstacles = [];
  const own = new RegExp(`^${side}(UpperLeg|LowerLeg|Foot|Toes)$`);
  for (const s of surfaces ?? []) {
    if (s.other || !s.node || !s.offset || own.test(s.name)) continue;
    const bone = node(s.name);
    if (!bone) continue;
    s.node.updateWorldMatrix(true, false);
    const relative = bone.matrixWorld.clone().invert()
      .multiply(s.node.matrixWorld).multiply(s.offset);
    // 触れる相手の部位は、触れるので、少しのめり込みは許す
    const margin = s.name === target.bone ? MARGIN : 0;
    obstacles.push({
      bone,
      relative,
      shape: s.shape,
      margin,
      matrix: new THREE.Matrix4(),
    });
  }

  const position = (name) => node(name).getWorldPosition(new THREE.Vector3());
  const length = position(`${side}UpperLeg`).distanceTo(
    position(`${side}LowerLeg`),
  ) +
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
    ["Foot", "Toes", 0.5, 0.02],
    ["Foot", "Toes", 1, 0.02],
  ].filter(([a, b]) => node(`${side}${a}`) && node(`${side}${b}`)).map(
    ([a, b, t, r]) => {
      const from = node(`${side}${a}`);
      const local = a === b
        ? new THREE.Vector3()
        : node(`${side}${b}`).position.clone().multiplyScalar(t);
      return { from, local, r: r * scale };
    },
  );

  // 触る点: 膝・すねは、骨の上の点なので、表面まで出す
  const contactLocal = contact.local.clone();
  if (limb) {
    contactLocal.addScaledVector(contact.normal, LIMB_RADIUS * scale);
  }

  // 解く関節と、可動域
  const joints = jointsFor(side, passive, kind, targetSide).filter((j) =>
    node(j.bone) && getBoneLimit(j.bone)
  );
  // 関節ごとの、今の角度(解かない軸は、今のまま。解く軸の中心にも使う)
  const base = new Map(joints.map((j) => {
    const limit = getBoneLimit(j.bone);
    const e = new THREE.Euler().setFromQuaternion(
      node(j.bone).quaternion,
      limit.order,
    );
    // 膝を深く曲げた姿勢などは、オイラー角に分けると、可動域の外の値(±180° など)に割れることがある。その軸は 0 にする
    for (const axis of "xyz") {
      const [lo, hi] = limit[axis];
      if (e[axis] < lo - 0.05 || e[axis] > hi + 0.05) e[axis] = 0;
    }
    return [j.bone, e];
  }));
  const params = joints.flatMap((j) => {
    const limit = getBoneLimit(j.bone);
    return [...j.axes].flatMap((axis, i) => {
      const k = "xyz".indexOf(axis);
      const [lo, hi] = limit[axis]; // 可動域は、読み込み時にラジアンになっている
      if (hi - lo < 1e-3) return [];
      const sign = k === 1 ? 1 : flip;
      // 今の角度(符号を戻した値)
      const now = base.get(j.bone)["xyz"[k]] * sign;
      return [{
        joint: j,
        k,
        lo,
        hi,
        sit: j.sit[i],
        span: j.span ?? 1,
        weight: j.weight ?? NEUTRAL_WEIGHT,
        // 立つときの基準: 脚は立ち姿(0)、体幹と腕は、今の姿勢
        home: kind !== "leg" && j.span ? Math.min(hi, Math.max(lo, now)) : 0,
      }];
    });
  });
  const eulers = new Map(joints.map((j) => [
    j.bone,
    new THREE.Euler(0, 0, 0, getBoneLimit(j.bone).order),
  ]));
  const write = (x) => {
    for (const [bone, e] of eulers) {
      const b = base.get(bone);
      e.x = b.x;
      e.y = b.y;
      e.z = b.z;
    }
    params.forEach((p, i) => {
      eulers.get(p.joint.bone)["xyz"[p.k]] = x[i] * (p.k === 1 ? 1 : flip);
    });
    for (const [bone, e] of eulers) node(bone).quaternion.setFromEuler(e);
    hips.updateWorldMatrix(false, true);
  };

  const up = new THREE.Vector3(0, 1, 0);
  const restUp = (name) =>
    up.clone().applyQuaternion(
      node(name).getWorldQuaternion(new THREE.Quaternion()).invert(),
    );
  const supportFoot = node(`${passive}Foot`);
  // 立つ足の向き(足の骨の座標の z)を、今の姿勢で覚える。腰をひねっても、立つ足は向きを変えない
  const forward0 = new THREE.Vector3(0, 0, 1).transformDirection(
    supportFoot.matrixWorld,
  );
  // 立つ足の「上」の向き(足の骨の座標)。T ポーズの向きから決める
  const saved = joints.map((j) => node(j.bone).quaternion.clone());
  write(params.map(() => 0));
  const soleUp = restUp(`${passive}Foot`);
  const ankleHeight = Math.max(
    0.03,
    position(`${passive}Foot`).y - vrm.scene.position.y,
  );
  const restore = () => {
    joints.forEach((j, i) => node(j.bone).quaternion.copy(saved[i]));
    hips.updateWorldMatrix(false, true);
  };

  // 床より上にある骨と、その最低の高さ(標準の体で、床からの m)
  const lows = [
    ["hips", 0.4],
    ["spine", 0.5],
    ["head", 0.6],
    ["leftUpperArm", 0.3],
    ["rightUpperArm", 0.3],
    ["leftLowerArm", 0.1],
    ["rightLowerArm", 0.1],
    ["leftHand", 0.05],
    ["rightHand", 0.05],
  ].filter(([name]) =>
    node(name) && !params.some((p) => p.joint.bone === name && false)
  );
  const P = new THREE.Vector3(), N = new THREE.Vector3();
  const T = new THREE.Vector3(), TN = new THREE.Vector3();
  const V = new THREE.Vector3(), D = new THREE.Vector3();
  const F = new THREE.Vector3(), H = new THREE.Vector3();
  let neutral = NEUTRAL_WEIGHT;
  const measure = (x, sit) => {
    write(x);
    P.copy(contactLocal).applyMatrix4(contact.node.matrixWorld);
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
    let under = 0; // 床・立つ足の下へ入った量(m)
    for (const probe of probes) {
      V.copy(probe.local).applyMatrix4(probe.from.matrixWorld);
      let worst = 0;
      for (const o of obstacles) {
        const d = o.shape.calculateCollision(o.matrix, V, probe.r, D) +
          o.margin;
        if (d < worst) worst = d;
      }
      depth = Math.max(depth, -worst);
      r.push(worst);
    }
    // 床: 立つときは、立つ足の裏の高さ。座るときは、お尻の高さ
    H.setFromMatrixPosition(hips.matrixWorld);
    F.setFromMatrixPosition(supportFoot.matrixWorld);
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
      const v = Math.max(0, floor + 0.04 * scale - V.y) *
        (!sit && name === `${passive}Foot` ? 0 : 1);
      under = Math.max(under, v);
      r.push(v);
    }
    // 体の高い所は、床より上(手・頭・腰が床の下へ入ると、モデルごと持ち上がってしまう)
    for (const [name, min] of lows) {
      V.setFromMatrixPosition(node(name).matrixWorld);
      const v = Math.max(0, floor + min * scale - V.y);
      under = Math.max(under, v);
      r.push(v);
    }
    if (!sit) {
      V.copy(soleUp).transformDirection(supportFoot.matrixWorld);
      r.push(
        -V.x * SUPPORT_WEIGHT,
        (1 - V.y) * SUPPORT_WEIGHT,
        -V.z * SUPPORT_WEIGHT,
      );
      V.set(0, 0, 1).transformDirection(supportFoot.matrixWorld);
      r.push(
        (forward0.x - V.x) * SUPPORT_WEIGHT,
        (forward0.z - V.z) * SUPPORT_WEIGHT,
      );
      // 立つ足の上に、腰がある(倒れない)
      r.push(Math.max(0, Math.hypot(H.x - F.x, H.z - F.z) - 0.15 * scale));
    }
    params.forEach((p, i) =>
      r.push(
        -(x[i] - (sit ? p.sit : p.home)) * p.weight *
          (neutral / NEUTRAL_WEIGHT),
      )
    );
    const error = P.distanceTo(T);
    const facing = -N.dot(TN);
    return {
      r,
      loss: r.reduce((a, v) => a + v * v, 0),
      error,
      depth,
      under,
      facing,
    };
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

  // 膝・すねの接触点は、骨から表面まで(半径)の見積もりなので、少し広く見る
  const reached = limb ? REACHED * 1.5 : REACHED;
  const good = (s, slack = 1) =>
    s.error <= reached * slack && s.depth <= MAX_DEPTH &&
    s.under <= MAX_UNDER &&
    s.facing > 0.3;
  const score = (s) =>
    s.error + s.depth + s.under + Math.max(0, 0.8 - s.facing) * 0.03;
  let best = null;
  const consider = (s) => {
    if (
      !best || (good(s) && !good(best)) ||
      (good(s) === good(best) && score(s) < score(best))
    ) best = s;
  };
  const sample = (sit) => {
    const rand = random(sit ? 7 : 3);
    const starts = [];
    for (let i = 0; i < SAMPLES; i++) {
      const x = params.map((p) => {
        const centre = sit ? p.sit : p.home;
        const lo = p.span < 1
          ? Math.max(p.lo, centre + (p.lo - centre) * p.span)
          : p.lo;
        const hi = p.span < 1
          ? Math.min(p.hi, centre + (p.hi - centre) * p.span)
          : p.hi;
        return clamp(
          sit && p.span >= 1
            ? p.sit + (rand() - 0.5) * 1.6
            : lo + rand() * (hi - lo),
          p,
        );
      });
      starts.push({ x, loss: measure(x, sit).loss });
    }
    return starts.sort((a, b) => a.loss - b.loss);
  };
  const phases = [
    { sit: false, from: 0, to: STARTS, relaxed: false },
    { sit: true, from: 0, to: STARTS, relaxed: false },
    // 立っても座っても、あとわずかで届かないとき: 重みを弱めて、候補を増やして解き直す
    { sit: false, from: STARTS, to: STARTS * 3, relaxed: true },
  ];
  const sampled = new Map();
  for (const phase of phases) {
    if (best && good(best)) break; // 立ったまま届くなら、座らない
    if (phase.relaxed && (!best || best.error > 4 * REACHED)) break;
    if (!sampled.has(phase.sit)) {
      sampled.set(phase.sit, sample(phase.sit));
      yield;
    }
    neutral = phase.relaxed ? NEUTRAL_WEIGHT / 4 : NEUTRAL_WEIGHT;
    for (const start of sampled.get(phase.sit).slice(phase.from, phase.to)) {
      consider(optimize(start.x, phase.sit));
      restore();
      yield;
    }
  }
  restore();
  // あとわずか(1.5 倍まで)で届かない解は、届かせられなかった姿勢(足が床のまま)より、はるかに良いので採る
  if (!best) return null;
  // 届いた(あとわずかを含む)解でなくても、体にめり込まず、床の下にも入らず、NEAR 以内まで寄せた解は、近づいた姿勢として返す
  const near = !good(best, 1.5);
  if (
    near &&
    !(best.error <= NEAR && best.depth <= MAX_DEPTH &&
      best.under <= MAX_UNDER &&
      best.facing > 0.3)
  ) return null;
  return {
    near,
    sit: best.sit,
    error: best.error,
    depth: best.depth,
    apply: () => write(best.x),
  };
}
