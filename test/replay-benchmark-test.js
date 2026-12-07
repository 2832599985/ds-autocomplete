"use strict";

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const {
  DEFAULT_CORPUS_PATH,
  loadCorpus,
  runOfflineReplay,
  runLiveReplay,
  compareReports,
  parseCliArgs,
} = require("../bench/run-replay-benchmark.js");

const ROOT = path.resolve(__dirname, "..");
const RUNNER_SCRIPT = path.join(ROOT, "bench", "run-replay-benchmark.js");

const REQUIRED_CATEGORIES = [
  "anti_dup_main",
  "brace_balance",
  "auto_pair",
  "indent_align",
  "dup_import_ann",
  "scope_boundary",
  "streaming_clean",
  "semicolon_heal",
];

const ALLOWED_MODES = new Set(["auto", "smart", "never", "always"]);
const ALLOWED_ASSERTION_KEYS = new Set([
  "expectNonEmpty",
  "expectEmpty",
  "mustContain",
  "mustNotContain",
  "forbidDuplicateMain",
  "requireBalancedBraces",
  "maxLines",
]);

const cases = [];
function test(id, name, fn) {
  cases.push({ id, name, fn });
}

test("RB-01", "bench/replay-cases.json schema, coverage (>=24 cases, >=5 langs, all 8 categories), and marker integrity", async () => {
  const loaded = loadCorpus(DEFAULT_CORPUS_PATH);
  assert(loaded.cases.length >= 24, `expected >= 24 cases, got ${loaded.cases.length}`);
  assert(loaded.cases.length <= 35, `expected compact curated corpus, got ${loaded.cases.length}`);

  const ids = new Set();
  const languages = new Set();
  const categories = new Set();

  for (const entry of loaded.cases) {
    assert.strictEqual(typeof entry.id, "string", "id must be string");
    assert(entry.id.trim().length > 0, "id must be non-empty");
    assert(!ids.has(entry.id), `duplicate case id: ${entry.id}`);
    ids.add(entry.id);

    assert.strictEqual(typeof entry.category, "string", `${entry.id}: category must be string`);
    assert(REQUIRED_CATEGORIES.includes(entry.category), `${entry.id}: unexpected category ${entry.category}`);
    categories.add(entry.category);

    assert.strictEqual(typeof entry.languageId, "string", `${entry.id}: languageId must be string`);
    assert(entry.languageId.trim().length > 0, `${entry.id}: languageId must be non-empty`);
    languages.add(entry.languageId);

    assert.strictEqual(typeof entry.fileName, "string", `${entry.id}: fileName must be string`);
    assert(entry.fileName.trim().length > 0, `${entry.id}: fileName must be non-empty`);

    assert.strictEqual(typeof entry.documentText, "string", `${entry.id}: documentText must be string`);
    const firstCursor = entry.documentText.indexOf("<CURSOR>");
    assert(firstCursor >= 0, `${entry.id}: documentText must contain <CURSOR>`);
    assert.strictEqual(
      entry.documentText.indexOf("<CURSOR>", firstCursor + 8),
      -1,
      `${entry.id}: documentText must contain exactly one <CURSOR>`
    );

    assert(ALLOWED_MODES.has(entry.mode), `${entry.id}: invalid mode ${entry.mode}`);
    assert.strictEqual(typeof entry.mockRawCompletion, "string", `${entry.id}: mockRawCompletion must be string`);

    assert(entry.assertions && typeof entry.assertions === "object" && !Array.isArray(entry.assertions), `${entry.id}: assertions must be object`);
    const keys = Object.keys(entry.assertions);
    assert(keys.length > 0, `${entry.id}: assertions must not be empty`);
    for (const k of keys) {
      assert(ALLOWED_ASSERTION_KEYS.has(k), `${entry.id}: unknown assertion key ${k}`);
    }
    assert(!(entry.assertions.expectEmpty === true && entry.assertions.expectNonEmpty === true), `${entry.id}: expectEmpty and expectNonEmpty cannot both be true`);
    if (entry.assertions.mustContain !== undefined) {
      assert(Array.isArray(entry.assertions.mustContain), `${entry.id}: mustContain must be array`);
      for (const s of entry.assertions.mustContain) assert.strictEqual(typeof s, "string");
    }
    if (entry.assertions.mustNotContain !== undefined) {
      assert(Array.isArray(entry.assertions.mustNotContain), `${entry.id}: mustNotContain must be array`);
      for (const s of entry.assertions.mustNotContain) assert.strictEqual(typeof s, "string");
    }
    if (entry.assertions.maxLines !== undefined) {
      assert(Number.isInteger(entry.assertions.maxLines) && entry.assertions.maxLines >= 0, `${entry.id}: maxLines must be non-negative int`);
    }
  }

  assert(languages.size >= 5, `expected >= 5 languages, got ${languages.size} (${[...languages].join(", ")})`);
  for (const reqCat of REQUIRED_CATEGORIES) {
    assert(categories.has(reqCat), `corpus missing required category: ${reqCat}`);
  }
});

