/**
 * spring-grab.js - 手で揺れ物(髪・服の SpringBone)を掴んで引っ張る。
 *
 * 掴んだ鎖の joint だけ、update を「手に向けて曲げる」処理に差し替える。鎖より先の joint は、
 * これまでどおり物理で垂れる。manager.update の中で動くので、固定刻みの物理や settlePhysics はそのまま使える。
 * 毎回、初期姿勢から解き直すので、同じポーズには同じ形になる(震えない)。ボーンの長さは変わらない。
 */
import * as THREE from "three";
import { getBoneLimit } from "./bone-limits.js";
import {
  bodyFill,
  fillDepth,
  fillExit,
  fillSigned,
  HAND_CLEAR,
  handSamples,
} from "./body-collision.js";

const ITERATIONS = 30;
const STEP = 0.5; // 1 回で目標へ回す割合。小さくすると、曲がりが 1 つの関節に集まらない
const GATHER = 0.6; // 掴んだ点を、手のひらの中心へ寄せる割合(毛束をまとめる)
const PALM_MARGIN = 0.015; // 引くとき、手のひらの中心を体の表面から離す距離(m)
const STRAND_MARGIN = 0.005; // 同じく、掴んだ毛束・布の関節を離す距離(m)
const SUPPORT_NEAR = 0.07; // 「下に入れる」で、目標点からこの距離(m)以内を通る髪・服を、まとめて載せる
// 腕のどこを肌から離すか(肘から手首への割合と、離す距離(m)=腕の太さ)
const UPPER_CLEAR = [[0.3, 0.045], [0.5, 0.045], [0.7, 0.042], [0.85, 0.04], [
  1,
  0.036,
]]; // 上腕(肩から肘へ)
const FORE_CLEAR = [[0, 0.04], [0.2, 0.035], [0.4, 0.031], [0.6, 0.028], [
  0.8,
  0.026,
], [1, 0.025]]; // 前腕(肘から手首へ)
const SWING_STEP = 0.35, SWING_MAX = 5; // 肘を、肩と手を結ぶ軸のまわりに振る刻み(rad)と、片側の段数
const SWING_COST = 0.004; // 振った量(rad)あたりの罰。めり込まないなら、標準の肘の向きのままにする
// 手の、肌から離す関節と距離(m)。指の太さと手の厚み
const SUPPORT_FREE = 0.012; // 手が髪の載せ場所よりこれ(m)以上下へ離れたら、支えが無いので髪を離す(載せ直すときは半分)
const SUPPORT_CLEAR = 0.02; // 載せた髪を、手の面から離す距離(m)(手の厚みと髪の厚み)

/** 手の鎖の名前から、掴む・下に入れるの状態を入れる場所の名前(left / right) */
export function slotOf(chain) {
  if (chain === "leftHand") return "left";
  return chain === "rightHand" ? "right" : chain;
}

const _p = new THREE.Vector3(), _a = new THREE.Vector3();
const _b = new THREE.Vector3(), _goal = new THREE.Vector3();
const _rest = new THREE.Vector3(), _scale = new THREE.Vector3();
const _q = new THREE.Quaternion(), _pq = new THREE.Quaternion();
const _inv = new THREE.Quaternion(), _identity = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _d = new THREE.Vector3();
const _n = new THREE.Vector3();
const _e = new THREE.Vector3(), _f = new THREE.Vector3();

function tailLocal(joint) {
  return joint.child ? joint.child.position : joint.initialLocalChildPosition;
}

/** 手のひらの中心(ワールド座標) */
export function palmCenter(vrm, side, out) {
  const hand = vrm.humanoid.getRawBoneNode(`${side}Hand`);
  const finger = vrm.humanoid.getRawBoneNode(`${side}MiddleProximal`);
  hand.getWorldPosition(out);
  return finger ? out.lerp(finger.getWorldPosition(_a), 0.8) : out;
}

/**
 * クリックした面が細長いもの(腕・脚・棒など)なら、その長い向き(ワールド座標)。そうでなければ null
 */
export function longAxis({ object: mesh, face }) {
  if (mesh.isSkinnedMesh) {
    if (!face) return null;
    const { skinIndex, skinWeight } = mesh.geometry.attributes;
    let top = 0, best = -1;
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(face.a, k);
      if (w > best) {
        best = w;
        top = skinIndex.getComponent(face.a, k);
      }
    }
    const bone = mesh.skeleton.bones[top];
    // 腕・脚・指だけ(胴や頭は、向きを自動に任せる)
    if (!/arm|leg|hand|elbow|knee/i.test(bone?.name ?? "")) return null;
    const child = bone.children.find((c) => c.isBone);
    if (!child) return null;
    const axis = child.getWorldPosition(new THREE.Vector3())
      .sub(bone.getWorldPosition(new THREE.Vector3()));
    return axis.lengthSq() > 1e-6 ? axis.normalize() : null;
  }
  const geometry = mesh.geometry;
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const scale = mesh.getWorldScale(new THREE.Vector3());
  const size = geometry.boundingBox.getSize(new THREE.Vector3())
    .multiply(scale).toArray().map(Math.abs);
  const i = size.indexOf(Math.max(...size));
  if (size.some((v, k) => k !== i && v * 2.5 > size[i])) return null;
  return new THREE.Vector3().setComponent(i, 1)
    .transformDirection(mesh.matrixWorld);
}

/** ノードを、ワールド座標の回転 delta だけ回す */
function rotateWorld(node, delta) {
  const parent = node.parent.getWorldQuaternion(new THREE.Quaternion());
  node.quaternion.premultiply(
    parent.clone().invert().multiply(delta).multiply(parent),
  );
  node.updateWorldMatrix(false, true);
}

/**
 * 腕(上腕・前腕・手)だけを動かして、手のひらを point に置く。体幹や足は動かさない。
 * @param {{normal:THREE.Vector3, axis:THREE.Vector3|null}|null} surface
 *   面に当てるときは、面の向きと、細長いものの長い向き。省くと、手は前腕の向きのまま
 * @param {{hold?:object, cost:(shoulder,elbow,wrist)=>{depth:number,push:THREE.Vector3|null}, swing:number, out:object}|null} opts
 *   cost を渡すと、肘を軸のまわりに振って、いちばんめり込みが浅い向きを選ぶ(swing は前回の振り。結果は out へ)
 * @returns {number} 手のひらと point の距離(届かなければ大きい)
 */
