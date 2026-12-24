/**
 * ground-contact.js - 体のいちばん低い点を探す(体を地面に接地させる機能のための計測)
 *
 * 立っているときは足裏、座っているときはお尻や足、寝ているときは背中や手が、床にいちばん近い。
 * そこで足に限らず、体のスキンメッシュ全体から、いちばん低い点を探す。
 * ただし髪やスカートなど揺れ物のボーンにウェイトのある頂点は、物理で動いて床に付くので、
 * 数えない(数えると、モデルの高さを調整したとたんに揺れて、また調整する、を繰り返してしまう)。
 *
 * 頂点は数万あるので、毎回全部は測れない。そこで 2 段階にする。
 * 1. あらかじめ、頂点を「主に影響するボーン(メッシュごと)」でグループに分け、グループごとに
 *    数十点だけ間引いて測る。
 * 2. 間引いた点で、いちばん低いグループと、それに近い(MARGIN 以内の)グループは、
 *    全頂点を測って、正確な最低点を求める。
 */
import * as THREE from "three";

const COARSE_PER_GROUP = 24; // 1 段階目で、グループごとに測る頂点の数(の目安)
const MARGIN = 0.03; // 間引きの誤差を見込んで、最低点からこの高さ(m)以内のグループは全頂点を測る
const KEEP_LOWEST = 8; // レストポーズでいちばん低い頂点は、間引かずに必ず残す(グループごと)

const _local = new THREE.Vector3();
const _world = new THREE.Vector3();

/**
 * 頂点のバインド姿勢での位置(bindMatrix 適用後)とスキンの情報を配列にまとめる。
 * three.js の getVertexPosition は頂点ごとに多くの計算とオブジェクト生成をするので、
 * 高さ(y)だけ測る lowestY では、まとめた配列で直接計算する。
 */
function packVertices(mesh, indices) {
  const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
  const n = indices.length;
  const pos = new Float64Array(n * 3);
  const bones = new Uint32Array(n * 4);
  const weights = new Float64Array(n * 4);
  const v = new THREE.Vector3();
  indices.forEach((index, i) => {
    // モーフは使わない(体の最低点には、ほぼ影響しない)。バインド姿勢の位置を取る
    v.fromBufferAttribute(position, index).applyMatrix4(mesh.bindMatrix);
    pos.set([v.x, v.y, v.z], i * 3);
    for (let k = 0; k < 4; k++) {
      bones[i * 4 + k] = skinIndex.getComponent(index, k);
      weights[i * 4 + k] = skinWeight.getComponent(index, k);
    }
  });
  return { n, pos, bones, weights };
}

const _m = new THREE.Matrix4();
const _bone = new THREE.Matrix4();

/**
 * メッシュのワールド y を、ボーンごとの 4 要素の行ベクトルで表す(y = q · (x, y, z, 1))。
 * y_world = row_y(matrixWorld * bindMatrixInverse) * Σ w * boneMatrix * (bindMatrix * p)
 * なので、row_y をボーンごとに boneMatrix へ畳み込んでおけば、頂点ごとの計算は内積だけになる。
 */
function boneRows(mesh) {
  const boneCount = mesh.skeleton.bones.length;
  const { bones, boneInverses } = mesh.skeleton;
  _m.multiplyMatrices(mesh.matrixWorld, mesh.bindMatrixInverse);
  const e = _m.elements;
  const r0 = e[1], r1 = e[5], r2 = e[9], r3 = e[13];
  const q = new Float64Array(boneCount * 4 + 1);
  q[boneCount * 4] = r3; // 平行移動の分は、ウェイトの合計に左右されず 1 回だけ足す
  for (let b = 0; b < boneCount; b++) {
    // three.js の applyBoneTransform と同じく、倍精度の行列で求める(boneMatrices は単精度)
    const bm = _bone.multiplyMatrices(bones[b].matrixWorld, boneInverses[b])
      .elements;
    const o = 0;
    for (let j = 0; j < 4; j++) {
      // 列優先: 行 i、列 j の要素は bm[o + j * 4 + i]
      q[b * 4 + j] = r0 * bm[o + j * 4] + r1 * bm[o + j * 4 + 1] +
        r2 * bm[o + j * 4 + 2];
    }
  }
  return q;
}

function heightAt(q, { pos, bones, weights }, i) {
  const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
  let h = q[q.length - 1];
  for (let k = 0; k < 4; k++) {
    const w = weights[i * 4 + k];
    if (w === 0) continue;
    const o = bones[i * 4 + k] * 4;
    h += w * (q[o] * x + q[o + 1] * y + q[o + 2] * z + q[o + 3]);
  }
  return h;
}

