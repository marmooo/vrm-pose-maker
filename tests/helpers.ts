// deno-lint-ignore-file no-explicit-any -- three.js / VRM の JS 側は型がないので、テストでは any で扱う
/**
 * helpers.ts - ブラウザなしで、VRM を読み込み、IK と床合わせ(接地)を動かすための最小の組み立て
 *
 * 画面・GPU・DOM は使わない。アプリ(scene.js)の毎フレームの順序
 * 「IK → 姿勢の反映 → 接地」を、そのまま再現する。
 */
import * as THREE from "three";
import { VRMLoaderPlugin, VRMUtils } from "@pixiv/three-vrm";
import { createGLTFLoader } from "../src/js/gltf-loader.js";
import {
  armSegments,
  collectHandPoints,
  FOOT_PARTS,
  getEndPoint,
  HAND_PARTS,
  IK_CHAINS,
  IkManager,
  isEyeMesh,
} from "../src/js/ik.js";
import { loadBoneLimits } from "../src/js/bone-limits.js";
import { SceneManager } from "../src/js/scene.js";
import { GroundContact } from "../src/js/ground-contact.js";

// IK の「解き直しの時間の上限」(performance.now で測る)が、マシンの速さや負荷で結果を変えないよう、
// 呼ぶたびに 1 ms 進む時計に置き換える(テストを何度走らせても、同じ結果になる)
let fakeNow = 0;
performance.now = () => ++fakeNow;

// 関節の可動域テーブル。アプリは起動時に読み込む。これがないと、足を体につける姿勢探索(関節が 0 個になる)などが動かない
// NO_LIMITS=1 で読み込まない(以前のテストと比べるとき用)
if (!Deno.env.get("NO_LIMITS")) await loadBoneLimits();

const VRM_DIR = new URL("../src/vrm/", import.meta.url);

/** 同梱モデルのファイル名(番号順) */
export function modelFiles(): string[] {
  return [...Deno.readDirSync(VRM_DIR)]
    .map((e) => e.name)
    .filter((n) => n.endsWith(".min.vrm"))
    .sort();
}

/** テクスチャは読まない(姿勢と形だけ使う)。Deno にはデコーダがないため */
const stubTextures = () => ({
  name: "stub-textures",
  loadTexture: () => Promise.resolve(new THREE.Texture()),
});

// 読み込み(パース)と、体の表面・接地の当たり判定の構築は重い(1 回 1〜2 秒)ので、同じファイルは使い回す。
// 姿勢などの状態は、createRig の reset() で最初に戻る(アプリがモデルを切り替えるときと同じ)。
// NO_CACHE=1 で、毎回読み込み直す(キャッシュのせいで結果が変わっていないかを調べる用)
const USE_CACHE = !Deno.env.get("NO_CACHE");
const vrmCache = new Map<string, Promise<any>>();
const rigParts = new WeakMap<
  object,
  {
    contact: GroundContact;
    host: any;
    origin: { p: THREE.Vector3; q: THREE.Quaternion };
  }
>();

export function loadVrm(file: string) {
  if (!USE_CACHE) return loadVrmFresh(file);
  let p = vrmCache.get(file);
  if (!p) vrmCache.set(file, p = loadVrmFresh(file));
  return p;
}

async function loadVrmFresh(file: string) {
  const bytes = await Deno.readFile(new URL(file, VRM_DIR));
  const loader = createGLTFLoader();
  loader.register(stubTextures);
  loader.register((parser: unknown) => new VRMLoaderPlugin(parser));
  const gltf = await loader.parseAsync(bytes.buffer, "");
  const vrm = gltf.userData.vrm;
  VRMUtils.rotateVRM0(vrm);
  if (vrm.lookAt) vrm.lookAt.autoUpdate = false;
  VRMUtils.combineSkeletons(gltf.scene);
  return vrm;
}

/** 腕の太さ: armSegments の半径(顔の選択用で太め)に掛ける割合。0 なら、骨の中心線だけが体の内側に入っていないかを見る(太さに左右されない) */
const ARM_TUBE = Number(Deno.env.get("ARM_TUBE") ?? 0);

/** 骨 → その先の骨(部位の長さを決める。表面の点を骨に沿った範囲で選ぶのに使う) */
const CHILD_BONE: Record<string, string> = {
  Hips: "Spine",
  Spine: "Chest",
  Chest: "Neck",
  Neck: "Head",
  UpperLeg: "LowerLeg",
  LowerLeg: "Foot",
  Foot: "Toes",
  UpperArm: "LowerArm",
  LowerArm: "Hand",
  Shoulder: "UpperArm",
};

/** 骨 → その先の骨(中ほどの点を選ぶため) */
const NEXT_BONE: Record<string, string> = {
  UpperLeg: "LowerLeg",
  LowerLeg: "Foot",
  UpperArm: "LowerArm",
  LowerArm: "Hand",
};