export function reachArm(vrm, side, point, surface = null, opts = null) {
  const node = (name) => vrm.humanoid.getNormalizedBoneNode(`${side}${name}`);
  const upper = node("UpperArm"), lower = node("LowerArm");
  const hand = node("Hand"), finger = node("MiddleProximal");
  if (!upper || !lower || !hand || !finger) return Infinity;
  const pos = (n) => n.getWorldPosition(new THREE.Vector3());
  for (const n of [upper, lower, hand]) n.quaternion.identity();
  vrm.scene.updateMatrixWorld(true);
  const restHand = hand.getWorldQuaternion(new THREE.Quaternion());
  const other = vrm.humanoid.getNormalizedBoneNode(
    `${side === "left" ? "right" : "left"}UpperArm`,
  );
  const shoulder = pos(upper);
  const outward = shoulder.clone().sub(pos(other)).normalize();
  const up = new THREE.Vector3(0, 1, 0)
    .applyQuaternion(vrm.scene.getWorldQuaternion(new THREE.Quaternion()));
  const front = side === "left"
    ? outward.clone().cross(up)
    : up.clone().cross(outward);
  const toPalm = pos(finger).sub(pos(hand)).multiplyScalar(0.8);
  const handLength = toPalm.length();
  const a = pos(lower).distanceTo(shoulder);
  const forearm = pos(hand).distanceTo(pos(lower));

  // 手首を置く場所と、手の向き
  const goal = point.clone();
  let b = forearm + handLength; // 手が前腕の向きのままなら、手のひらまでで 1 本
  let turn = null;
  if (surface) {
    const { normal, axis } = surface;
    const inward = outward.clone().negate().addScaledVector(up, 0.3);
    let along = axis?.clone().cross(normal);
    if (!along || along.lengthSq() < 0.04) {
      along = point.clone().sub(shoulder);
    }
    along.addScaledVector(normal, -along.dot(normal));
    if (along.lengthSq() < 1e-6) {
      along.copy(up).addScaledVector(normal, -up.dot(normal));
    }
    along.normalize();
    if (axis && along.dot(inward) < 0) along.negate();
    // 動かす前の手の向きを保つとき(下に入れた手を動かす)は、手のひらの向きを計算し直さない
    if (opts?.hold) along.copy(opts.hold.along);
    // 初期姿勢の手は、指が外向き・手のひらが下
    const basis = (f, p) =>
      new THREE.Matrix4().makeBasis(f, p, f.clone().cross(p));
    const from = basis(
      toPalm.clone().normalize(),
      up.clone().negate().addScaledVector(
        toPalm,
        up.dot(toPalm) / (handLength * handLength),
      ).normalize(),
    );
    const to = basis(along, normal.clone().negate());
    turn = new THREE.Quaternion().setFromRotationMatrix(
      to.multiply(from.transpose()),
    );
    goal.addScaledVector(along, -handLength).addScaledVector(normal, 0.015);
    // 下に入れた手: 置いたときの手首の位置を基準にする(式で出した位置とずれていると、動かし始めに、腕が飛ぶ)
    if (opts?.hold?.wrist) {
      opts.hold.offset ??= opts.hold.wrist.clone().sub(goal);
      goal.add(opts.hold.offset);
    }
    b = forearm;
  }

  // 2 本の骨の IK。肘は、外側(少し後ろ下)へ逃がす
  const direction = goal.clone().sub(shoulder);
  const distance = THREE.MathUtils.clamp(
    direction.length(),
    Math.abs(a - b) + 0.005,
    a + b - 0.002,
  );
  direction.normalize();
  // (後ろへ引きすぎると、腰の前に手を置くとき、腕が胴にめり込む)
  const pole = outward.clone()
    .addScaledVector(front, -0.4)
    .addScaledVector(up, -0.2);
  pole.addScaledVector(direction, -pole.dot(direction)).normalize();
  const x = (a * a - b * b + distance * distance) / (2 * distance);
  const height = Math.sqrt(Math.max(0, a * a - x * x));
  const end = shoulder.clone().addScaledVector(direction, distance);
  const elbowAt = (angle) =>
    shoulder.clone().addScaledVector(direction, x)
      .addScaledVector(pole.clone().applyAxisAngle(direction, angle), height);
  const aim = (n, from, to) =>
    rotateWorld(
      n,
      new THREE.Quaternion().setFromUnitVectors(
        from.sub(pos(n)).normalize(),
        to.clone().sub(pos(n)).normalize(),
      ),
    );
  // 下に入れた手(hold)は、手のひらの向きを保つ。手首の可動域に収まる肘の向き・前腕のひねりを選ぶ
  const wristLim = opts?.hold ? getBoneLimit(`${side}Hand`) : null;
  const wrist = wristLim
    ? {
      lim: wristLim,
      flip: vrm.meta?.metaVersion === "0" ? -1 : 1,
    }
    : null;
  // 腕を aim したあとの手首で、可動域を超えた分(ラジアン)。ひねり(x)は特に重く見る
  const excess = (q) => {
    _twist.setFromQuaternion(q, wrist.lim.order);
    let sum = 0;
    for (const axis of ["x", "y", "z"]) {
      const v = _twist[axis] * (axis === "y" ? 1 : wrist.flip);
      const over = Math.max(
        wrist.lim[axis][0] - v,
        v - wrist.lim[axis][1],
        0,
      );
      sum += over * (axis === "x" ? 3 : 1);
    }
    return sum;
  };
  /**
   * いまの腕の姿勢(aim 済み)で、手のひらの向きをできるだけ保つ、手首の向きと前腕のひねり a。
   * 保てるなら(手首の可動域に収まるなら)そのまま。保てなければ、可動域の中で、手のひらの向きがいちばん近いもの。
   * 可動域の端に押しつける(オイラー角を切る)と、手のひらの向きが大きく変わるので、候補を探して選ぶ。
   * coarse なら粗く探す。over は、保てないときの、手のひらの向きのずれ(rad)
   */
  const fitWrist = (coarse) => {
    const parent0 = hand.parent.getWorldQuaternion(new THREE.Quaternion());
    // 手の向きは、前腕に対する向き(手首の曲げ)を保つ。世界での向きを保とうとすると、腕が動くたびに
    // 手首が可動域を超えたり、腕がねじれたりする。手のひらの向きは、腕に付いてくるのでよい
    const heldWorld = opts.hold.handQuat;
    const held = heldWorld;
    const localHeld = opts.hold.localQ ?? null;
    const palmLocal = opts.hold.palm
      ? opts.hold.palm.clone().applyQuaternion(heldWorld.clone().invert())
      : null;
    // 手のひらの向きは、世界での向きを保つ(額に当てた手のひらが、動かすと手の甲になるのを防ぐ)
    const palm = opts.hold.palm ?? null;
    const stepA = THREE.MathUtils.degToRad(coarse ? 15 : 10);
    const { lim, flip } = wrist;
    const steps = coarse ? 4 : 6;
    const prev = coarse ? null : opts.hold.prevQ;
    const grid = (axis) => {
      const [lo, hi] = lim[axis];
      return Array.from(
        { length: steps },
        (_, i) => lo + (hi - lo) * i / (steps - 1),
      );
    };
    const ys = grid("y"), zs = grid("z"), xs = [0];
    let best = null, minOver = Infinity;
    const parent = new THREE.Quaternion(), q = new THREE.Quaternion();
    const w = new THREE.Quaternion(), v = new THREE.Vector3();
    const a0 = opts.hold.base ? 0 : (opts.hold.a0 ?? 0);
    const prevA = opts.hold.base ? 0 : (opts.hold.prevA ?? a0);
    const handAt = pos(hand);
    const score = (local, a) => {
      w.copy(parent).multiply(local);
      const spin = w.angleTo(held);
      let tilt = spin;
      if (palmLocal) {
        v.copy(palmLocal).applyQuaternion(w);
        tilt = v.angleTo(palm);
      }
      // 手のひらの向きは、あまり気にしない。前の手首・前腕のひねりに近いものを好む(動かすたびに、腕が飛ばないように)
      // 指・手のひらが体にめり込む向きは選ばない(めり込み 1cm が、手のひらの向きのずれ約 1rad 相当)
      const base = 1.0 * tilt + 0.6 * spin + 0.05 * Math.abs(a - a0) +
        (prev ? 0.3 * local.angleTo(prev) + 0.05 * Math.abs(a - prevA) : 0);
      // めり込みは 0 以上なので、他の項だけで負けているものは、重い判定をしない
      if (best && base >= best.cost) return;
      const pen = opts.handCost && !coarse ? opts.handCost(handAt, w) : 0;
      const cost = base + 100 * Math.max(0, pen - (opts.hold.pen0 ?? 0));
      if (!best || cost < best.cost - 1e-9) {
        best = { cost, a, q: local.clone(), tilt, spin, pen };
      }
    };
    // 置いたときに、すでに指がめり込んでいる分は、許す(それより深くは入れない)
    if (!coarse && opts.handCost && opts.hold.pen0 === undefined && prev) {
      parent.copy(parent0);
      opts.hold.pen0 = opts.handCost(handAt, w.copy(parent).multiply(prev));
    }
    // 前の手首・前腕のまま(動かさなくてよいなら、そのまま)を、必ず候補に入れる
    if (prev) {
      parent.copy(parent0);
      score(q.copy(prev), 0);
    }
    for (let a = -FOREARM_TWIST; a <= FOREARM_TWIST + 1e-6; a += stepA) {
      parent.copy(parent0).multiply(
        _tq.setFromAxisAngle(_axisX.set(1, 0, 0), a),
      );
      // 手の向きをそのまま保てるか
      if (localHeld) q.copy(localHeld);
      else q.copy(parent).invert().multiply(held);
      const over = excess(q);
      minOver = Math.min(minOver, over);
      if (over < 1e-4) score(q, a);
      // 手の世界での向きをそのまま保つ手首(可動域へ丸めたもの)。格子の間にも、いちばん近い向きがある
      q.copy(parent).invert().multiply(held);
      _twist.setFromQuaternion(q, lim.order);
      const cl = (t, [lo, hi]) => Math.min(hi, Math.max(lo, t));
      _twist.set(
        cl(_twist.x * flip, lim.x) * flip,
        cl(_twist.y, lim.y),
        cl(_twist.z * flip, lim.z) * flip,
        lim.order,
      );
      score(q.setFromEuler(_twist), a);
      for (const x of xs) {
        for (const y of ys) {
          for (const z of zs) {
            _twist.set(x * flip, y, z * flip, lim.order);
            score(q.setFromEuler(_twist), a);
          }
        }
      }
    }
    if (best) best.over = minOver;
    else best = { over: minOver };
    return best;
  };
  const resetArm = () => {
    for (const n of [upper, lower, hand]) n.quaternion.identity();
    vrm.scene.updateMatrixWorld(true);
  };
  // 腕を肘の位置 e へ向ける。上腕を自分の軸のまわりに回して、肘を「ひねりのない蝶番」にする
  // (最小の回転だけで向けると、腕が体の反対側へ回り込むとき、ひねりが不連続に反転する)
  const base = opts?.hold?.base ?? null;
  const aimArm = (e) => {
    if (base) {
      // 前の姿勢から、必要な分だけ回す(毎回、最初の形から解き直すと、ひねりの配分が変わって、手の向きがずれる)
      upper.quaternion.copy(base.u);
      lower.quaternion.copy(base.l);
      hand.quaternion.copy(base.h);
      vrm.scene.updateMatrixWorld(true);
    } else resetArm();
    aim(upper, pos(lower), e);
    aim(lower, surface ? pos(hand) : pos(hand).lerp(pos(finger), 0.8), end);
    for (let i = 0; !base && i < 5; i++) {
      const q = lower.quaternion;
      const t = 2 * Math.atan2(q.x, q.w);
      if (Math.abs(t) < 1e-3) break;
      upper.quaternion.multiply(_tq.setFromAxisAngle(_axisX.set(1, 0, 0), t));
      lower.quaternion.premultiply(_tq.setFromAxisAngle(_axisX, -t));
    }
    vrm.scene.updateMatrixWorld(true);
  };
  let elbow;
  if (opts?.hold && !opts.cost) {
    elbow = elbowAt(opts.hold.swing);
  } else if (opts?.cost) {
    // 手(と肩)の場所は決まっていても、肘は軸のまわりに振れる。振る向きごとに、骨を動かさずに計算で
    // 腕(上腕・前腕)の肌へのめり込みを調べ、いちばん浅いものを選ぶ(前の向きに近いほうを少し好む)
    // 下に入れた手を動かすとき(hold)は、最初の肘の向きを中心にして、めり込むときだけ振る
    const center = opts.hold ? opts.hold.swing : 0;
    const prev = opts.swing ?? center;
    const wristAt = (e) => e.clone().lerp(end, surface ? 1 : forearm / b);
    let best = null;
    const angles = new Set([prev, prev - 0.15, prev + 0.15]);
    for (let k = -SWING_MAX; k <= SWING_MAX; k++) {
      angles.add(center + k * SWING_STEP);
    }
    // 下に入れた手を動かすとき(hold)は、始めの姿勢の「めり込み」と「手首の可動域超え」までは許す
    // (余白を大きめに見ているので、始めからそう数えられる。それを避けて、肘が大きく振れないように)
    const overAt = (e) => {
      aimArm(e);
      hand.quaternion.identity();
      vrm.scene.updateMatrixWorld(true);
      // 手首の可動域を超える分と、手のひらの向きのずれ(rad)。肘の向きの選び方に使う
      const f = fitWrist(true);
      return f.over + 0.5 * (f.tilt ?? 0);
    };
    if (opts.hold && opts.hold.baseDepth === undefined) {
      const e0 = elbowAt(center);
      opts.hold.baseDepth = opts.cost(shoulder, e0, wristAt(e0)).depth;
      opts.hold.baseOver = wrist ? overAt(e0) : 0;
    }
    // 始めの姿勢で余白に入っている分は許す(外側にある肘が、いきなり反対側へ飛ばないように)。それより深くなるのは避ける
    const allowedDepth = opts.hold?.baseDepth ?? 0;
    const allowedOver = 0;
    for (const angle of angles) {
      const e = elbowAt(angle);
      const c = opts.cost(shoulder, e, wristAt(e));
      let score = Math.max(0, c.depth - allowedDepth) + 0.2 * c.depth +
        SWING_COST * Math.abs(angle - center) +
        0.02 * Math.abs(angle - prev);
      let over = 0;
      if (wrist) {
        over = overAt(e);
        score += WRIST_WEIGHT * Math.max(0, over - allowedOver);
      }
      if (!best || score < best.score) best = { score, angle, e, over, ...c };
    }
    elbow = best.e;
    if (opts.out) {
      opts.out.swing = best.angle;
      opts.out.depth = best.depth;
      opts.out.inside = best.inside ?? 0;
      opts.out.over = best.over;
      opts.out.baseDepth = opts.hold?.baseDepth ?? 0;
      opts.out.baseOver = opts.hold?.baseOver ?? 0;
      opts.out.push = best.push;
    }
  } else {
    elbow = elbowAt(0);
  }
  if (wrist) {
    aimArm(elbow);
  } else {
    aim(upper, pos(lower), elbow);
    aim(lower, surface ? pos(hand) : pos(hand).lerp(pos(finger), 0.8), end);
  }
  if (opts?.hold) {
    const parent = hand.parent.getWorldQuaternion(new THREE.Quaternion());
    hand.quaternion.copy(parent.invert().multiply(opts.hold.handQuat));
    if (wrist) {
      const best = fitWrist(false);
      _axisX.set(1, 0, 0);
      lower.quaternion.multiply(_tq.setFromAxisAngle(_axisX, best.a));
      hand.quaternion.copy(best.q);
      opts.hold.prevQ = best.q.clone();
      // めり込みの許容は、浅くなったら、そこまで下げる(いったん出た分は、もう戻さない)
      if (best.pen !== undefined && best.pen < (opts.hold.pen0 ?? Infinity)) {
        opts.hold.pen0 = best.pen;
      }
      opts.hold.prevA = best.a;
    }
    opts.hold.base = {
      u: upper.quaternion.clone(),
      l: lower.quaternion.clone(),
      h: hand.quaternion.clone(),
    };
  } else if (turn) {
    // 腕を回す前の手の向き(初期姿勢)に turn を掛けた向きを、手に与える
    const parent = hand.parent.getWorldQuaternion(new THREE.Quaternion());
    hand.quaternion.copy(parent.invert().multiply(turn.multiply(restHand)));
  }
  vrm.humanoid.update();
  vrm.scene.updateMatrixWorld(true);
  return palmCenter(vrm, side, new THREE.Vector3()).distanceTo(point);
}