function lowestOfPacked(q, packed) {
  let lowest = Infinity;
  for (let i = 0; i < packed.n; i++) {
    const h = heightAt(q, packed, i);
    if (h < lowest) lowest = h;
  }
  return lowest;
}

export class GroundContact {
  /** @param {import('@pixiv/three-vrm').VRM} vrm */
  constructor(vrm) {
    /** @type {{mesh: THREE.SkinnedMesh, all: number[], coarse: number[]}[]} */
    this._groups = [];
    this._build(vrm);
  }

  /** 頂点を、主に影響するボーンごとに分けたグループ(揺れ物は含まない) */
  get groups() {
    return this._groups;
  }

  get groupCount() {
    return this._groups.length;
  }

  _build(vrm) {
    const springBones = new Set();
    for (const joint of vrm.springBoneManager?.joints ?? []) {
      springBones.add(joint.bone);
      if (joint.child) springBones.add(joint.child);
    }

    vrm.scene.updateMatrixWorld(true);
    vrm.scene.traverse((mesh) => {
      if (!mesh.isSkinnedMesh || !mesh.skeleton) return;
      const { skinIndex, skinWeight } = mesh.geometry.attributes;
      if (!skinIndex || !skinWeight) return;
      mesh.skeleton.update();
      // 全頂点の高さを、まとめた配列から求める(three.js の getVertexPosition は、頂点ごとに重い)
      const everyIndex = Array.from({ length: skinIndex.count }, (_, i) => i);
      const packedAll = packVertices(mesh, everyIndex);
      const rows = boneRows(mesh);
      /** @type {Map<number, {index:number, y:number}[]>} */
      const byBone = new Map();
      for (let i = 0; i < skinIndex.count; i++) {
        let best = 0;
        let spring = 0; // 揺れ物のボーンのウェイトの合計
        for (let k = 0; k < 4; k++) {
          const bone = mesh.skeleton.bones[skinIndex.getComponent(i, k)];
          if (springBones.has(bone)) spring += skinWeight.getComponent(i, k);
        }
        for (let k = 1; k < 4; k++) {
          if (
            skinWeight.getComponent(i, k) > skinWeight.getComponent(i, best)
          ) {
            best = k;
          }
        }
        const boneIndex = skinIndex.getComponent(i, best);
        // 主なボーンが固定の骨でも、揺れ物の合計が半分を超える頂点(スカートの付け根側など)は数えない
        if (springBones.has(mesh.skeleton.bones[boneIndex]) || spring > 0.5) {
          continue;
        }
        const y = heightAt(rows, packedAll, i);
        let list = byBone.get(boneIndex);
        if (!list) byBone.set(boneIndex, list = []);
        list.push({ index: i, y });
      }
      for (const [boneIndex, list] of byBone) {
        const stride = Math.max(1, Math.floor(list.length / COARSE_PER_GROUP));
        const coarse = new Set(
          [...list].sort((a, b) => a.y - b.y).slice(0, KEEP_LOWEST)
            .map((v) => v.index),
        );
        list.forEach((v, n) => {
          if (n % stride === 0) coarse.add(v.index);
        });
        const all = list.map((v) => v.index);
        const coarseIndices = [...coarse];
        this._groups.push({
          mesh,
          bone: mesh.skeleton.bones[boneIndex],
          all,
          coarse: coarseIndices,
          // lowestY 用に、頂点のバインド姿勢の位置とスキンの情報を、配列にまとめておく
          packedAll: packVertices(mesh, all),
          packedCoarse: packVertices(mesh, coarseIndices),
        });
      }
    });
  }

  /**
   * 今のポーズで、体のいちばん低い点の高さ(ワールド座標の y)。頂点が無ければ null。
   * 呼ぶ前に、ボーンのワールド行列を最新にしておくこと(vrm.scene.updateMatrixWorld)。
   */
  lowestY() {
    const rows = new Map();
    const lowestOf = (mesh, packed) => {
      let q = rows.get(mesh);
      if (!q) {
        mesh.skeleton.update();
        q = boneRows(mesh);
        rows.set(mesh, q);
      }
      return lowestOfPacked(q, packed);
    };

    // 1 段階目: 間引いた点でグループごとの最低点を測る
    const coarse = this._groups.map((g) => lowestOf(g.mesh, g.packedCoarse));
    const coarseLowest = Math.min(...coarse);
    if (!Number.isFinite(coarseLowest)) return null;

    // 2 段階目: いちばん低いグループとそれに近いグループは、全頂点を測って正確にする
    let lowest = Infinity;
    this._groups.forEach((g, n) => {
      if (coarse[n] > coarseLowest + MARGIN) return;
      lowest = Math.min(lowest, lowestOf(g.mesh, g.packedAll));
    });
    return lowest;
  }
}
