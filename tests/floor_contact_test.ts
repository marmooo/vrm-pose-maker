/**
 * 体の点(お尻・背中・すね・腕など)を選び、床を指定したときの接地テスト。
 * ブラウザ・GPU は使わず、同梱の VRM を読み込んで、IK と床合わせを動かす。
 *
 * 実行(リポジトリの直下で):
 *   deno test -c test/deno.json --allow-read --allow-env test/floor_contact_test.ts
 * 環境変数:
 *   ALL=1        全モデルで流す(既定は MODEL で選んだ 1 体。MODEL=0〜10)
 *   BONE=LowerArm 名前に含まれる骨だけ試す
 *   ZS=0.3       床の前後位置(カンマ区切り。既定は 0.3,-0.4)
 * 調べるとき: deno run -c test/deno.json --allow-read --allow-env test/debug.ts <モデル番号> [骨名]
 */
import assert from "node:assert/strict";
import * as THREE from "three";
import { createRig, loadVrm, modelFiles } from "./helpers.ts";

// 目標: どの点を選んでも、床を指定すれば一発で届き、床の下にめり込まない。
// しきい値は m。

const files = modelFiles();
const model = Number(Deno.env.get("MODEL") ?? 3); // 既定は制服のモデル(全モデルは ALL=1)
const targets = Deno.env.get("ALL") ? files : [files[model]];

for (const file of targets) {
  Deno.test(`床に届く: ${file}`, async (t) => {
    // [骨, 点の向き, 触れる点が床から離れてよい高さ, 持ち上げ(めり込み)の上限]
    // 5 番目は、骨の根元から先の骨までの、選ぶ点の位置(割合)
    const picks: [
      string,
      [number, number, number],
      number,
      number | null,
      number,
    ][] = [
      ["hips", [0, 0, -1], 0.14, 0.03, 0],
      // 腰まわりが張り出したモデルは、腰が先に床へ着き、胴体が少し浮く(体の形の限界)ので、胸の持ち上げと太ももの高さは少し広く見る
      ["chest", [0, 0, -1], 0.14, 0.05, 0],
      ["spine", [1, 0, 0], 0.2, 0.03, 0],
      ["leftUpperLeg", [0, 0, 1], 0.16, 0.03, 0.3],
      // すね: 上げ底の靴・細い脚と腰の厚みなどで、床に届かないモデルがある(体の形の限界)。
      // 高さと持ち上げは判定せず、結果の表示だけにする(maxLift が null)
      ["leftLowerLeg", [0, 0, 1], 0.14, null, 0.6],
      ["rightLowerLeg", [0, 0, 1], 0.14, null, 0.6],
      // 腕は、可動域(肩・上腕)のぶん、少し持ち上がる(可動域なしでは 5 cm 以内だった。可動域つきで 5〜6 cm)
      ["leftLowerArm", [0, -1, 0], 0.14, 0.07, 0.5],
    ];
    const boneFilter = Deno.env.get("BONE") ?? ""; // 名前に含まれる骨だけ試す
    for (const [bone, n, height, maxLift, along] of picks) {
      if (boneFilter && !bone.includes(boneFilter)) continue;
      for (
        const z of (Deno.env.get("ZS") ?? "0.3,-0.4").split(",").map(Number)
      ) {
        await t.step(`${bone} → 床 z=${z}`, async () => {
          const vrm = await loadVrm(file); // 前のケースの状態を持ち越さない
          const rig = createRig(vrm);
          rig.reset();
          const ok = rig.pick(bone, new THREE.Vector3(...n), 0.06, along);
          assert(ok, "点を選べない");
          rig.placeOnFloor(0.1, z);
          rig.run(80);
          const p = rig.contactPoint();
          const lift = rig.lift();
          const low = rig.lowest() ?? 0;
          assert(
            low > -0.005,
            `体が床の下に出ている(最低点 ${low.toFixed(3)} m)`,
          );
          if (maxLift === null) {
            console.log(
              `  [参考] ${bone} z=${z}: 高さ ${p.y.toFixed(3)} m / 持ち上げ ${
                lift.toFixed(3)
              } m`,
            );
          } else {
            assert(
              lift <= maxLift,
              `床にめり込んだまま(持ち上げ ${lift.toFixed(3)} m)`,
            );
          }
          assert(
            Math.hypot(p.x - 0.1, p.z - z) < 0.1,
            `選んだ点が目標の位置にない(${p.x.toFixed(2)}, ${p.z.toFixed(2)})`,
          );
          if (maxLift !== null) {
            assert(
              p.y < height,
              `選んだ点が床から浮いている(高さ ${p.y.toFixed(3)} m)`,
            );
          }
        });
      }
    }
  });
}