/**
 * いまの腕の姿勢を、reachArm の hold(肘の振りと手の向き)として写し取る。
 * これを使って解くと、手を動かしても、肘と手の向きが、写した姿勢のまま変わらない。
 */
export function captureArm(vrm, side) {
  const node = (name) => vrm.humanoid.getNormalizedBoneNode(`${side}${name}`);
  const upper = node("UpperArm"), lower = node("LowerArm");
  const hand = node("Hand"), finger = node("MiddleProximal");
  const other = vrm.humanoid.getNormalizedBoneNode(
    `${side === "left" ? "right" : "left"}UpperArm`,
  );
  if (!upper || !lower || !hand || !finger || !other) return null;
  vrm.scene.updateMatrixWorld(true);
  const pos = (n) => n.getWorldPosition(new THREE.Vector3());
  const shoulder = pos(upper), elbow = pos(lower), wrist = pos(hand);
  const outward = shoulder.clone().sub(pos(other)).normalize();
  const up = new THREE.Vector3(0, 1, 0)
    .applyQuaternion(vrm.scene.getWorldQuaternion(new THREE.Quaternion()));
  const front = side === "left"
    ? outward.clone().cross(up)
    : up.clone().cross(outward);
  const a = shoulder.distanceTo(elbow), b = elbow.distanceTo(wrist);
  const direction = wrist.clone().sub(shoulder);
  const distance = direction.length();
  if (distance < 1e-6) return null;
  direction.normalize();
  const x = (a * a - b * b + distance * distance) / (2 * distance);
  const bend = elbow.clone().sub(
    shoulder.clone().addScaledVector(direction, x),
  );
  const flat = (v) =>
    v.addScaledVector(direction, -v.dot(direction)).normalize();
  const base = flat(
    outward.clone().addScaledVector(front, -0.4).addScaledVector(up, -0.2),
  );
  if (bend.lengthSq() < 1e-8) return null;
  bend.normalize();
  const swing = Math.atan2(
    base.clone().cross(bend).dot(direction),
    base.dot(bend),
  );
  const along = pos(finger).sub(wrist).normalize();
  // 手のひらの向き(指の付け根の並びと、中指の向きに垂直な向き)。動かしている間も、これを保つ
  const index = node("IndexProximal"), little = node("LittleProximal");
  const palm = index && little
    ? pos(finger).sub(wrist).cross(pos(index).sub(pos(little)))
    : null;
  if (palm && palm.lengthSq() > 1e-12) palm.normalize();
  return {
    swing,
    along,
    wrist,
    handQuat: hand.getWorldQuaternion(new THREE.Quaternion()),
    // いまの手首の向き。最初に解くときも、ここから離れないように選ぶ
    base: {
      u: upper.quaternion.clone(),
      l: lower.quaternion.clone(),
      h: hand.quaternion.clone(),
    },
    prevQ: hand.quaternion.clone(),
    localQ: hand.quaternion.clone(),
    // いまの前腕のひねり(最初に解くときも、ここから離れないように)
    a0: 2 * Math.atan2(lower.quaternion.x, lower.quaternion.w),
    palm: palm && palm.lengthSq() > 0.5 ? palm : null,
  };
}

const WRIST_WEIGHT = 0.06; // 肘の向きを選ぶとき、手首が可動域を超える分(rad)の重み(m 相当)
const FOREARM_TWIST = THREE.MathUtils.degToRad(75); // 前腕のひねり(回内・回外)の上限
const _twist = new THREE.Euler(),
  _axisX = new THREE.Vector3(),
  _tq = new THREE.Quaternion();
/** 両目の真ん中を中心にした球(目の奥)。頭の大きさは、目の間隔から決める */
function eyeSphere(vrm) {
  const l = vrm.humanoid.getNormalizedBoneNode("leftEye");
  const r = vrm.humanoid.getNormalizedBoneNode("rightEye");
  if (!l || !r) return null;
  const a = l.getWorldPosition(new THREE.Vector3());
  const b = r.getWorldPosition(new THREE.Vector3());
  const gap = a.distanceTo(b);
  if (gap < 1e-4) return null;
  return { center: a.add(b).multiplyScalar(0.5), radius: gap * 1.25 };
}

const _segment = new THREE.Line3(), _near = new THREE.Vector3();

/** カプセルの表面までの符号付き距離(外側が正)。_near に、軸の上のいちばん近い点が入る */
function capsuleDistance({ a, b, radius }, p) {
  if (a.equals(b)) _near.copy(a);
  else _segment.set(a, b).closestPointToPoint(p, true, _near);
  return _near.distanceTo(p) - radius;
}

/** 体のカプセル全体までの符号付き距離 */
function signed(capsules, p) {
  return capsules.reduce(
    (best, c) => Math.min(best, capsuleDistance(c, p)),
    Infinity,
  );
}

/** point がカプセルの margin より内側にあれば、外へ押し出す(point を書き換える) */
function pushOut(capsules, point, margin) {
  for (let i = 0; i < 3; i++) {
    let moved = false;
    for (const capsule of capsules) {
      const push = margin - capsuleDistance(capsule, point);
      if (push <= 1e-4 || point.distanceToSquared(_near) < 1e-10) continue;
      point.addScaledVector(_near.sub(point).normalize(), -push);
      moved = true;
    }
    if (!moved) break;
  }
  return point;
}

