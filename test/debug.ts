// 使い方: deno run -c deno.json --allow-read --allow-env debug.ts <モデル番号>
import * as THREE from "three";
import { createRig, loadVrm, modelFiles } from "./helpers.ts";
const file = modelFiles()[Number(Deno.args[0] ?? 3)];
const picks: [string, number[], number][] = [
  ["hips", [0, 0, -1], 0],
  ["chest", [0, 0, -1], 0],
  ["leftUpperLeg", [0, 0, 1], 0.3],
  ["leftLowerLeg", [0, 0, 1], 0.6],
  ["rightLowerLeg", [0, 0, 1], 0.6],
  ["leftLowerArm", [0, -1, 0], 0.5],
  ["head", [1, 0, 0], 0],
  ["leftUpperArm", [0, 0, -1], 0.5],
];
for (
  const [bone, n, t] of picks.filter((p) =>
    !Deno.args[1] || p[0] === Deno.args[1]
  )
) {
  for (const z of [0.3]) {
    const vrm = await loadVrm(file);
    const rig = createRig(vrm);
    rig.reset();
    const t0 = performance.now();
    rig.pick(
      bone,
      new THREE.Vector3(...(n as [number, number, number])),
      0.06,
      t,
    );
    rig.placeOnFloor(0.1, z);
    rig.run(80);
    const p = rig.contactPoint();
    console.log(
      file.slice(0, 6),
      bone.padEnd(14),
      "z",
      z,
      "y",
      p.y.toFixed(3),
      "xzErr",
      Math.hypot(p.x - 0.1, p.z - z).toFixed(2),
      "lift",
      rig.lift().toFixed(3),
      "low",
      (rig.lowest() ?? 0).toFixed(3),
      Math.round(performance.now() - t0) + "ms",
    );
  }
}

if (Deno.args[1]) {
  const [bone, n, t] = picks.find((p) => p[0] === Deno.args[1])!;
  const vrm2 = await loadVrm(file);
  const rig2 = createRig(vrm2);
  rig2.reset();
  rig2.pick(
    bone,
    new THREE.Vector3(...(n as [number, number, number])),
    0.06,
    t,
  );
  rig2.placeOnFloor(0.1, 0.3);
  rig2.run(80);
  const low = rig2.lowestByBone();
  console.log(
    "lift",
    rig2.lift().toFixed(3),
    Object.entries(low).sort((a, b) => a[1] - b[1]).slice(0, 8).map(([k, v]) =>
      k + ":" + v.toFixed(3)
    ).join(" "),
  );
}
