/**
 * 選ぶ点の位置(骨の根元から先までの割合)を変えて、全モデルが通るかを一覧にする。
 * 使い方: deno run -c test/deno.json --allow-read --allow-env test/sweep.ts <骨名> <割合 0〜1>
 * 例:     deno run -c test/deno.json --allow-read --allow-env test/sweep.ts leftLowerLeg 0.6
 * 各モデルは「選んだ点の高さ / 持ち上げ」(m)。通らないものには * が付く。
 */
import * as THREE from "three";
import { createRig, loadVrm, modelFiles } from "./helpers.ts";

const bone = Deno.args[0] ?? "leftLowerLeg";
const t = Number(Deno.args[1] ?? 0.6);
const n = bone.includes("Arm") ? [0, -1, 0] : [0, 0, 1];
const out: string[] = [];
let pass = 0;
for (const f of modelFiles()) {
  const vrm = await loadVrm(f);
  const rig = createRig(vrm);
  rig.reset();
  rig.pick(bone, new THREE.Vector3(n[0], n[1], n[2]), 0.06, t);
  rig.placeOnFloor(0.1, 0.3);
  rig.run(80);
  const p = rig.contactPoint();
  const lift = rig.lift();
  const ok = p.y < 0.14 && lift <= 0.05 &&
    Math.hypot(p.x - 0.1, p.z - 0.3) < 0.1;
  if (ok) pass++;
  out.push(
    `${f.slice(0, 3)}:${p.y.toFixed(2)}/${lift.toFixed(2)}${ok ? "" : "*"}`,
  );
}
console.log(`${bone} t=${t}: ${pass}/${modelFiles().length}`, out.join(" "));