const SKIN_FILL = 0.012; // 面の中に点を打つ間隔(m)
const SKIN_CELL = 0.05; // 肌の頂点を入れる格子の大きさ(m)

/** 肌の頂点を、格子(セル → 頂点の座標の列)に入れる。近くの頂点を、全部は見ずに探せる */
function skinGrid(vrm, side) {
  const cell = SKIN_CELL * vrm.scene.scale.x;
  const grid = new Map();
  for (const q of skinPoints(vrm, side)) {
    const key = cellKey(
      Math.floor(q.x / cell),
      Math.floor(q.y / cell),
      Math.floor(q.z / cell),
    );
    let list = grid.get(key);
    if (!list) grid.set(key, list = []);
    list.push(q);
  }
  return { grid, cell };
}

function cellKey(i, j, k) {
  return (i + 4096) * 67108864 + (j + 4096) * 8192 + (k + 4096);
}

/** p から radius(セルの大きさ以下)以内にある、いちばん近い肌の頂点。なければ null */
function nearestSkin(grid, cell, p, radius) {
  const i = Math.floor(p.x / cell),
    j = Math.floor(p.y / cell),
    k = Math.floor(p.z / cell);
  let best = radius * radius, point = null;
  for (let di = -1; di <= 1; di++) {
    for (let dj = -1; dj <= 1; dj++) {
      for (let dk = -1; dk <= 1; dk++) {
        const list = grid.get(cellKey(i + di, j + dj, k + dk));
        if (!list) continue;
        for (const q of list) {
          const d = q.distanceToSquared(p);
          if (d < best) {
            best = d;
            point = q;
          }
        }
      }
    }
  }
  return point ? { point, distance: Math.sqrt(best) } : null;
}

/** 体の肌と服の頂点(ワールド座標)。掴んでいる腕自身の肌は除く。カプセルより実際の形に近い */
function skinPoints(vrm, side) {
  const arm = new Set();
  vrm.humanoid.getRawBoneNode(`${side}UpperArm`)?.traverse((n) => arm.add(n));
  const out = [];
  const v = new THREE.Vector3();
  vrm.scene.updateMatrixWorld(true);
  vrm.scene.traverse((o) => {
    if (!o.isSkinnedMesh || !o.visible) return;
    // 肌だけでなく、服も(手が服に埋もれるので)。髪と、顔のパーツは除く
    const names = o.name + [o.material].flat().map((m) => m?.name ?? "").join();
    if (/hair|eye|brow|lash|mouth|teeth|tongue/i.test(names)) return;
    o.skeleton.update();
    const position = o.geometry.attributes.position;
    const { skinIndex, skinWeight } = o.geometry.attributes;
    // 腕に属さない頂点(ワールド座標)。大きな面(服の胸・背中)は、頂点の間が何十 cm も空くので、
    // 面の中にも点を打つ(頂点だけだと、面の真ん中を手が通り抜けてしまう)
    const world = new Array(position.count);
    for (let i = 0; i < position.count; i++) {
      if (skinIndex) {
        let best = 0;
        for (let k = 1; k < 4; k++) {
          if (
            skinWeight.getComponent(i, k) > skinWeight.getComponent(i, best)
          ) {
            best = k;
          }
        }
        if (arm.has(o.skeleton.bones[skinIndex.getComponent(i, best)])) {
          continue;
        }
      }
      o.getVertexPosition(i, v);
      world[i] = v.clone().applyMatrix4(o.matrixWorld);
      if (i % 2 === 0) out.push(world[i]);
    }
    const index = o.geometry.index;
    const count = index ? index.count : position.count;
    const step = SKIN_FILL * vrm.scene.scale.x;
    const fill = (p, q, r, depth) => {
      const longest = Math.max(
        p.distanceTo(q),
        q.distanceTo(r),
        r.distanceTo(p),
      );
      if (longest <= step || depth > 7 || out.length > 400000) return;
      const pq = p.clone().add(q).multiplyScalar(0.5);
      const qr = q.clone().add(r).multiplyScalar(0.5);
      const rp = r.clone().add(p).multiplyScalar(0.5);
      out.push(pq, qr, rp);
      fill(p, pq, rp, depth + 1);
      fill(pq, q, qr, depth + 1);
      fill(rp, qr, r, depth + 1);
      fill(pq, qr, rp, depth + 1);
    };
    for (let t = 0; t + 2 < count; t += 3) {
      const ia = index ? index.getX(t) : t;
      const ib = index ? index.getX(t + 1) : t + 1;
      const ic = index ? index.getX(t + 2) : t + 2;
      if (world[ia] && world[ib] && world[ic]) {
        fill(world[ia], world[ib], world[ic], 0);
      }
    }
  });
  return out;
}

/**
 * 「下に入れる」で載せた点の、根元の親の骨(頭など)から見た位置。
 * 体が傾いて頭が動いても、載せた点と手の位置の関係がずれないようにする。
 * data の anchor / start(grab の start)は、モデルの座標で保存されている。
 */
function supportFrame(vrm, grab, data, chain) {
  const frame = chain[0].bone.parent ?? vrm.scene;
  vrm.scene.updateMatrixWorld(true);
  const inverse = new THREE.Matrix4().copy(frame.matrixWorld).invert();
  const toFrame = (array) =>
    new THREE.Vector3().fromArray(array).applyMatrix4(vrm.scene.matrixWorld)
      .applyMatrix4(inverse);
  const normal = new THREE.Vector3().fromArray(grab.normal ?? [0, 1, 0])
    .transformDirection(vrm.scene.matrixWorld).transformDirection(inverse);
  return {
    vrm,
    chain: grab.chain,
    frame,
    anchor: toFrame(data.anchor),
    start: toFrame(data.start ?? grab.start),
    normal,
  };
}

export class SpringGrab {
  /**
   * @param {(vrm:object)=>object[]} capsules 今の姿勢の体のカプセル(scene.bodyCapsules)
   * @param {(vrm:object, chain:string, out:THREE.Vector3)=>THREE.Vector3} effector
   *   髪・服を載せているものの位置(ワールド座標)。手の IK の目標点
   */
  constructor(capsules, effector) {
    this._capsules = capsules;
    this._effector = effector;
    this._grabs = new WeakMap(); // vrm → Map(side → { items, fingers })
  }

  get(vrm, side) {
    return this._grabs.get(vrm)?.get(side) ?? null;
  }

  /** 面(腕・物)を掴んでいる状態を作る。揺れ物は無い */
  holdSurface(vrm, side) {
    this.release(vrm, side);
    this._set(vrm, side, { items: [], fingers: null });
  }

  /** 掴んでいる手が避けるもの。掴んでいる腕は除く */
  _obstacles(vrm, side) {
    vrm.humanoid.update();
    vrm.scene.updateMatrixWorld(true);
    const arm = new Set(
      ["UpperArm", "LowerArm", "Hand"].map((n) =>
        vrm.humanoid.getRawBoneNode(`${side}${n}`)
      ),
    );
    return this._capsules(vrm).filter((c) => !arm.has(c.bone));
  }

  _set(vrm, side, grab) {
    let map = this._grabs.get(vrm);
    if (!map) this._grabs.set(vrm, map = new Map());
    map.set(side, grab);
  }

  /** 髪・服を掴んでいる手のひらに、ドラッグ用の丸を出す。毎フレーム呼ぶ */
  updateHandles(scene, vrm) {
    this._handles ??= ["left", "right"].map((side) => {
      const mesh = new THREE.Mesh(
        new THREE.SphereGeometry(0.025, 16, 12),
        new THREE.MeshBasicMaterial({
          color: 0xffa000,
          transparent: true,
          opacity: 0.6,
          depthTest: false,
          depthWrite: false,
        }),
      );
      mesh.renderOrder = 1000;
      mesh.userData.side = side;
      scene.add(mesh);
      return mesh;
    });
    for (const mesh of this._handles) {
      const side = mesh.userData.side;
      // 腕や物は引っ張れないので、丸は髪・服を掴んでいるときだけ
      const grab = vrm && this.get(vrm, side);
      mesh.visible = !!grab?.items.length && grab.mode !== "support";
      if (mesh.visible) palmCenter(vrm, side, mesh.position);
    }
  }

  /** 撮影の前に、丸を隠す */
  hideHandles() {
    for (const mesh of this._handles ?? []) mesh.visible = false;
  }

  handles() {
    return (this._handles ?? []).filter((m) => m.visible);
  }

  /**
   * クリックが当たった三角形が付いている揺れ物。
   * @returns {{joint:number, point:THREE.Vector3}|null} 揺れ物でなければ null
   */
  pick(manager, hit) {
    const { object: mesh, face, point } = hit;
    if (!manager || !mesh.isSkinnedMesh || !face) return null;
    const joints = [...manager.joints];
    const byBone = new Map(joints.map((j, i) => [j.bone, i]));
    const { skinIndex, skinWeight } = mesh.geometry.attributes;
    const weights = new Map(); // joint の番号 → 重み
    let total = 0;
    for (const v of [face.a, face.b, face.c]) {
      for (let k = 0; k < 4; k++) {
        const w = skinWeight.getComponent(v, k);
        const bone = mesh.skeleton.bones[skinIndex.getComponent(v, k)];
        // 先端のボーン(joint ではない)に付いた頂点は、親の joint のもの
        const i = byBone.get(bone) ?? byBone.get(bone?.parent);
        if (i === undefined || /bust/i.test(bone.name)) continue;
        weights.set(i, (weights.get(i) ?? 0) + w);
        total += w;
      }
    }
    if (total / 3 < 0.2) return null;
    const joint = [...weights].sort((x, y) => y[1] - x[1])[0][0];
    return { joint, point: point.clone() };
  }