test("RB-02", "runOfflineReplay achieves 100% pass rate, 0% duplicate-main violation rate, 100% brace-balance, and valid metrics", async () => {
  const report = runOfflineReplay();
  assert.strictEqual(report.mode, "offline");
  assert(report.summary.totalCases >= 24);
  assert.strictEqual(
    report.summary.passedCases,
    report.summary.totalCases,
    `Expected 100% pass rate, failures: ${JSON.stringify(report.cases.filter((c) => !c.passed), null, 2)}`
  );
  assert.strictEqual(report.summary.failedCases, 0);
  assert.strictEqual(report.summary.passRatePct, 100);
  assert(report.summary.duplicateMainChecked >= 1, "expected at least one duplicate-main checked case");
  assert.strictEqual(report.summary.duplicateMainViolations, 0);
  assert.strictEqual(report.summary.duplicateMainViolationRatePct, 0);
  assert(report.summary.braceBalanceChecked >= 5, "expected multiple brace-balance checked cases");
  assert.strictEqual(report.summary.braceBalancePassed, report.summary.braceBalanceChecked);
  assert.strictEqual(report.summary.braceBalancePassRatePct, 100);
  assert(typeof report.summary.latencyP50Ms === "number" && report.summary.latencyP50Ms >= 0);
  assert(typeof report.summary.latencyP95Ms === "number" && report.summary.latencyP95Ms >= report.summary.latencyP50Ms);
  assert(report.summary.estimatedPromptTokens > 0);
  assert(report.summary.estimatedCompletionTokens > 0);
});

