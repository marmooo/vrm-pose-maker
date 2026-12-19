/**
 * helpers.ts - ブラウザなしで、VRM を読み込み、IK と床合わせ(接地)を動かすための最小の組み立て
 *
 * 画面・GPU・DOM は使わない。アプリ(scene.js)の毎フレームの順序
 * 「IK → 姿勢の反映 → 接地」を、そのまま再現する。
 */
import * as THREE from "three";
import { VRMLoaderPlugin, VRMUtils } from "@pixiv/three-vrm";
import { createGLTFLoader } from "../src/js/gltf-loader.js";
import { getEndPoint, IkManager } from "../src/js/ik.js";
import { GroundContact } from "../src/js/ground-contact.js";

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

export async function loadVrm(file: string) {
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

/** 骨 → その先の骨(中ほどの点を選ぶため) */
const NEXT_BONE: Record<string, string> = {
  UpperLeg: "LowerLeg",
  LowerLeg: "Foot",
  UpperArm: "LowerArm",
  LowerArm: "Hand",
};

/** IK と接地だけを持つ、小さな実行環境 */
export function createRig(vrm: any, { ground = true } = {}) {
  const contact = new GroundContact(vrm);
  const callbacks = {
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
  const origin = {
    p: vrm.scene.position.clone(),
    q: vrm.scene.quaternion.clone(),
  };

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
    /** 触れている点のワールド座標 */
    contactPoint: (part = "pick") => {
      vrm.scene.updateMatrixWorld(true);
      return getEndPoint(vrm, "body", part)!.position;
    },
  };
}