  /**
   * pick で選んだ点を掴む。すぐ近く(near m 以内)を通る鎖も、まとめて掴む。
   * 掴んだ点は手のひらへ引き寄せられるので、手は呼び出し側で先に近くへ動かしておくこと。
   * @returns {number} 掴んだ鎖の数
   */
  grab(vrm, manager, side, picked, near = 0.025) {
    this.release(vrm, side);
    const hand = vrm.humanoid.getRawBoneNode(`${side}Hand`);
    if (!manager || !hand) return 0;
    vrm.scene.updateMatrixWorld(true);
    const palm = palmCenter(vrm, side, new THREE.Vector3());
    const joints = [...manager.joints];
    const byBone = new Map(joints.map((j) => [j.bone, j]));
    const rootOf = (j) => {
      while (byBone.has(j.bone.parent)) j = byBone.get(j.bone.parent);
      return j;
    };
    // もう片方の手が掴んでいる鎖は、取らない
    const taken = new Set();
    for (const g of this._grabs.get(vrm)?.values() ?? []) {
      for (const item of g.items) taken.add(rootOf(item.chain[0]));
    }
    const clicked = joints[picked.joint];
    if (!clicked || taken.has(rootOf(clicked))) return 0;
    // 鎖(根元が同じもの)ごとに、掴む点を決める
    const chosen = new Map([[rootOf(clicked), {
      joint: clicked,
      distance: 0,
      point: picked.point,
    }]]);
    const line = new THREE.Line3(), point = new THREE.Vector3();
    for (const joint of joints) {
      if (/bust/i.test(joint.bone.name)) continue;
      line.start.setFromMatrixPosition(joint.bone.matrixWorld);
      line.end.copy(tailLocal(joint)).applyMatrix4(joint.bone.matrixWorld);
      line.closestPointToPoint(picked.point, true, point);
      const distance = point.distanceTo(picked.point);
      const root = rootOf(joint);
      if (distance > near || taken.has(root)) continue;
      if (distance < (chosen.get(root)?.distance ?? Infinity)) {
        chosen.set(root, { joint, distance, point: point.clone() });
      }
    }
    const items = [...chosen.values()].map(({ joint, point }) => ({
      joint: joints.indexOf(joint),
      // 掴んだ点(joint のボーンから見た位置)と、その点を置く場所(手のボーンから見た位置)
      point: joint.bone.worldToLocal(point.clone()).toArray(),
      offset: hand.worldToLocal(
        point.clone().sub(picked.point).multiplyScalar(1 - GATHER).add(palm),
      ).toArray(),
    }));
    const grab = { items: [], fingers: null };
    grab.surface = this._obstacles(vrm, side);
    this._attach(vrm, manager, side, grab, items);
    return grab.items.length;
  }

  /**
   * 目標点(手の IK の点)の近くの髪・服を、全部、その点の面の外側へ載せて支える。
   * 動かす(持ち上げる)のは、目標点。上へ動いた分だけ載せたものも上がる。
   * @param {{point:THREE.Vector3, normal:THREE.Vector3}} around 目標点と面の向き(ワールド座標)
   * @returns {number} 載せた鎖の数
   */
  support(vrm, manager, chain, around) {
    const slot = slotOf(chain);
    this.release(vrm, slot);
    if (!manager) return 0;
    vrm.scene.updateMatrixWorld(true);
    const scale = vrm.scene.scale.x;
    const joints = [...manager.joints];
    const byBone = new Map(joints.map((j) => [j.bone, j]));
    const rootOf = (j) => {
      while (byBone.has(j.bone.parent)) j = byBone.get(j.bone.parent);
      return j;
    };
    const taken = new Set();
    for (const g of this._grabs.get(vrm)?.values() ?? []) {
      for (const item of g.items) taken.add(rootOf(item.chain[0]));
    }
    // 目標点の近くを通る髪・服の鎖を、根元ごとに 1 つ選ぶ。近い範囲のうち、根元からいちばん先の所
    // (根元だけを動かすより、毛先に近い所まで動かしたほうが、髪が手の上へきれいに載る)
    const chosen = new Map();
    const line = new THREE.Line3(), point = new THREE.Vector3();
    for (const joint of joints) {
      if (/bust/i.test(joint.bone.name)) continue;
      line.start.setFromMatrixPosition(joint.bone.matrixWorld);
      line.end.copy(tailLocal(joint)).applyMatrix4(joint.bone.matrixWorld);
      line.closestPointToPoint(around.point, true, point);
      const distance = point.distanceTo(around.point);
      const root = rootOf(joint);
      if (distance > SUPPORT_NEAR * scale || taken.has(root)) continue;
      let depth = 0;
      for (let j = joint; j !== root; j = byBone.get(j.bone.parent)) depth++;
      if (depth > (chosen.get(root)?.depth ?? -1)) {
        chosen.set(root, { joint, depth, point: point.clone() });
      }
    }
    const local = (p) => vrm.scene.worldToLocal(p.clone()).toArray();
    const items = [...chosen.values()].map(({ joint, point }) => ({
      joint: joints.indexOf(joint),
      point: joint.bone.worldToLocal(point.clone()).toArray(),
      anchor: local(point),
    }));
    const at = this._effector(vrm, chain, new THREE.Vector3());
    if (!at || !items.length) return 0;
    const inverse = new THREE.Matrix4().copy(vrm.scene.matrixWorld).invert();
    const grab = {
      items: [],
      fingers: null,
      mode: "support",
      chain,
      start: local(at),
      // 目標点の面の向き(モデルの座標)。髪は、この向きの側に出す
      normal: around.normal.clone().transformDirection(inverse).toArray(),
    };
    grab.surface = this._obstacles(vrm, slot);
    this._attach(vrm, manager, slot, grab, items);
    return grab.items.length;
  }

  _attach(vrm, manager, side, grab, items) {
    const joints = [...manager?.joints ?? []];
    const byBone = new Map(joints.map((j) => [j.bone, j]));
    const hand = vrm.humanoid.getRawBoneNode(`${side}Hand`);
    for (const data of items) {
      const end = joints[data.joint];
      if (!end || (!hand && !data.anchor)) continue;
      const chain = [];
      for (let j = end; j; j = byBone.get(j.bone.parent)) chain.unshift(j);
      if (chain.some((j) => Object.hasOwn(j, "update"))) continue; // 掴み済み
      const item = {
        data,
        grab,
        chain,
        hand,
        point: new THREE.Vector3().fromArray(data.point),
        offset: new THREE.Vector3().fromArray(data.offset ?? [0, 0, 0]),
        // 「支える」: 載せた点(モデルの座標)と、支えるものの位置(同)。載せた点は、上へ動いた分だけ持ち上がる
        support: data.anchor ? supportFrame(vrm, grab, data, chain) : null,
      };
      if (item.support) item.support.item = item;
      chain.forEach((joint, i) => {
        const physics = joint.update; // もとの揺れもの(物理)の更新
        joint.update = (delta) => {
          if (delta <= 0) return;
          // 下に入れた髪は、手が下へ離れて支えが無くなったら離して、ふつうの揺れものに戻す(手が戻れば、また載せる)
          if (i === 0 && item.support) this._updateFree(item);
          if (item.free) {
            physics.call(joint, delta);
            return;
          }
          if (i === 0) this._solve(item); // 根元の番で、鎖全体をまとめて解く
          joint.bone.updateMatrix();
          joint.bone.updateWorldMatrix(false, false);
          // 速度を残さない(離したとき、跳ねずに戻る)
          joint._currentTail.copy(tailLocal(joint))
            .applyMatrix4(joint.bone.matrixWorld);
          if (joint.center) {
            joint._currentTail.applyMatrix4(
              _m.copy(joint.center.matrixWorld).invert(),
            );
          }
          joint._prevTail.copy(joint._currentTail);
        };
      });
      grab.items.push(item);
    }
    if (grab.items.length) this._set(vrm, side, grab);
  }

  /** 髪の載せ場所が、手の面から十分に下がった(支えが無い)かどうか。離したら true */
  _updateFree(item) {
    const { support } = item;
    support.frame.updateWorldMatrix(true, false);
    this._supportGoal(support, _goal);
    const scale = support.vrm.scene.scale.x;
    const gap = SUPPORT_FREE * scale;
    // 髪の長さより遠くへ手が行ったら、髪は手に付いてこられない(伸ばさず、離す)
    const { root, length } = this._reach(item);
    const stretch = _goal.distanceTo(root) - length;
    // 載せ始めから、すでに張っている分(手が髪の端に載っているとき)は数えない。そこからさらに伸びる分を見る
    support.stretch0 ??= Math.max(0, stretch);
    const over = stretch - support.stretch0;
    const far = support.drop > (item.free ? gap / 2 : gap) ||
      support.lateral > SUPPORT_NEAR * scale * 2 ||
      over > (item.free ? gap / 2 : gap);
    item.free = far;
  }