test("RB-03", "runOfflineReplay catches assertion failures and duplicate-main / brace-balance violations on synthetic bad corpus", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-replay-bad-"));
  const badCorpusPath = path.join(tmpDir, "bad-corpus.json");
  try {
    const syntheticCases = [
      {
        id: "BAD-MAIN",
        category: "anti_dup_main",
        languageId: "java",
        fileName: "Host.java",
        documentText: "public class Host {\n    public static void main(String[] args) {}\n}\nclass Child {\n    // explicit main\n    <CURSOR>\n}\n",
        mode: "auto",
        mockRawCompletion: "public static void main(String[] args) {}",
        assertions: {
          expectEmpty: true,
          forbidDuplicateMain: true,
        },
      },
      {
        id: "BAD-BRACE",
        category: "brace_balance",
        languageId: "java",
        fileName: "Broken.java",
        documentText: "public class Broken {\n    void run() {\n        <CURSOR>\n    }\n",
        mode: "auto",
        mockRawCompletion: "int x = 1;",
        assertions: {
          expectNonEmpty: true,
          requireBalancedBraces: true,
        },
      },
      {
        id: "BAD-LINES",
        category: "scope_boundary",
        languageId: "python",
        fileName: "lines.py",
        documentText: "def f():\n    <CURSOR>\n",
        mode: "always",
        mockRawCompletion: "    a = 1\n    b = 2\n    c = 3",
        assertions: {
          expectNonEmpty: true,
          maxLines: 1,
        },
      },
    ];
    fs.writeFileSync(badCorpusPath, JSON.stringify({ schemaVersion: 1, cases: syntheticCases }, null, 2), "utf8");
    const report = runOfflineReplay({ corpusPath: badCorpusPath });
    assert.strictEqual(report.summary.totalCases, 3);
    assert.strictEqual(report.summary.failedCases, 3);
    assert.strictEqual(report.summary.passRatePct, 0);
    assert.strictEqual(report.summary.duplicateMainChecked, 1);
    assert.strictEqual(report.summary.duplicateMainViolations, 1);
    assert.strictEqual(report.summary.duplicateMainViolationRatePct, 100);
    assert.strictEqual(report.summary.braceBalanceChecked, 1);
    assert.strictEqual(report.summary.braceBalancePassed, 0);
    assert.strictEqual(report.summary.braceBalancePassRatePct, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("RB-04", "compareReports detects pass-rate drop and violation-rate rise while allowing neutral/improved candidates", async () => {
  const baseline = runOfflineReplay();

  const improved = JSON.parse(JSON.stringify(baseline));
  improved.summary.latencyP50Ms = Math.max(0, Number((baseline.summary.latencyP50Ms * 0.8).toFixed(3)));
  const okCmp = compareReports(baseline, improved);
  assert.strictEqual(okCmp.regressed, false, `unexpected regression: ${okCmp.reasons.join("; ")}`);
  assert.strictEqual(okCmp.deltas.passRatePct, 0);
  assert(okCmp.summaryTable.includes("STATUS: PASS"));

  const dropPass = JSON.parse(JSON.stringify(baseline));
  dropPass.summary.passRatePct = 90;
  dropPass.cases[0].passed = false;
  const dropCmp = compareReports(baseline, dropPass);
  assert.strictEqual(dropCmp.regressed, true);
  assert(dropCmp.caseRegressions.includes(baseline.cases[0].id));
  assert(dropCmp.summaryTable.includes("REGRESSION DETECTED"));

  const riseViol = JSON.parse(JSON.stringify(baseline));
  riseViol.summary.duplicateMainViolationRatePct = 25;
  const violCmp = compareReports(baseline, riseViol);
  assert.strictEqual(violCmp.regressed, true);
  assert(violCmp.reasons.some((r) => r.includes("violation rate rose")));
});

test("RB-05", "CLI --out and --compare exit 0 on parity/improvement and exit non-zero on regression", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-replay-cli-"));
  const baseOut = path.join(tmpDir, "baseline.json");
  const sameOut = path.join(tmpDir, "candidate-ok.json");
  const badOut = path.join(tmpDir, "candidate-bad.json");
  try {
    const runRes = spawnSync(process.execPath, [RUNNER_SCRIPT, "--out", baseOut], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.strictEqual(runRes.status, 0, `expected CLI exit 0, stderr=${runRes.stderr}\nstdout=${runRes.stdout}`);
    assert(fs.existsSync(baseOut), "--out report file must be written");
    const parsedBase = JSON.parse(fs.readFileSync(baseOut, "utf8"));
    assert.strictEqual(parsedBase.summary.passRatePct, 100);

    fs.copyFileSync(baseOut, sameOut);
    const cmpOk = spawnSync(process.execPath, [RUNNER_SCRIPT, "--compare", baseOut, sameOut], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.strictEqual(cmpOk.status, 0, `expected --compare exit 0 when unchanged, stdout=${cmpOk.stdout}`);
    assert(cmpOk.stdout.includes("DS AUTOCOMPLETE REPLAY A/B COMPARISON"));

    const regressed = JSON.parse(JSON.stringify(parsedBase));
    regressed.summary.passRatePct = 95;
    regressed.summary.duplicateMainViolationRatePct = 10;
    fs.writeFileSync(badOut, JSON.stringify(regressed, null, 2), "utf8");

    const cmpFail = spawnSync(process.execPath, [RUNNER_SCRIPT, "--compare", baseOut, badOut], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.notStrictEqual(cmpFail.status, 0, "expected non-zero exit when pass rate drops or violation rises");
    assert(cmpFail.stdout.includes("REGRESSION DETECTED"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("RB-06", "CLI --live fails clearly when DS_API_* env vars are absent and runLiveReplay works against ephemeral SSE mock", async () => {
  const cleanEnv = { ...process.env };
  delete cleanEnv.DS_API_BASE;
  delete cleanEnv.DS_API_KEY;
  delete cleanEnv.DS_MODEL;

  const missingRes = spawnSync(process.execPath, [RUNNER_SCRIPT, "--live"], {
    cwd: ROOT,
    env: cleanEnv,
    encoding: "utf8",
  });
  assert.notStrictEqual(missingRes.status, 0, "--live without env vars must exit non-zero");
  const combinedErr = `${missingRes.stdout || ""}\n${missingRes.stderr || ""}`;
  assert(
    combinedErr.includes("DS_API_BASE") && combinedErr.includes("DS_API_KEY") && combinedErr.includes("DS_MODEL"),
    `expected missing env var details, got: ${combinedErr}`
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-replay-live-"));
  const miniCorpus = path.join(tmpDir, "mini-live.json");
  let server = null;
  try {
    fs.writeFileSync(
      miniCorpus,
      JSON.stringify({
        schemaVersion: 1,
        cases: [
          {
            id: "LIVE-01",
            category: "semicolon_heal",
            languageId: "java",
            fileName: "Calc.java",
            documentText: "public class Calc {\n    int add(int a, int b) {\n        int sum = <CURSOR>\n        return sum;\n    }\n}\n",
            mode: "auto",
            mockRawCompletion: "a + b",
            assertions: {
              expectNonEmpty: true,
              requireBalancedBraces: true,
              mustContain: ["a + b;"],
            },
          },
        ],
      }),
      "utf8"
    );

    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.write(`data: ${JSON.stringify({ choices: [{ text: "a + b" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    await new Promise((resolve, reject) => {
      server.listen(0, "127.0.0.1", resolve);
      server.on("error", reject);
    });
    const port = server.address().port;

    const liveReport = await runLiveReplay({
      corpusPath: miniCorpus,
      env: {
        DS_API_BASE: `http://127.0.0.1:${port}/beta/completions`,
        DS_API_KEY: "test-ephemeral-key",
        DS_MODEL: "deepseek-v4.1-flash",
      },
    });
    assert.strictEqual(liveReport.mode, "live");
    assert.strictEqual(liveReport.summary.totalCases, 1);
    assert.strictEqual(liveReport.summary.passedCases, 1);
    assert(typeof liveReport.summary.ttftP50Ms === "number" && liveReport.summary.ttftP50Ms >= 0);
    assert(typeof liveReport.summary.ttftP95Ms === "number" && liveReport.summary.ttftP95Ms >= 0);
  } finally {
    if (server) {
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("RB-07", "parseCliArgs parses --out, --live, --corpus, --compare, and --verbose cleanly", async () => {
  const parsed = parseCliArgs(["--live", "--verbose", "--corpus", "a.json", "--out", "b.json"]);
  assert.strictEqual(parsed.live, true);
  assert.strictEqual(parsed.verbose, true);
  assert.strictEqual(parsed.corpusPath, "a.json");
  assert.strictEqual(parsed.outFile, "b.json");

  const cmpParsed = parseCliArgs(["--compare", "base.json", "cand.json"]);
  assert.deepStrictEqual(cmpParsed.compare, ["base.json", "cand.json"]);
  assert.throws(() => parseCliArgs(["--compare", "onlyone.json"]));
});

async function main() {
  let passed = 0;
  let failed = 0;
  for (const c of cases) {
    const t0 = Date.now();
    try {
      await c.fn();
      passed++;
      console.log(`  [PASS] ${c.id} ${c.name} (${Date.now() - t0}ms)`);
    } catch (err) {
      failed++;
      console.log(`  [FAIL] ${c.id} ${c.name} (${Date.now() - t0}ms)\n         -> ${err && err.stack ? err.stack : err}`);
    }
  }
  console.log(`\nTOTAL: ${passed} PASSED, ${failed} FAILED (out of ${cases.length} cases)`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(2);
});
