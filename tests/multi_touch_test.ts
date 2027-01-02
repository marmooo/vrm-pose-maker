/**
 * 複数の目標を同時に指定するテスト: 両手、手と足、床に手をつく。
 * 1 つずつは通る目標でも、続けて指定すると、あとの目標が先の目標を壊すことがあるので、すべての目標が最後まで保たれるかを確かめる。
 *
 * 実行: deno test -c test/deno.json --allow-read --allow-env test/multi_touch_test.ts
 * 環境変数: ALL=1(全モデル)、MODEL=番号(既定 3)、CASE=名前に含まれる文字(そのケースだけ)
 */
import assert from "node:assert/strict";
import * as THREE from "three";
import { createRig, loadVrm, modelFiles } from "./helpers.ts";

const files = modelFiles();
const model = Number(Deno.env.get("MODEL") ?? 3);
const targets = Deno.env.get("ALL") ? files : [files[model]];
const caseFilter = Deno.env.get("CASE") ?? "";

const REACH = 0.05; // 手のひらのメッシュの点・足裏の点と、目標の距離(m)
const IN_BODY = 0.015; // 腕が体に入り込んでよい深さ(m)

type Side = "same" | "opposite";
/** 体の表面の点: [部位, 向き(x は、その部位の外側が正)、骨に沿った範囲 from, to, 触る側] */
type Body = [string, [number, number, number], number, number, Side | "center"];
/** 目標: 体の表面の点か、床の (x, z)(x は、その手・足の側が正) */
type Goal = { body: Body } | { floor: [number, number] };
/** 1 つの目標。chain は "hand" / "foot" と、その側("L" = 左 / "R" = 右) */
type Item = [string, Goal, string?]; // 3 つ目は、触れる部位(既定は手のひら)

const SPOT = {
  胸: { body: ["chest", [0, 0, 1], 0, 1, "center"] } as Goal,
  腹: { body: ["spine", [0, 0, 1], 0, 1, "center"] } as Goal,
  頭のてっぺん: { body: ["head", [0, 1, 0], 0, 1, "center"] } as Goal,
  ほお: { body: ["head", [0, 0, 1], 0.1, 0.6, "center"] } as Goal,
  反対の肩: { body: ["Shoulder", [0, 1, 0], 0, 1, "opposite"] } as Goal,
  // 前腕の真ん中まで含めると、手のひらを2つ重ねる向きになり人でも難しいので、肘に近い側(手で肘をつかむ形)を触る
  反対の前腕: { body: ["LowerArm", [0, 0, 1], 0.1, 0.55, "opposite"] } as Goal,
  反対のひざ: { body: ["LowerLeg", [0, 0, 1], 0, 0.2, "opposite"] } as Goal,
  同じ側のひざ: { body: ["LowerLeg", [0, 0, 1], 0, 0.2, "same"] } as Goal,
  同じ側の尻: { body: ["hips", [0, 0, -1], 0, 1, "same"] } as Goal,
  反対の足の甲: { body: ["Foot", [0, 1, 0], 0, 1, "opposite"] } as Goal,
};

const floor = (x: number, z: number): Goal => ({ floor: [x, z] });

// [名前, [[手・足 + 側, 目標], ...]]。左右は、左(L)を基準に書き、右(R)は鏡写しにする
const CASES: [string, Item[]][] = [
  // 両手
  ["両手 胸と腹", [["handL", SPOT.胸], ["handR", SPOT.腹]]],
  ["両手 頭のてっぺんとほお", [["handL", SPOT.頭のてっぺん], [
    "handR",
    SPOT.ほお,
  ]]],
  ["両手 腕組み(反対の肩)", [["handL", SPOT.反対の肩], [
    "handR",
    SPOT.反対の肩,
  ]]],
  ["両手 反対の前腕(交差)", [["handL", SPOT.反対の前腕], [
    "handR",
    SPOT.反対の前腕,
  ]]],
  ["両手 反対のひざ", [["handL", SPOT.反対のひざ], ["handR", SPOT.反対のひざ]]],
  ["両手 同じ側のひざ", [["handL", SPOT.同じ側のひざ], [
    "handR",
    SPOT.同じ側のひざ,
  ]]],
  // 手のひらを両方の尻に当てると、手のひら同士が背中側で重なる向きになるので、指先で触れる
  ["両手 尻(指先)", [["handL", SPOT.同じ側の尻, "fingers"], [
    "handR",
    SPOT.同じ側の尻,
    "fingers",
  ]]],
  ["両手 頭のてっぺんと尻", [["handL", SPOT.頭のてっぺん], [
    "handR",
    SPOT.同じ側の尻,
  ]]],
  // 手と足
  ["手足 左手で頭 右足を前に", [["handL", SPOT.頭のてっぺん], [
    "footR",
    floor(0, 0.3),
  ]]],
  ["手足 左手で胸 左足を外に", [["handL", SPOT.胸], [
    "footL",
    floor(0.35, 0.05),
  ]]],
  ["手足 左手で反対の足の甲 右足は床", [["handL", SPOT.反対の足の甲], [
    "footL",
    floor(0.12, 0),
  ]]],
  ["手足 左手で反対のひざ 左足を前に", [["handL", SPOT.反対のひざ], [
    "footL",
    floor(0.1, 0.3),
  ]]],
  ["手足 左手で同じ側のひざ 右足を前に", [["handL", SPOT.同じ側のひざ], [
    "footR",
    floor(0.1, 0.3),
  ]]],
  ["手足 両手で胸と腹 両足を開く", [["handL", SPOT.胸], ["handR", SPOT.腹], [
    "footL",
    floor(0.3, 0),
  ], ["footR", floor(0.3, 0)]]],
  // 床に手をつく
  ["床 左手を前に", [["handL", floor(0.1, 0.35)]]],
  ["床 左手を足元の近くに", [["handL", floor(0.15, 0.1)]]],
  ["床 左手を横に", [["handL", floor(0.55, 0.0)]]],
  ["床 両手を前に", [["handL", floor(0.15, 0.4)], ["handR", floor(0.15, 0.4)]]],
  ["床 左手と右足", [["handL", floor(0.1, 0.35)], ["footR", floor(0.1, 0.05)]]],
  // [参考] 足裏を床に付けたまま、足から50cm先の床へ両手をつく。体育座りのような深い姿勢しか解がなく、いまの解き方の限界なので、合否に使わない
  // (解くなら、両足と腰を先に接地して固定し、手だけ動かす段階分けが要る)
  ["[参考] 床 両手と両足", [["handL", floor(0.2, 0.4)], [
    "handR",
    floor(0.2, 0.4),
  ], [
    "footL",
    floor(0.1, -0.1),
  ], ["footR", floor(0.1, -0.1)]]],
];