  /** 掴んだ鎖の根元の位置と、根元から掴んだ点までの長さ */
  _reach(item) {
    const end = item.chain[item.chain.length - 1].bone;
    end.updateWorldMatrix(true, false);
    const root = new THREE.Vector3()
      .setFromMatrixPosition(item.chain[0].bone.matrixWorld);
    const a = root.clone(), b = new THREE.Vector3();
    let length = 0;
    for (const joint of item.chain.slice(1)) {
      b.setFromMatrixPosition(joint.bone.matrixWorld);
      length += a.distanceTo(b);
      a.copy(b);
    }
    length += a.distanceTo(b.copy(item.point).applyMatrix4(end.matrixWorld));
    return { root, length };
  }

  /** 掴んだ点が、根元からどれだけ離れているか(m)。短いと、ほとんど引けない */
  slack(vrm, side) {
    const item = this.get(vrm, side)?.items[0];
    return item ? this._reach(item).length : 0;
  }

  /**
   * 掴んでいる腕の、肌へのめり込みを調べる関数(reachArm の cost 用)。
   * 腕は肩・肘・手首の位置で決まるので、骨を動かさずに、腕の上の点から肌の頂点までの距離を見る。
   * 肌の頂点は掴み始めに一度だけ集めて、格子に入れておく(体幹は動かさないので、そのまま使える)。
   */
  armProbe(vrm, side) {
    const grab = this.get(vrm, side);
    if (!grab) return null;
    grab.skin ??= skinGrid(vrm, side);
    const { grid, cell } = grab.skin;
    if (!grid.size) return null;
    const scale = vrm.scene.scale.x;
    const p = new THREE.Vector3();
    const fill = grab.fill ??= bodyFill(vrm);
    const otherSide = side === "left" ? "right" : "left";
    const otherArm = new Set(
      ["UpperArm", "LowerArm", "Hand"].map((n) =>
        vrm.humanoid.getRawBoneNode(`${otherSide}${n}`)
      ),
    );
    return (shoulder, elbow, wrist) => {
      let depth = 0, push = null, inside = 0;
      const probe = (from, to, list) => {
        for (const [t, margin] of list) {
          p.copy(from).lerp(to, t);
          const near = nearestSkin(grid, cell, p, margin * scale);
          if (near && margin * scale - near.distance > depth) {
            depth = margin * scale - near.distance;
            push = p.clone().sub(near.point).normalize().multiplyScalar(depth);
          }
          // 体の中に入っているときは、その深さ(+余白)だけ、めり込んでいるとする。押し戻す向きは、近い面の側
          const inBody = fillDepth(fill, p);
          // 腕の表面(軸から半径だけ外)が体にめり込む深さ。軸が体の面から半径より近いと、腕が体に刺さって見える
          const surfaceIn = fillSigned(fill, p) + margin * scale * 0.8;
          if (surfaceIn > inside) inside = surfaceIn;
          if (inBody > 0 && inBody + margin * scale > depth) {
            depth = inBody + margin * scale;
            push = new THREE.Vector3();
          }
          // 肌から遠いほど体の奥まで入っているときは、肌の頂点では見つからない。体のカプセルでも見る
          const body = grab.surface;
          if (!body?.length) continue;
          let d = Infinity;
          for (const c of body) {
            const v = capsuleDistance(c, p);
            if (v < d) {
              d = v;
              _d.copy(p).sub(_near);
            }
            // 反対の腕には、腕の表面どうしがめり込まない
            if (otherArm.has(c.bone) && margin * scale * 0.8 - v > inside) {
              inside = margin * scale * 0.8 - v;
            }
          }
          const deep = margin * scale * 0.7 - d;
          if (deep > depth && _d.lengthSq() > 1e-10) {
            depth = deep;
            push = _d.clone().normalize().multiplyScalar(depth);
          }
        }
      };
      probe(shoulder, elbow, UPPER_CLEAR);
      probe(elbow, wrist, FORE_CLEAR);
      return { depth, push, inside };
    };
  }

  /**
   * 手(指先まで)が体にめり込む深さ(m)を、手首の位置と向きから計算する関数(reachArm の手首選びに使う)。
   * 手の骨の形は変わらないので、手の座標系での判定点を一度だけ記録して、向きごとに世界へ写す。
   */
  handProbe(vrm, side) {
    const grab = this.get(vrm, side);
    if (!grab) return null;
    grab.skin ??= skinGrid(vrm, side);
    const { grid, cell } = grab.skin;
    const fill = grab.fill ??= bodyFill(vrm);
    const hand = vrm.humanoid.getNormalizedBoneNode(`${side}Hand`);
    if (!grid.size || !hand) return null;
    const scale = vrm.scene.scale.x;
    if (!grab.handLocal) {
      vrm.scene.updateMatrixWorld(true);
      const inv = hand.matrixWorld.clone().invert();
      const margins = HAND_CLEAR.map(([, m]) => m);
      grab.handLocal = handSamples(vrm, side).map((p, i) => ({
        local: p.applyMatrix4(inv),
        margin: margins[i] ?? 0.012,
      }));
    }
    const p = new THREE.Vector3();
    return (at, quat) => {
      let sum = 0;
      for (const h of grab.handLocal) {
        p.copy(h.local).applyQuaternion(quat).add(at);
        const m = h.margin * scale;
        const near = nearestSkin(grid, cell, p, m);
        let d = near ? Math.max(0, m - near.distance) : 0;
        const inBody = fillDepth(fill, p);
        if (inBody > 0) d = Math.max(d, inBody + m);
        sum += d;
      }
      return sum;
    };
  }

  /**
   * 掴んでいる手のひらを want へ動かしたいとき、実際に動かせる位置。
   * 掴んだ揺れ物の長さより遠くへは行かず、体の表面は通り抜けない(表面に沿ってすべる)。
   */
  constrain(vrm, side, want, extra = 0) {
    const grab = this.get(vrm, side);
    const item = grab?.items[0];
    const palm = palmCenter(vrm, side, new THREE.Vector3());
    if (!item) return palm;
    // 引き始めるときは、今の姿勢の表面を作り直す(姿勢を変えたあとかもしれないので)
    const now = performance.now();
    if (!grab.surface || now - (grab.pulledAt ?? 0) > 1000) {
      grab.surface = this._obstacles(vrm, side);
    }
    grab.pulledAt = now;
    const { root, length: reach } = this._reach(item);
    // 腕がめり込むときは、髪の長さより少しだけ遠くまで許す(髪より体の貫通を優先する)
    const length = reach + extra;
    const limit = (p) => {
      if (p.distanceTo(root) > length) {
        p.sub(root).setLength(length).add(root);
      }
      return p;
    };
    // 表面を飛び越えないように、1cm ずつ進める
    const step = want.clone().sub(palm);
    const count = Math.min(100, Math.max(1, Math.ceil(step.length() / 0.01)));
    step.divideScalar(count);
    // 始めから表面に近いときは、そこより深くは入らなければよい
    const floor = Math.max(
      0,
      Math.min(PALM_MARGIN, signed(grab.surface, palm)) - 0.004,
    );
    const point = palm.clone(), next = new THREE.Vector3();
    for (let i = 0; i < count; i++) {
      next.copy(point).add(step);
      pushOut(grab.surface, limit(next), PALM_MARGIN);
      // 長さと表面の両方は満たせない所まで来たら、手前で止まる
      if (
        next.distanceTo(root) > length + 0.005 ||
        signed(grab.surface, next) < floor
      ) break;
      point.copy(next);
    }
    return point;
  }

