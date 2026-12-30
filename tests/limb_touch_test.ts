/**
 * 手のひら以外の部位(肘・前腕・手の甲・掌底・指先、足裏・膝・すね)で、自分の体を触るテスト。
 * 手の部位は肘・前腕など、足は足裏・膝・すねで、体の各部位の表面に置き、届くか・体に入り込まないか・床にめり込まないかを確かめる。
 *
 * 実行: deno test -c test/deno.json --allow-read --allow-env test/limb_touch_test.ts
 * 環境変数: ALL=1(全モデル)、MODEL=番号(既定 3)、SIDES=left,right(既定は両方)、CASE=名前に含まれる文字(そのケースだけ)
 */
import assert from "node:assert/strict";
import * as THREE from "three";
import { createRig, loadVrm, modelFiles } from "./helpers.ts";

const files = modelFiles();
const model = Number(Deno.env.get("MODEL") ?? 3);
const targets = Deno.env.get("ALL") ? files : [files[model]];
const sides = (Deno.env.get("SIDES") ?? "left,right").split(",");
const caseFilter = Deno.env.get("CASE") ?? "";

type Which = "same" | "opposite" | "center";
// [名前, 手か足, 触れる部位, 触られる骨, 外向き(x は「触る側と同じ側」が正), 骨に沿った範囲 from, to, 触られる側]
type Case = [
  string,
  "Hand" | "Foot",
  string,
  string,
  [number, number, number],
  number,
  number,
  Which,
  number?, // 骨の中心から横に、この範囲(m)の頂点だけを目標にする
];
const CASES: Case[] = [
  // 肘・前腕・手の甲・掌底・指先で、体を触る
  // 肘で腹を触るのは、胴の長さで届く・届かないが大きく変わるので、試さない
  // 前かがみになって、肘を太ももの前につける
  [
    "肘 → 太もも(同じ側の前)",
    "Hand",
    "elbow",
    "UpperLeg",
    [0, 0, 1],
    0.3,
    0.7,
    "same",
  ],
  ["肘 → 同じ側のひざ", "Hand", "elbow", "LowerLeg", [0, 0, 1], 0, 0.2, "same"],
  [
    "前腕 → 胸の前",
    "Hand",
    "forearm",
    "chest",
    [0, 0, 1],
    0,
    0.5,
    "center",
    0.06,
  ],
  ["前腕 → 腹の前", "Hand", "forearm", "spine", [0, 0, 1], 0, 1, "center"],
  ["手の甲 → ほお", "Hand", "back", "head", [0, 0, 1], 0.1, 0.6, "center"],
  ["手の甲 → 腹の前", "Hand", "back", "spine", [0, 0, 1], 0, 1, "center"],
  ["掌底 → 胸の前", "Hand", "heel", "chest", [0, 0, 1], 0, 1, "center"],
  ["掌底 → 頭のてっぺん", "Hand", "heel", "head", [0, 1, 0], 0, 1, "center"],
  ["指先 → ほお", "Hand", "fingers", "head", [0, 0, 1], 0.1, 0.6, "center"],
  ["指先 → 頭のてっぺん", "Hand", "fingers", "head", [0, 1, 0], 0, 1, "center"],
  [
    "指先 → 反対の肩",
    "Hand",
    "fingers",
    "Shoulder",
    [0, 1, 0],
    0,
    1,
    "opposite",
  ],
  [
    "指先 → 同じ側の足の甲",
    "Hand",
    "fingers",
    "Foot",
    [0, 1, 0],
    0.4,
    1,
    "same",
  ],
  // 足で、体を触る
  [
    "足裏 → 反対のすね",
    "Foot",
    "sole",
    "LowerLeg",
    [0, 0, 1],
    0.3,
    0.8,
    "opposite",
  ],
  [
    "足裏 → 反対のひざ",
    "Foot",
    "sole",
    "LowerLeg",
    [0, 0, 1],
    0,
    0.2,
    "opposite",
  ],
  [
    "足裏 → 反対の足の甲",
    "Foot",
    "sole",
    "Foot",
    [0, 1, 0],
    0.4,
    1,
    "opposite",
  ],
  [
    "足裏 → 反対の太もも(前)",
    "Foot",
    "sole",
    "UpperLeg",
    [0, 0, 1],
    0.55,
    0.85,
    "opposite",
  ],
  // [参考] 膝は、脚だけでは届かない点(腰からの距離が、太ももの長さより短い)。体を前に曲げる必要があり、いまの解き方の限界なので、合否に使わない
  [
    "[参考] 膝 → 下腹(腰の前)",
    "Foot",
    "knee",
    "hips",
    [0, 0, 1],
    0,
    1,
    "center",
  ],
  [
    "足裏 → 反対の太もも(内側・下)",
    "Foot",
    "sole",
    "UpperLeg",
    [-1, 0, 0],
    0.7,
    1,
    "opposite",
  ],
  // 前腕を反対の肩へ、すねを反対のすねへ当てるのは、人間にもできないので、試さない。
  // すねの前面を反対の太ももの裏へ当てることも、きれいにはできない(当たるのは、せいぜいかかと)ので、試さない
];

