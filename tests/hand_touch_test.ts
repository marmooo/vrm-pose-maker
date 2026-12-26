/**
 * 手で自分の体を触るテスト(一人称の手の IK)。
 * 手のひらの中心を、体の各部位の表面に置き、届くか・体に入り込まないか・床にめり込まないかを確かめる。
 *
 * 実行: deno test -c test/deno.json --allow-read --allow-env test/hand_touch_test.ts
 * 環境変数: ALL=1(全モデル)、MODEL=番号(既定 3)、HANDS=left,right(既定は両方)
 */
import assert from "node:assert/strict";
import * as THREE from "three";
import { createRig, loadVrm, modelFiles } from "./helpers.ts";

const files = modelFiles();
const model = Number(Deno.env.get("MODEL") ?? 3);
const targets = Deno.env.get("ALL") ? files : [files[model]];
const spotFilter = Deno.env.get("SPOT") ?? ""; // 名前に含まれる部位だけ試す
const hands = (Deno.env.get("HANDS") ?? "left,right").split(",");

// [名前, 部位, 向き(外向き。x は「手と同じ側」が正)、骨に沿った範囲 from, to, 触る側(same=手と同じ側 / opposite=反対側 / center)]
type Spot = [
  string,
  string,
  [number, number, number],
  number,
  number,
  "same" | "opposite" | "center",
  boolean?, // 触る相手の腕を、前に曲げた姿勢にしてから触る
];
const SPOTS: Spot[] = [
  ["胸の前", "chest", [0, 0, 1], 0, 1, "center"],
  ["腹の前", "spine", [0, 0, 1], 0, 1, "center"],
  ["頭のてっぺん", "head", [0, 1, 0], 0, 1, "center"],
  ["顔の前(ほお)", "head", [0, 0, 1], 0.1, 0.6, "center"],
  ["首の後ろ", "neck", [0, 0, -1], 0, 1, "center"],
  ["背中(下)", "spine", [0, 0, -1], 0, 1, "center"],
  ["尻(同じ側)", "hips", [0, 0, -1], 0, 1, "same"],
  ["太もも(同じ側の外)", "UpperLeg", [1, 0, 0], 0.2, 0.8, "same"],
  ["反対の肩", "Shoulder", [0, 1, 0], 0, 1, "opposite"],
  ["反対の上腕(外)", "UpperArm", [-1, 0, 0], 0.2, 0.8, "opposite", true],
  // 反対の腕が横に伸びたままだと、肘から先は体の中心から 50cm 以上離れ、人間でも体を回さないと届かない。
  // 前腕・手には、反対の腕を前に曲げた姿勢(pose)にしてから触る
  ["反対の上腕(前)", "UpperArm", [0, 0, 1], 0.2, 0.6, "opposite"],
  [
    "反対の前腕(前に曲げた腕の上)",
    "LowerArm",
    [0, 1, 0],
    0.2,
    0.8,
    "opposite",
    true,
  ],
  ["反対の手の甲(前に曲げた腕)", "Hand", [0, 1, 0], 0, 1, "opposite", true],
  ["同じ側のひざ", "LowerLeg", [0, 0, 1], 0, 0.2, "same"],
  ["反対のひざ", "LowerLeg", [0, 0, 1], 0, 0.2, "opposite"],
  ["同じ側の足の甲", "Foot", [0, 1, 0], 0, 1, "same"],
  ["反対の足の甲", "Foot", [0, 1, 0], 0, 1, "opposite"],
];

const REACH = 0.05; // 手のひらのメッシュの点と目標の距離(m)。点は間引いてあるので、1〜2 cm は残る
const IN_BODY = 0.015; // 腕が体に入り込んでよい深さ(m)

for (const file of targets) {
  Deno.test(`手で体を触る: ${file}`, async (t) => {
    for (const hand of hands) {
      const sign = hand === "left" ? 1 : -1; // 左手側は +x
      for (const [name, part, dir, from, to, which, posed] of SPOTS) {
        if (spotFilter && !name.includes(spotFilter)) continue;
        await t.step(`${hand}の手 → ${name}`, async () => {
          const vrm = await loadVrm(file);
          const rig = createRig(vrm);
          rig.reset();
          const other = hand === "left" ? "right" : "left";
          const owner = which === "opposite" ? other : hand;
          // 触る相手の腕を、前に曲げた姿勢にする(肘を体の脇、前腕を前へ。手を出す人の自然な姿勢)
          if (posed) {
            const f = vrm.meta?.metaVersion === "0" ? -1 : 1;
            const m = other === "left" ? 1 : -1; // 右腕は、左腕の鏡像
            const set = (name: string, x: number, y: number, z: number) =>
              vrm.humanoid.getNormalizedBoneNode(`${other}${name}` as never)!
                .quaternion.setFromEuler(
                  new THREE.Euler(
                    (x * Math.PI / 180) * f,
                    (y * Math.PI / 180) * m,
                    (z * Math.PI / 180) * f * m,
                    "ZYX",
                  ),
                );
            set("UpperArm", 0, -40, -75);
            set("LowerArm", 0, -80, 0);
            vrm.humanoid.update();
            vrm.scene.updateMatrixWorld(true);
          }
          const bone = /^[A-Z]/.test(part) && part !== "Hips"
            ? owner + part
            : part;
          const d = new THREE.Vector3(dir[0] * sign, dir[1], dir[2]);
          // 「手と同じ側」の x 向きは手の側に合わせる。反対側の向きは、その部位の外側(その部位の側)
          if (which === "opposite") d.x = dir[0] * -sign;
          const point = rig.surfacePoint(bone, d, from, to);
          assert(point, `${bone} の表面の点が取れない`);
          const chain = `${hand}Hand`;
          await rig.touch(chain, point, d.clone().normalize());
          // 体の部位に付いた目標は、体が動けば(横たわるなど)一緒に動く。いまの目標に対して測る
          const cur = rig.currentTarget(chain)!;
          const hc = rig.handContact(chain, cur.point, cur.normal);
          const err = hc.dist;
          const pen = rig.penetration(chain);
          const low = rig.lowest() ?? 0;
          console.log(
            `    ${hand} ${name}: 誤差 ${
              (err * 100).toFixed(1)
            } cm / 腕の入り込み ${(pen * 100).toFixed(1)} cm / 手の食い込み ${
              (hc.depth * 100).toFixed(1)
            } cm / 最低点 ${low.toFixed(3)} m`,
          );
          assert(low > -0.005, `体が床の下に出ている(${low.toFixed(3)} m)`);
          assert(
            err < REACH,
            `手が目標に届かない(誤差 ${(err * 100).toFixed(1)} cm)`,
          );
          assert(
            pen < IN_BODY,
            `腕が体に入り込んでいる(${(pen * 100).toFixed(1)} cm)`,
          );
        });
      }
    }
  });
}