  /**
   * 髪・服を載せている手を動かせる場所。掴むときと同じに、載せた髪・服が伸びきらない範囲で、
   * 体の中には入らない。want に向かって、行ける所まで進んだ点を返す(ワールド座標)。
   */
  constrainSupport(vrm, chain, want) {
    const slot = slotOf(chain);
    const grab = this.get(vrm, slot);
    const here = this._effector(vrm, chain, new THREE.Vector3());
    if (grab?.mode !== "support" || !here) return want;
    vrm.scene.updateMatrixWorld(true);
    const clear = SUPPORT_CLEAR * vrm.scene.scale.x;
    // ここから先は髪が届かない、という球
    // いちばん長い鎖までは追いかけられるので、それより先へは動かさない(短い鎖は、伸びきって置いていかれる)
    const spheres = grab.items.map((item) => {
      const { root, length } = this._reach(item);
      const { frame, anchor, start } = item.support;
      frame.updateWorldMatrix(true, false);
      const a = anchor.clone().applyMatrix4(frame.matrixWorld);
      const f = start.clone().applyMatrix4(frame.matrixWorld);
      return { center: root.sub(a.sub(f)), length: length - clear, start: f };
    }).sort((a, b) => b.length - a.length).slice(0, 1);
    const start = spheres[0]?.start ?? here;
    // 髪の届く範囲は、手を止めない(届かなくなったら、髪のほうを離す。_updateFree)。左右・上へも動かせる
    spheres.length = 0;
    // 体幹は動かさないので、腕そのものが届く範囲(肩からの球)にも入れる
    const limb = this._limbSphere(vrm, slot);
    if (limb) spheres.push({ ...limb, always: true });
    // いまの位置が届く範囲の外にあっても(頭が動いて髪が引っ張られたあとなど)、いまより外へ行かなければ動かせる
    for (const c of spheres) c.hereDistance = here.distanceTo(c.center);
    const limit = (p) => {
      for (let i = 0; i < 3; i++) {
        for (const { center, length, always } of spheres) {
          // 下へ動かしても、髪は下がらない(その分は数えない)。腕の届く範囲は、下へも同じ
          const q = _d.copy(p);
          if (!always) q.y = Math.max(q.y, start.y);
          const d = q.distanceTo(center);
          if (d <= length) continue;
          q.sub(center).multiplyScalar(length / d).add(center);
          p.x = q.x;
          p.z = q.z;
          if (always || p.y >= start.y) p.y = q.y;
        }
      }
      return p;
    };
    // 腕は動かしている最中に姿勢が変わるので、体の表面は毎回作り直す
    const surface = grab.surface = this._obstacles(vrm, slot);
    const floor = Math.max(
      0,
      Math.min(PALM_MARGIN, signed(surface, here)) - 0.004,
    );
    // 体の外と、髪の届く範囲の両方に近い点を探し、そこまで行けなければ、行ける所まで手前で止める
    const goal = want.clone();
    for (let i = 0; i < 4; i++) limit(pushOut(surface, goal, PALM_MARGIN));
    // 手のひらの中心だけでなく、指の関節と手首も、肌にめり込まないようにする(手の向きは変わらないので、平行に動かして調べる)
    grab.skin ??= skinGrid(vrm, slot);
    const { grid, cell } = grab.skin;
    const scale = vrm.scene.scale.x;
    const eyeBall = eyeSphere(vrm);
    const fill = grab.fill ??= bodyFill(vrm);
    const handPoints = grab.skin.grid.size
      ? HAND_CLEAR.map(([name, margin]) => {
        const node = vrm.humanoid.getRawBoneNode(`${slot}${name}`);
        if (!node) return null;
        const at = node.getWorldPosition(new THREE.Vector3());
        // 始めから近いときは、そこより深くは入らなければよい(余白の少し外まで見て、いまの距離を知る)
        const near = nearestSkin(
          grid,
          cell,
          at,
          Math.min(cell, margin * scale + 0.03),
        );
        const d0 = near?.distance ?? Infinity;
        const floor = Math.min(margin * scale, d0) - 0.003 * scale;
        // 目の奥(頭の中)へは入らない。目穴から、指が頭の中へ入らないように
        const eyeFloor = eyeBall
          ? Math.min(0, at.distanceTo(eyeBall.center) - eyeBall.radius) -
            0.003 * scale
          : -Infinity;
        return {
          at,
          margin: margin * scale,
          floor,
          d0,
          eyeFloor,
          depth0: fillDepth(fill, at),
        };
      }).filter(Boolean)
      : [];
    const shift = new THREE.Vector3(), q = new THREE.Vector3();
    const handOk = (p) => {
      shift.copy(p).sub(here);
      return handPoints.every((h) => {
        q.copy(h.at).add(shift);
        if (
          eyeBall && q.distanceTo(eyeBall.center) - eyeBall.radius < h.eyeFloor
        ) return false;
        // 体の中へは入らない(始めから入っているときは、それより深くは入らない)
        if (fillDepth(fill, q) > h.depth0 + 0.002 * scale) return false;
        const near = nearestSkin(grid, cell, q, h.margin);
        // 深くなければよい。すでに近い所は、今より近づかなければよい(肌に沿って動けるように、2mm は許す)
        return !near || near.distance >= h.floor ||
          near.distance >= h.d0 - 0.002 * vrm.scene.scale.x;
      });
    };
    const ok = (p) =>
      signed(surface, p) >= floor && handOk(p) &&
      spheres.every((c) =>
        p.distanceTo(c.center) <= Math.max(c.length + 0.005, c.hereDistance) ||
        (!c.always && p.y < start.y)
      );
    if (ok(goal)) return goal;
    const test = new THREE.Vector3();
    // here から target へ、行ける所まで
    const reach = (target, out) => {
      let lo = 0, hi = 1;
      for (let i = 0; i < 8; i++) {
        const mid = (lo + hi) / 2;
        if (ok(test.lerpVectors(here, target, mid))) lo = mid;
        else hi = mid;
      }
      return out.lerpVectors(here, target, lo);
    };
    const best = reach(goal, new THREE.Vector3());
    const delta = goal.clone().sub(here);
    const length = delta.length();
    if (length < 1e-6) return best;
    delta.divideScalar(length);
    // 進んだ量(目標の向きへ)から、横へそれた量を引いたもの
    const value = (c) => {
      const d = c.clone().sub(here);
      const g = d.dot(delta);
      return g - 0.7 * d.addScaledVector(delta, -g).length();
    };
    let gain = value(best);
    // 真っすぐ進めないとき(指が肌に当たるなど)は、軸ごとに分けた動きや、肌に沿った動きを試す(すべる)
    if (gain < length * 0.5) {
      const move = goal.clone().sub(here);
      const slides = [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
        [1, 1, 0],
        [1, 0, 1],
        [0, 1, 1],
      ];
      const alt = new THREE.Vector3(), cand = new THREE.Vector3();
      // 体の面に沿った動き(面の法線の成分を引く)。頭のまわりを回り込むときなど
      let nearest = null, nearestD = Infinity;
      for (const c of surface) {
        const d = capsuleDistance(c, here);
        if (d < nearestD) {
          nearestD = d;
          nearest = _near.clone();
        }
      }
      if (nearest && nearestD < 0.08 * vrm.scene.scale.x) {
        const n = here.clone().sub(nearest);
        if (n.lengthSq() > 1e-10) {
          n.normalize();
          const into = move.dot(n);
          if (into < 0) {
            const tangent = move.clone().addScaledVector(n, -into);
            alt.copy(here).add(tangent);
            reach(alt, cand);
            const g = value(cand);
            if (g > gain + 1e-5) {
              gain = g;
              best.copy(cand);
            }
          }
        }
      }
      // 指が肌に当たって進めないときは、当たっている所から離れる向きの成分を足して、肌の上を乗り越える
      // (肩や胸のふくらみなど。毎回、いまの位置から少しずつ進むので、肌をまたいで飛ぶことはない)
      const away = new THREE.Vector3();
      shift.copy(goal).sub(here);
      for (const h of handPoints) {
        q.copy(h.at).add(shift);
        const near = nearestSkin(grid, cell, q, h.margin);
        if (near && near.distance < h.floor) {
          away.add(q.clone().sub(near.point).normalize());
        }
      }
      if (away.lengthSq() > 1e-8) {
        away.normalize();
        for (const k of [0.6, 1.2]) {
          alt.copy(here).add(move).addScaledVector(away, k * move.length());
          reach(alt, cand);
          const g = value(cand);
          if (g > gain + 1e-5) {
            gain = g;
            best.copy(cand);
          }
        }
      }
      // 体の反対側へ行きたいが、体が邪魔で進めないとき: 体の前へ回り込む(顔の向き=体の前)
      const head = vrm.humanoid.getRawBoneNode("head");
      if (eyeBall && head) {
        const front = eyeBall.center.clone().sub(
          head.getWorldPosition(new THREE.Vector3()),
        );
        front.y = 0;
        if (front.lengthSq() > 1e-8) {
          front.normalize();
          for (const k of [0.8, 1.6, 3]) {
            alt.copy(here).add(move).addScaledVector(front, k * move.length());
            reach(alt, cand);
            const g = value(cand);
            if (g > gain + 1e-5) {
              gain = g;
              best.copy(cand);
            }
          }
        }
      }
      for (const [x, y, z] of slides) {
        alt.set(here.x + move.x * x, here.y + move.y * y, here.z + move.z * z);
        if (alt.distanceToSquared(here) < 1e-10) continue;
        reach(alt, cand);
        const g = value(cand);
        if (g > gain + 1e-5) {
          gain = g;
          best.copy(cand);
        }
      }
    }
    return best;
  }

  /**
   * 載せている手の、指の関節と手首が肌にめり込んでいる分の、手の目標のずらし量。いまの姿勢で調べる。
   * (解いたあとに手の向きが変わるので、動かす前の計算だけでは足りない。毎フレーム、少しずつずらす)
   * めり込んでいなければ null
   */
  /** 手・指先が体の中に入っている最大の深さ(m)。体の中でなければ 0 */
  handInsideDepth(vrm, side) {
    const grab = this.get(vrm, side);
    if (grab?.mode !== "support") return 0;
    const fill = grab.fill ??= bodyFill(vrm);
    let m = 0;
    for (const p of handSamples(vrm, side)) m = Math.max(m, fillDepth(fill, p));
    return m;
  }

  handPush(vrm, side) {
    const grab = this.get(vrm, side);
    if (grab?.mode !== "support") return null;
    grab.skin ??= skinGrid(vrm, side);
    const { grid, cell } = grab.skin;
    if (!grid.size) return null;
    const scale = vrm.scene.scale.x;
    const p = new THREE.Vector3();
    // 下に入れた時点で肌に近い所は、そこより深くは入らなければよい(押したときに姿勢を変えない)
    const first = !grab.handFloor;
    grab.handFloor ??= new Map();
    let depth = 0, push = null;
    const fill = grab.fill ??= bodyFill(vrm);
    for (const [name, margin] of HAND_CLEAR) {
      const node = vrm.humanoid.getRawBoneNode(`${side}${name}`);
      if (!node) continue;
      node.getWorldPosition(p);
      // 体の中に入っていれば、近い面の外まで押し出す(始めに入っていた分は許す)
      const out = fillExit(fill, p);
      if (out && out.length() > depth) {
        depth = out.length();
        push = out.clone().setLength(out.length() + margin * scale * 0.5);
      }
      const near = nearestSkin(grid, cell, p, margin * scale);
      if (first) {
        grab.handFloor.set(
          name,
          Math.min(margin * scale, near?.distance ?? Infinity) - 0.003 * scale,
        );
      }
      const floor = grab.handFloor.get(name) ?? margin * scale;
      if (!near || floor - near.distance <= depth) continue;
      depth = floor - near.distance;
      push = p.clone().sub(near.point).normalize().multiplyScalar(depth);
    }
    // 指先も、体の中に入っていれば押し出す
    for (const tip of handSamples(vrm, side).slice(HAND_CLEAR.length)) {
      const out = fillExit(fill, tip);
      if (out && out.length() > depth) {
        depth = out.length();
        push = out.clone().setLength(out.length() + 0.004 * scale);
      }
    }
    if (depth <= 0.001 * scale) return null;
    // 一度に大きく動かさず、合計でも 1.5cm までにする(親指が向きのせいで入っているときに、手が逃げ続けないように)
    const room = 0.015 * scale - (grab.pushed ?? 0);
    if (room <= 0) return null;
    if (push.length() > Math.min(0.004 * scale, room)) {
      push.setLength(Math.min(0.004 * scale, room));
    }
    grab.pushed = (grab.pushed ?? 0) + push.length();
    return push;
  }

