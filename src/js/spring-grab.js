/**
 * spring-grab.js - 手で揺れ物(髪・服の SpringBone)を掴んで引っ張る。
 *
 * 掴んだ鎖の joint だけ、update を「手に向けて曲げる」処理に差し替える。鎖より先の joint は、
 * これまでどおり物理で垂れる。manager.update の中で動くので、固定刻みの物理や settlePhysics はそのまま使える。
 * 毎回、初期姿勢から解き直すので、同じポーズには同じ形になる(震えない)。ボーンの長さは変わらない。
 */
import * as THREE from "three";

const ITERATIONS = 30;
const STEP = 0.5; // 1 回で目標へ回す割合。小さくすると、曲がりが 1 つの関節に集まらない
const GATHER = 0.6; // 掴んだ点を、手のひらの中心へ寄せる割合(毛束をまとめる)
const PALM_MARGIN = 0.015; // 引くとき、手のひらの中心を体の表面から離す距離(m)
const STRAND_MARGIN = 0.005; // 同じく、掴んだ毛束・布の関節を離す距離(m)

const _p = new THREE.Vector3(), _a = new THREE.Vector3();
const _b = new THREE.Vector3(), _goal = new THREE.Vector3();
const _rest = new THREE.Vector3(), _scale = new THREE.Vector3();
const _q = new THREE.Quaternion(), _pq = new THREE.Quaternion();
const _inv = new THREE.Quaternion(), _identity = new THREE.Quaternion();
const _m = new THREE.Matrix4();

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
 * @returns {number} 手のひらと point の距離(届かなければ大きい)
 */
export function reachArm(vrm, side, point, surface = null) {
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
    .addScaledVector(front, -0.4).addScaledVector(up, -0.2);
  pole.addScaledVector(direction, -pole.dot(direction)).normalize();
  const x = (a * a - b * b + distance * distance) / (2 * distance);
  const elbow = shoulder.clone()
    .addScaledVector(direction, x)
    .addScaledVector(pole, Math.sqrt(Math.max(0, a * a - x * x)));
  const end = shoulder.clone().addScaledVector(direction, distance);
  const aim = (n, from, to) =>
    rotateWorld(
      n,
      new THREE.Quaternion().setFromUnitVectors(
        from.sub(pos(n)).normalize(),
        to.clone().sub(pos(n)).normalize(),
      ),
    );
  aim(upper, pos(lower), elbow);
  aim(lower, surface ? pos(hand) : pos(hand).lerp(pos(finger), 0.8), end);
  if (turn) {
    // 腕を回す前の手の向き(初期姿勢)に turn を掛けた向きを、手に与える
    const parent = hand.parent.getWorldQuaternion(new THREE.Quaternion());
    hand.quaternion.copy(parent.invert().multiply(turn.multiply(restHand)));
  }
  vrm.humanoid.update();
  vrm.scene.updateMatrixWorld(true);
  return palmCenter(vrm, side, new THREE.Vector3()).distanceTo(point);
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

export class SpringGrab {
  /** @param {(vrm:object)=>object[]} capsules 今の姿勢の体のカプセル(scene.bodyCapsules) */
  constructor(capsules) {
    this._capsules = capsules;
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
      mesh.visible = !!vrm && !!this.get(vrm, side)?.items.length;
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

  _attach(vrm, manager, side, grab, items) {
    const joints = [...manager?.joints ?? []];
    const byBone = new Map(joints.map((j) => [j.bone, j]));
    const hand = vrm.humanoid.getRawBoneNode(`${side}Hand`);
    for (const data of items) {
      const end = joints[data.joint];
      if (!end || !hand) continue;
      const chain = [];
      for (let j = end; j; j = byBone.get(j.bone.parent)) chain.unshift(j);
      if (chain.some((j) => Object.hasOwn(j, "update"))) continue; // 掴み済み
      const item = {
        data,
        grab,
        chain,
        hand,
        point: new THREE.Vector3().fromArray(data.point),
        offset: new THREE.Vector3().fromArray(data.offset),
      };
      chain.forEach((joint, i) => {
        joint.update = (delta) => {
          if (delta <= 0) return;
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
   * 掴んでいる手のひらを want へ動かしたいとき、実際に動かせる位置。
   * 掴んだ揺れ物の長さより遠くへは行かず、体の表面は通り抜けない(表面に沿ってすべる)。
   */
  constrain(vrm, side, want) {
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
    const { root, length } = this._reach(item);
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

  _solve({ grab, chain, hand, point, offset }) {
    for (const joint of chain) {
      joint.bone.quaternion.copy(joint._initialLocalRotation);
      joint.bone.updateMatrix();
    }
    const first = chain[0].bone;
    const end = chain[chain.length - 1].bone;
    first.updateWorldMatrix(true, false);
    end.updateWorldMatrix(true, false);
    hand.updateWorldMatrix(true, false);
    _goal.copy(offset).applyMatrix4(hand.matrixWorld);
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
    for (const side of ["left", "right"]) this.release(vrm, side);
  }

  /** プロジェクトに保存する形。掴んでいなければ undefined */
  serialize(vrm) {
    const out = {};
    for (const [side, grab] of this._grabs.get(vrm) ?? []) {
      out[side] = {
        items: grab.items.map((item) => item.data),
        fingers: grab.fingers?.map(({ node, base, held }) => ({
          node: node.name,
          base: base.toArray(),
          held: held.toArray(),
        })),
      };
    }
    return Object.keys(out).length ? out : undefined;
  }

  restore(vrm, manager, saved) {
    for (const side of ["left", "right"]) {
      if (!saved?.[side]) continue;
      const grab = { items: [], fingers: null };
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
