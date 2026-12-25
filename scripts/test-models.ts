#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
/**
 * test-models.ts
 *
 * IK のテスト(tests/*_test.ts)を、モデルごとに別のプロセスで並列に走らせる。
 * テストは、1 つのプロセスの中ではモデルを順番に処理するので、
 * モデルごとにプロセスを分けると、CPU のコア数だけ速くなる(結果は変わらない)。
 *
 * 使い方:
 *   deno run -A scripts/test-models.ts [テスト名...] [-j 並列数] [-m モデル番号,...] [-o ログのフォルダ]
 *
 * 例:
 *   deno run -A scripts/test-models.ts hand_touch floor_contact -j 4
 *   deno run -A scripts/test-models.ts multi_touch -j 8 -m 0,1,2
 *   CASE=腕組み deno run -A scripts/test-models.ts multi_touch   (環境変数 CASE, SIDES, BONE などはそのままテストへ渡る)
 *
 * テスト名: hand_touch, limb_touch, multi_touch, floor_contact など(省略すると全部)。
 * ログは「ログのフォルダ(既定 logs)/<テスト名>_<モデル番号>.log」に出る。終わると、失敗したステップの一覧を表示する。
 */

const ROOT = new URL("../", import.meta.url);

type Job = { test: string; model: number };

function parseArgs(args: string[]) {
  const tests: string[] = [];
  let jobs = Math.max(1, (navigator.hardwareConcurrency ?? 2) - 1);
  let models: number[] | null = null;
  let out = "logs";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-j") jobs = Math.max(1, Number(args[++i]));
    else if (a === "-m") models = args[++i].split(",").map(Number);
    else if (a === "-o") out = args[++i];
    else tests.push(a.replace(/^tests\//, "").replace(/_test\.ts$/, ""));
  }
  return { tests, jobs, models, out };
}

function modelCount(): number {
  return [...Deno.readDirSync(new URL("src/vrm/", ROOT))]
    .filter((e) => e.name.endsWith(".min.vrm")).length;
}

function allTests(): string[] {
  return [...Deno.readDirSync(new URL("tests/", ROOT))]
    .map((e) => e.name.match(/^(.+)_test\.ts$/)?.[1])
    .filter((n): n is string => !!n)
    .sort();
}

async function run(job: Job, out: string) {
  const log = `${out}/${job.test}_${job.model}.log`;
  const started = Date.now();
  const cmd = new Deno.Command(Deno.execPath(), {
    args: [
      "test",
      "-c",
      "deno.json",
      "--allow-read",
      "--allow-env",
      "--no-lock",
      "--no-check",
      `tests/${job.test}_test.ts`,
    ],
    cwd: ROOT,
    env: { MODEL: String(job.model), NO_COLOR: "1" }, // 色なしで出す(ログを grep しやすい)
    stdout: "piped",
    stderr: "piped",
  });
  const r = await cmd.output();
  const dec = new TextDecoder();
  const text = dec.decode(r.stdout) + dec.decode(r.stderr);
  await Deno.writeTextFile(log, text);
  const sec = ((Date.now() - started) / 1000).toFixed(0);
  console.log(
    `${
      r.success ? "ok    " : "FAILED"
    } ${job.test} model ${job.model} (${sec}s) → ${log}`,
  );
  return { job, success: r.success, text };
}

const { tests, jobs, models, out } = parseArgs(Deno.args);
const names = tests.length ? tests : allTests();
const ids = models ?? Array.from({ length: modelCount() }, (_, i) => i);
await Deno.mkdir(out, { recursive: true });

const queue: Job[] = names.flatMap((test) =>
  ids.map((model) => ({ test, model }))
);
console.log(
  `${queue.length} 件(テスト ${names.join(", ")} × モデル ${
    ids.join(",")
  })を ${jobs} 並列で実行`,
);
const results: Awaited<ReturnType<typeof run>>[] = [];
await Promise.all(
  Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      results.push(await run(job, out));
    }
  }),
);

const failed = results.filter((r) => !r.success);
console.log(`\n${results.length - failed.length}/${results.length} 件が成功`);
for (
  const r of failed.sort((a, b) =>
    a.job.test.localeCompare(b.job.test) || a.job.model - b.job.model
  )
) {
  console.log(`\n## ${r.job.test} model ${r.job.model}`);
  const lines = r.text.split("\n");
  for (const line of lines) {
    if (/\.\.\. FAILED/.test(line) && /^\s+\S/.test(line)) {
      console.log(line.trim());
    } else if (/^error: /.test(line)) console.log(`  ${line.trim()}`);
  }
}
Deno.exit(failed.length ? 1 : 0);