  /** 腕の付け根(肩)を中心にした、手のひらの届く球 */
  _limbSphere(vrm, side) {
    const bones = ["UpperArm", "LowerArm", "Hand"].map((n) =>
      vrm.humanoid.getRawBoneNode(`${side}${n}`)
    );
    if (bones.some((b) => !b)) return null;
    const [a, b, c] = bones.map((n) => n.getWorldPosition(new THREE.Vector3()));
    // 手首から手のひらの中心までの長さを足す
    const tip = palmCenter(vrm, side, new THREE.Vector3()).distanceTo(c);
    const length = (a.distanceTo(b) + b.distanceTo(c) + tip) * 0.98;
    return { center: a, length };
  }

  /** 「支える」ときの、載せた点を置く場所。支えるものが上へ動いた分だけ上がり、下へ動いても下がらない */
  _supportGoal(support, out) {
    const { vrm, chain, frame, anchor, start, normal } = support;
    frame.updateWorldMatrix(true, false);
    const scale = vrm.scene.scale.x;
    const from = _f.copy(start).applyMatrix4(frame.matrixWorld);
    // 支えるものが無くなっていれば(目標点を消したなど)、そのまま動かさない
    const at = this._effector(vrm, chain, _e) ?? _e.copy(from);
    const moved = _d.copy(at).sub(from);
    // 手が上がれば髪も上がり、手が下がれば、髪は手に載ったまま下がる。もとの高さ(自然に垂れる所)までで、それより下へは行かない
    moved.y = Math.max(0, moved.y);
    out.copy(anchor).applyMatrix4(frame.matrixWorld).add(moved);
    // 手の面のすぐ上(外側)まで、髪を出す。手の幅の中にあるものだけ
    const n = _n.copy(normal).transformDirection(frame.matrixWorld);
    _d.copy(out).sub(at);
    const height = _d.dot(n);
    const lateral = Math.sqrt(Math.max(0, _d.lengthSq() - height * height));
    const clear = SUPPORT_CLEAR * scale;
    // 髪の載せ場所が、手の面よりどれだけ上にあるか(手が下がると大きくなる)。離す・戻す判断に使う
    support.drop = from.y - at.y; // 手が、始めの高さより下がった量
    support.height = height - clear;
    support.lateral = lateral;
    if (lateral < SUPPORT_NEAR * scale && height < clear) {
      out.addScaledVector(n, clear - height);
    }
    return out;
  }

  _solve({ grab, chain, hand, point, offset, support }) {
    for (const joint of chain) {
      joint.bone.quaternion.copy(joint._initialLocalRotation);
      joint.bone.updateMatrix();
    }
    const first = chain[0].bone;
    const end = chain[chain.length - 1].bone;
    first.updateWorldMatrix(true, false);
    end.updateWorldMatrix(true, false);
    if (support) {
      this._supportGoal(support, _goal);
    } else {
      hand.updateWorldMatrix(true, false);
      _goal.copy(offset).applyMatrix4(hand.matrixWorld);
    }
    // 根元の関節は、もともと頭や腰の中にあるので、始めの深さまでは許す
    const allowed = chain.map((joint) => {
      joint.bone.updateWorldMatrix(true, false);
      _a.copy(tailLocal(joint)).applyMatrix4(joint.bone.matrixWorld);
      return Math.min(STRAND_MARGIN, signed(grab.surface ?? [], _a));
    });
    for (let it = 0; it < ITERATIONS; it++) {
      for (const { bone } of chain) {
        end.updateWorldMatrix(true, false);
        _p.setFromMatrixPosition(bone.matrixWorld);
        _a.copy(point).applyMatrix4(end.matrixWorld).sub(_p);
        _b.copy(_goal).sub(_p);
        if (_a.lengthSq() < 1e-8 || _b.lengthSq() < 1e-8) continue;
        _q.setFromUnitVectors(_a.normalize(), _b.normalize());
        _q.slerp(_identity, 1 - STEP);
        bone.parent.matrixWorld.decompose(_rest, _pq, _scale);
        _inv.copy(_pq).invert();
        bone.quaternion.premultiply(_inv.multiply(_q).multiply(_pq));
        bone.updateMatrix();
        bone.updateWorldMatrix(false, false);
      }
      end.updateWorldMatrix(true, false);
      if (
        _a.copy(point).applyMatrix4(end.matrixWorld).distanceTo(_goal) < 1e-3
      ) {
        break;
      }
    }
    // 毛束・布が体を突き抜けないように、根元から順に、体の中に入った関節を外へ回す
    if (!grab.surface) return;
    for (const [i, joint] of chain.entries()) {
      const { bone } = joint;
      bone.updateWorldMatrix(true, false);
      _p.setFromMatrixPosition(bone.matrixWorld);
      _a.copy(tailLocal(joint)).applyMatrix4(bone.matrixWorld);
      pushOut(grab.surface, _b.copy(_a), allowed[i]);
      if (_b.distanceToSquared(_a) < 1e-8) continue;
      _q.setFromUnitVectors(_a.sub(_p).normalize(), _b.sub(_p).normalize());
      bone.parent.matrixWorld.decompose(_rest, _pq, _scale);
      _inv.copy(_pq).invert();
      bone.quaternion.premultiply(_inv.multiply(_q).multiply(_pq));
      bone.updateMatrix();
      bone.updateWorldMatrix(false, false);
    }
  }

  /** 指を軽く握らせる。joints は IkManager の握りの定義(指ごとの { node, base, full }) */
  curl(vrm, side, joints, amount = 0.75) {
    const grab = this.get(vrm, side);
    if (!grab) return;
    grab.fingers = [];
    for (const { node, base, full } of Object.values(joints).flat()) {
      node.quaternion.copy(base).slerp(full, amount);
      grab.fingers.push({
        node,
        base: base.clone(),
        held: node.quaternion.clone(),
      });
    }
  }

  release(vrm, side) {
    const grab = this.get(vrm, side);
    if (!grab) return;
    for (const { chain } of grab.items) {
      for (const joint of chain) delete joint.update;
    }
    // 掴んだあとで指を変えていなければ、掴む前の形に戻す
    for (const { node, base, held } of grab.fingers ?? []) {
      if (node.quaternion.angleTo(held) < 1e-3) node.quaternion.copy(base);
    }
    this._grabs.get(vrm).delete(side);
  }

  releaseAll(vrm) {
    for (const side of [...this._grabs.get(vrm)?.keys() ?? []]) {
      this.release(vrm, side);
    }
  }

  /** プロジェクトに保存する形。掴んでいなければ undefined */
  serialize(vrm) {
    const out = {};
    for (const [side, grab] of this._grabs.get(vrm) ?? []) {
      out[side] = {
        mode: grab.mode,
        chain: grab.chain,
        start: grab.start,
        normal: grab.normal,
        items: grab.items.map((item) => this._saveItem(vrm, item)),
        fingers: grab.fingers?.map(({ node, base, held }) => ({
          node: node.name,
          base: base.toArray(),
          held: held.toArray(),
        })),
      };
    }
    return Object.keys(out).length ? out : undefined;
  }

  /** 保存する形(モデルの座標)にする。頭などが動いていても、今の位置で保存する */
  _saveItem(vrm, item) {
    const { support } = item;
    if (!support) return item.data;
    vrm.scene.updateMatrixWorld(true);
    support.frame.updateWorldMatrix(true, false);
    const local = (v) =>
      vrm.scene.worldToLocal(v.clone().applyMatrix4(support.frame.matrixWorld))
        .toArray();
    return {
      ...item.data,
      anchor: local(support.anchor),
      start: local(support.start),
    };
  }

  restore(vrm, manager, saved) {
    for (const side of Object.keys(saved ?? {})) {
      const { mode, chain, start, normal } = saved[side];
      const grab = { items: [], fingers: null, mode, chain, start, normal };
      if (manager && saved[side].items.length) {
        grab.surface = this._obstacles(vrm, side);
      }
      this._attach(vrm, manager, side, grab, saved[side].items);
      this._set(vrm, side, grab);
      grab.fingers = saved[side].fingers?.flatMap((f) => {
        const node = vrm.scene.getObjectByName(f.node);
        return node
          ? [{
            node,
            base: new THREE.Quaternion().fromArray(f.base),
            held: new THREE.Quaternion().fromArray(f.held),
          }]
          : [];
      });
    }
  }
}