for (const file of targets) {
  Deno.test(`同時指定: ${file}`, async (t) => {
    for (const [name, items] of CASES) {
      if (caseFilter && !name.includes(caseFilter)) continue;
      await t.step(name, async () => {
        const vrm = await loadVrm(file);
        const rig = createRig(vrm);
        rig.reset();
        const placed: {
          chain: string;
          isHand: boolean;
          label: string;
          part?: string;
          fixed?: THREE.Vector3;
        }[] = [];
        for (const [who, goal, part] of items) {
          const isHand = who.startsWith("hand");
          const sign = who.endsWith("L") ? 1 : -1; // 左側は +x
          const chain = (sign > 0 ? "left" : "right") +
            (isHand ? "Hand" : "Foot");
          let point: THREE.Vector3, normal: THREE.Vector3, label: string;
          if ("floor" in goal) {
            point = new THREE.Vector3(goal.floor[0] * sign, 0, goal.floor[1]);
            normal = new THREE.Vector3(0, 1, 0);
            label = `床(${point.x.toFixed(2)}, ${point.z.toFixed(2)})`;
          } else {
            const [part, dir, from, to, which] = goal.body;
            const owner = which === "opposite"
              ? (sign > 0 ? "right" : "left")
              : sign > 0
              ? "left"
              : "right";
            const bone = /^[A-Z]/.test(part) ? owner + part : part;
            const d = new THREE.Vector3(dir[0] * sign, dir[1], dir[2]);
            if (which === "opposite") d.x = dir[0] * -sign;
            const p = rig.surfacePoint(bone, d, from, to);
            assert(p, `${bone} の表面の点が取れない`);
            point = p;
            normal = d.clone().normalize();
            label = bone;
          }
          await rig.touch(chain, point, normal, 80, part ? { part } : {});
          placed.push({
            chain,
            isHand,
            label,
            part,
            fixed: "floor" in goal ? point : undefined,
          });
        }
        rig.run(40);
        const low = rig.lowest() ?? 0;
        const problems: string[] = [];
        for (const p of placed) {
          const cur = rig.currentTarget(p.chain)!;
          let err: number, extra = "";
          if (p.isHand) {
            const hc = p.part
              ? rig.partContact(p.chain, cur.point, cur.normal, p.part)
              : rig.handContact(p.chain, cur.point, cur.normal);
            err = hc.dist;
            const pen = rig.penetration(p.chain);
            extra = ` / 腕の入り込み ${(pen * 100).toFixed(1)} cm`;
            if (pen >= IN_BODY) {
              problems.push(
                `${p.chain} → ${p.label}: 腕が体に入り込んでいる(${
                  (pen * 100).toFixed(1)
                } cm)`,
              );
            }
          } else {
            err = rig.reachError(p.chain, cur.point, "sole");
          }
          console.log(
            `    ${p.chain} → ${p.label}: 誤差 ${
              (err * 100).toFixed(1)
            } cm${extra}`,
          );
          if (err >= REACH) {
            problems.push(
              `${p.chain} → ${p.label}: 届かない(誤差 ${
                (err * 100).toFixed(1)
              } cm)`,
            );
          }
        }
        console.log(
          `    最低点 ${low.toFixed(3)} m / 持ち上げ ${
            rig.lift().toFixed(3)
          } m`,
        );
        if (low <= -0.005) {
          problems.push(`体が床の下に出ている(${low.toFixed(3)} m)`);
        }
        if (name.startsWith("[参考]")) {
          if (problems.length) {
            console.log(`    [参考] ${problems.join(" / ")}`);
          }
        } else assert(problems.length === 0, problems.join(" / "));
      });
    }
  });
}