/** IK と接地だけを持つ、小さな実行環境 */
export function createRig(vrm: any, { ground = true } = {}) {
  let parts = USE_CACHE ? rigParts.get(vrm) : undefined;
  if (!parts) {
    // 体の表面の当たり判定は、アプリ(SceneManager)と同じ作り方を使う。画面は要らないので、メソッドだけ借りる
    const host: any = Object.create(SceneManager.prototype);
    host._bodySurfaces = new WeakMap();
    // 最初の置き場所(前のケースの持ち上げが残った位置ではなく、読み込んだままの位置)を覚えておく
    const origin = {
      p: vrm.scene.position.clone(),
      q: vrm.scene.quaternion.clone(),
    };
    parts = { contact: new GroundContact(vrm), host, origin };
    if (USE_CACHE) rigParts.set(vrm, parts);
  }
  const { contact, host: surfaceHost, origin } = parts;
  const callbacks = {
    getBodySurface: () => surfaceHost.getBodySurface(vrm),
    getContactMeshes: () => {
      const meshes: THREE.Object3D[] = [];
      vrm.scene.traverse((o: any) => {
        if ((o.isMesh || o.isSkinnedMesh) && o.visible && !isEyeMesh(o)) {
          meshes.push(o);
        }
      });
      return meshes;
    },
    getLowestY: () => {
      vrm.scene.updateMatrixWorld(true);
      return contact.lowestY();
    },
    getGroundGroups: () => {
      if (!ground) return null;
      vrm.scene.updateMatrixWorld(true);
      contact.lowestY();
      return contact.groups;
    },
    onChange: () => {},
  };
  const ik = new IkManager(new THREE.Scene(), callbacks);
  /** アプリの 1 フレーム: IK → 姿勢の反映 → 接地(持ち上げ) */
  const frame = () => {
    ik.apply(vrm);
    vrm.humanoid.update();
    if (!ground) {
      vrm.scene.userData.groundLift = 0;
      return;
    }
    const data = vrm.scene.userData;
    vrm.scene.updateMatrixWorld(true);
    const lowest = contact.lowestY();
    if (lowest === null) return;
    const lift = data.groundLift || 0;
    const needed = Math.max(0, lift - lowest);
    if (Math.abs(needed - lift) < 1e-5) return;
    vrm.scene.position.y += needed - lift;
    data.groundLift = needed;
    vrm.scene.updateMatrixWorld(true);
  };
  const run = (frames = 80) => {
    for (let i = 0; i < frames; i++) frame();
    vrm.scene.updateMatrixWorld(true);
  };
  const reset = () => {
    ik.forget(vrm);
    ik._guards.delete(vrm);
    ik._pending = {};
    ik._routes?.delete(vrm);
    vrm.humanoid.resetNormalizedPose();
    vrm.scene.position.copy(origin.p);
    vrm.scene.quaternion.copy(origin.q);
    vrm.scene.userData.groundLift = 0;
    vrm.scene.userData.ikFloorY = undefined;
    run(3);
  };
  return {
    ik,
    frame,
    run,
    reset,
    /** 体のいちばん低い点(ワールドの y) */
    lowest: () => {
      vrm.scene.updateMatrixWorld(true);
      return contact.lowestY();
    },
    lift: () => vrm.scene.userData.groundLift || 0,
    /** 部位(ボーン名)ごとの、いちばん低い頂点の高さ(床の下に出ているものを調べる用) */
    lowestByBone: () => {
      vrm.scene.updateMatrixWorld(true);
      contact.lowestY();
      const out: Record<string, number> = {};
      const v = new THREE.Vector3();
      for (const g of contact.groups) {
        g.mesh.skeleton.update();
        for (const i of g.all) {
          g.mesh.getVertexPosition(i, v).applyMatrix4(g.mesh.matrixWorld);
          const k = (g as any).bone.name;
          out[k] = Math.min(out[k] ?? 9, v.y);
        }
      }
      return out;
    },
    /** 体の点を選ぶ(① 選ぶ点) */
    pick(bone: string, normal: THREE.Vector3, offset = 0.06, t = 0) {
      vrm.scene.updateMatrixWorld(true);
      const node = vrm.humanoid.getNormalizedBoneNode(bone);
      const point = node.getWorldPosition(new THREE.Vector3());
      // t: 骨の根元(0)から、先の骨(子)へ向かう割合。すね・腕の中ほどの点を選ぶのに使う
      const next = NEXT_BONE[bone.replace(/^(left|right)/, "")];
      const side = bone.match(/^(left|right)/)?.[1] ?? "";
      const child = next && vrm.humanoid.getNormalizedBoneNode(side + next);
      if (t > 0 && child) {
        point.lerp(child.getWorldPosition(new THREE.Vector3()), t);
      }
      point.addScaledVector(normal, offset);
      return ik.setBodyFrom(vrm, "body", { bone, point, normal });
    },
    /** 床の (x, z) を指定する(② 置く) */
    placeOnFloor(x: number, z: number, part = "pick") {
      ik.setTarget(
        vrm,
        "body",
        new THREE.Vector3(x, 0, z),
        new THREE.Vector3(0, 1, 0),
        { part },
      );
      ik.beginFollow(vrm, "body");
      ik.endFollow(vrm, "body");
    },
    /**
     * 手・足の目標を、体の表面の点に置く(キャンバスをクリックするのと同じ流れ)。
     * 置いたあと、IK が落ち着くまで回す。
     */
    async touch(
      chain: string,
      point: THREE.Vector3,
      normal: THREE.Vector3,
      frames = 80,
      extra: Record<string, unknown> = {}, // setTarget の extra(部位 part など)
    ) {
      const had = ik.getTarget(vrm, chain);
      ik.setTarget(vrm, chain, point, normal, extra);
      if (!had) ik.applyPending(vrm, chain);
      ik.preferArm(vrm, chain);
      ik.beginFollow(vrm, chain);
      ik.endFollow(vrm, chain);
      // 置いたあとの「面に寄せる仕上げ」は、setTimeout で少しずつ進む(アプリでは表示のフレームの合間に動く)
      for (let i = 0; i < 16; i++) {
        await new Promise((r) => setTimeout(r, 0));
        this.run(2);
      }
      this.run(frames);
    },
    /** いまの目標の点と面の向き。体の部位に付いた目標は、体が動けば一緒に動くので、置いた位置とは限らない */
    currentTarget(chain: string) {
      const e = ik._chains(vrm)?.[chain];
      return e
        ? {
          point: e.target.clone() as THREE.Vector3,
          normal: (e.normal ?? new THREE.Vector3(0, 1, 0))
            .clone() as THREE.Vector3,
        }
        : null;
    },
    /** 手(や足)の接触点と、目標点との距離(m) */
    reachError(chain: string, target: THREE.Vector3, part = "center") {
      vrm.scene.updateMatrixWorld(true);
      return getEndPoint(vrm, chain, part)!.position.distanceTo(target);
    },
    /**
     * 手(のひら側)のメッシュの点と、目標点・面の関係。
     * dist: 目標にいちばん近い手の点までの距離(m)。depth: 目標の面(法線 normal)より奥に入り込んでいる手の点の、いちばん深い量(m)
     */
    handContact(
      chain: string,
      target: THREE.Vector3,
      normal: THREE.Vector3,
      part = "center",
    ) {
      vrm.scene.updateMatrixWorld(true);
      const pts = collectHandPoints(vrm, chain, part) as Float32Array;
      const node = vrm.humanoid.getNormalizedBoneNode(
        (IK_CHAINS as any)[chain].end,
      );
      const p = new THREE.Vector3();
      let dist = Infinity, depth = 0;
      for (let i = 0; i < pts.length; i += 3) {
        p.set(pts[i], pts[i + 1], pts[i + 2]).applyMatrix4(node.matrixWorld);
        dist = Math.min(dist, p.distanceTo(target));
        depth = Math.max(depth, -p.clone().sub(target).dot(normal));
      }
      return { dist, depth };
    },
    /**
     * 触れる部位(手のひら・手の甲・肘・前腕・指、足裏・膝・すね)と目標の距離(m)。
     * 部位のメッシュの点があれば、いちばん近い点まで。足裏・かかと・つま先は、接触点まで。
     */
    partContact(
      chain: string,
      target: THREE.Vector3,
      normal: THREE.Vector3,
      part: string,
    ) {
      const spec = (IK_CHAINS as any)[chain];
      const def = (spec.foot ? FOOT_PARTS : HAND_PARTS) as Record<string, any>;
      vrm.scene.updateMatrixWorld(true);
      const limb = def[part]?.node;
      if (!spec.foot && part === "fingers") {
        // 指先は、人差し指の先の関節から、指の腹の厚み(約 1 cm)を引いた距離で見る
        const tip = vrm.humanoid.getNormalizedBoneNode(
          `${spec.side}IndexDistal`,
        )!.getWorldPosition(new THREE.Vector3());
        return {
          dist: Math.max(0, tip.distanceTo(target) - 0.01),
          depth: 0,
        };
      }
      if (spec.foot && !limb) {
        return {
          dist: getEndPoint(vrm, chain, part)!.position.distanceTo(target),
          depth: 0,
        };
      }
      const pts = collectHandPoints(vrm, chain, part) as Float32Array | null;
      if (!pts) return { dist: Infinity, depth: 0 };
      const node = vrm.humanoid.getNormalizedBoneNode(
        limb ? `${spec.side}${limb}` : spec.end,
      );
      const p = new THREE.Vector3();
      let dist = Infinity, depth = 0;
      for (let i = 0; i < pts.length; i += 3) {
        p.set(pts[i], pts[i + 1], pts[i + 2]).applyMatrix4(node.matrixWorld);
        dist = Math.min(dist, p.distanceTo(target));
        depth = Math.max(depth, -p.clone().sub(target).dot(normal));
      }
      return { dist, depth };
    },
    /**
     * 腕(上腕と前腕の骨に沿った太さ)が、体に入り込んでいるいちばん深い量(m)。入り込んでいなければ 0。
     * 手のひらは触れる相手に付くので数えない。肩のつけ根(上腕の最初の 30%)と、自分の腕・肩の判定も数えない。
     */
    penetration(chain: string) {
      vrm.scene.updateMatrixWorld(true);
      const side = chain.startsWith("left") ? "left" : "right";
      const segs = armSegments(vrm, chain) as [
        THREE.Vector3,
        THREE.Vector3,
        number,
      ][];
      const shapes = callbacks.getBodySurface() as any[];
      const dir = new THREE.Vector3();
      const m = new THREE.Matrix4();
      const p = new THREE.Vector3();
      let deepest = 0;
      segs.slice(0, 2).forEach(([a, b, r], si) => {
        for (let i = 0; i <= 8; i++) {
          const t = i / 8;
          if (si === 0 && t < 0.3) continue;
          p.copy(a).lerp(b, t);
          for (const s of shapes) {
            if (!s.node || !s.offset || !s.name) continue;
            if (
              new RegExp(`^${side}(Shoulder|UpperArm|LowerArm|Hand)$`).test(
                s.name,
              )
            ) continue;
            m.multiplyMatrices(s.node.matrixWorld, s.offset);
            const d = s.shape.calculateCollision(m, p, r * ARM_TUBE, dir);
            if (d < 0) deepest = Math.max(deepest, -d);
          }
        }
      });
      return deepest;
    },
    /**
     * 体の部位の表面の点を返す。部位(ボーン)に付いた頂点のうち、方向 dir にいちばん出ているもの。
     * from〜to: 骨の根元から先までの割合の範囲(膝だけ、など)。点の向きは dir(外向き)。
     * band: 骨の中心から横(x)に、これ(m)以内の頂点だけを使う(胸の中央など、端の飾りや肩を除く)。
     */
    surfacePoint(
      bone: string,
      dir: THREE.Vector3,
      from = 0,
      to = 1,
      band = Infinity,
    ) {
      vrm.scene.updateMatrixWorld(true);
      contact.lowestY();
      const raw = vrm.humanoid.getRawBoneNode(bone);
      const nb = vrm.humanoid.getNormalizedBoneNode(bone);
      const upperChest = bone === "chest"
        ? vrm.humanoid.getRawBoneNode("upperChest")
        : null;
      const base = bone.replace(/^(left|right)/, "");
      const child = CHILD_BONE[base.charAt(0).toUpperCase() + base.slice(1)];
      const side = bone.match(/^(left|right)/)?.[1] ?? "";
      const a = nb.getWorldPosition(new THREE.Vector3());
      const b = child
        ? vrm.humanoid.getNormalizedBoneNode(
          side ? side + child : child.charAt(0).toLowerCase() + child.slice(1),
        )?.getWorldPosition(
          new THREE.Vector3(),
        )
        : null;
      const axis = b ? b.clone().sub(a) : null;
      const len2 = axis ? axis.lengthSq() : 0;
      let best: THREE.Vector3 | null = null;
      let bestScore = -Infinity;
      const v = new THREE.Vector3();
      for (const g of contact.groups as any[]) {
        // 胸は、上胸のボーンを持つモデルでは、体の前の面が上胸についていることがある(胸〜首の範囲に入る頂点は、どちらでも使う)
        if (g.bone !== raw && !(bone === "chest" && g.bone === upperChest)) {
          continue;
        }
        g.mesh.skeleton.update();
        for (const i of g.all) {
          g.mesh.getVertexPosition(i, v).applyMatrix4(g.mesh.matrixWorld);
          if (axis && len2 > 0 && (side || from > 0 || to < 1)) {
            const t = v.clone().sub(a).dot(axis) / len2;
            if (t < from || t > to) continue;
          }
          if (Math.abs(v.x - a.x) > band) continue;
          const score = v.dot(dir);
          if (score > bestScore) {
            bestScore = score;
            best = v.clone();
          }
        }
      }
      return best;
    },
    /** 触れている点のワールド座標 */
    contactPoint: (part = "pick") => {
      vrm.scene.updateMatrixWorld(true);
      return getEndPoint(vrm, "body", part)!.position;
    },
  };
}