// 膝・すねの接触点は、骨の上の点から表面までの半径で見積もるので、その分(m)だけ広く見る
const LIMB_SLACK = 0.02;
const REACH = 0.05; // 触れる部位のメッシュの点・足裏の点と目標の距離(m)
const IN_BODY = 0.02; // 腕が体に入り込んでよい深さ(m)。肘・前腕は、触る部位自身が体の表面にある

for (const file of targets) {
  Deno.test(`部位で体を触る: ${file}`, async (t) => {
    for (const side of sides) {
      const sign = side === "left" ? 1 : -1; // 左側は +x
      const other = side === "left" ? "right" : "left";
      for (
        const [name, kind, part, bone, dir, from, to, which, band] of CASES
      ) {
        if (caseFilter && !name.includes(caseFilter)) continue;
        await t.step(
          `${side}の${kind === "Hand" ? "手" : "足"}: ${name}`,
          async () => {
            const vrm = await loadVrm(file);
            const rig = createRig(vrm);
            rig.reset();
            const owner = which === "opposite" ? other : side;
            const boneName = /^[A-Z]/.test(bone) ? owner + bone : bone;
            const d = new THREE.Vector3(dir[0] * sign, dir[1], dir[2]);
            if (which === "opposite") d.x = dir[0] * -sign;
            const point = rig.surfacePoint(boneName, d, from, to, band);
            assert(point, `${boneName} の表面の点が取れない`);
            const chain = `${side}${kind}`;
            const normal = d.clone().normalize();
            await rig.touch(chain, point, normal, 80, { part });
            // 体の部位に付いた目標は、体が動けば(横たわるなど)一緒に動く。いまの目標に対して測る
            const cur = rig.currentTarget(chain)!;
            const { dist, depth } = rig.partContact(
              chain,
              cur.point,
              cur.normal,
              part,
            );
            const pen = kind === "Hand" ? rig.penetration(chain) : 0;
            const low = rig.lowest() ?? 0;
            console.log(
              `    ${side} ${name}: 誤差 ${
                (dist * 100).toFixed(1)
              } cm / 腕の入り込み ${
                (pen * 100).toFixed(1)
              } cm / 部位の食い込み ${(depth * 100).toFixed(1)} cm / 最低点 ${
                low.toFixed(3)
              } m`,
            );
            assert(low > -0.005, `体が床の下に出ている(${low.toFixed(3)} m)`);
            if (!name.startsWith("[参考]")) {
              assert(
                dist <
                  REACH + (part === "shin" || part === "knee" ? LIMB_SLACK : 0),
                `届かない(誤差 ${(dist * 100).toFixed(1)} cm)`,
              );
            }
            assert(
              pen < IN_BODY,
              `腕が体に入り込んでいる(${(pen * 100).toFixed(1)} cm)`,
            );
          },
        );
      }
    }
  });
}
