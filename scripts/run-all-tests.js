"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");

const ORDERED_DETERMINISTIC_SUITES = [
  "test/mock-host-test.js",
  "test/protocol-fault-test.js",
  "test/java-suite-test.js",
  "test/brace-balance-test.js",
  "test/inline-features-test.js",
  "test/v2-architecture-test.js",
];

function discoverSuites() {
  const suites = [];
  const seen = new Set();
  for (const rel of ORDERED_DETERMINISTIC_SUITES) {
    const abs = path.join(ROOT, rel);
    if (fs.existsSync(abs)) {
      suites.push(rel);
      seen.add(rel);
    }
  }
  const testDir = path.join(ROOT, "test");
  if (fs.existsSync(testDir)) {
    const extra = fs
      .readdirSync(testDir)
      .filter((f) => f.endsWith("-test.js") && !f.endsWith("-benchmark.js"))
      .sort()
      .map((f) => path.posix.join("test", f));
    for (const rel of extra) {
      if (!seen.has(rel)) {
        suites.push(rel);
        seen.add(rel);
      }
    }
  }
  return suites;
}

function parseSuiteCounts(output, exitCode) {
  const totalMatch = output.match(/TOTAL:\s*(\d+)\s+PASSED,\s*(\d+)\s+FAILED/i);
  if (totalMatch) {
    return { passed: Number(totalMatch[1]), failed: Number(totalMatch[2]) };
  }
  const allMatch = output.match(/ALL\s+(\d+)\s+TESTS\s+PASSED/i);
  if (allMatch) {
    return { passed: Number(allMatch[1]), failed: 0 };
  }
  const genericMatch = output.match(/(\d+)\s+PASSED,\s*(\d+)\s+FAILED/i);
  if (genericMatch) {
    return { passed: Number(genericMatch[1]), failed: Number(genericMatch[2]) };
  }

  let passed = 0;
  let failed = 0;
  for (const line of output.split(/\r?\n/)) {
    if (/^\s*(?:\[PASS\]|✓\s)/.test(line)) passed++;
    else if (/^\s*(?:\[FAIL\]|✗\s|FAIL:)/.test(line)) failed++;
  }
  if (exitCode !== 0 && failed === 0) failed = 1;
  return { passed, failed };
}

function padRight(str, width) {
  const s = String(str);
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}

function padLeft(str, width) {
  const s = String(str);
  return s.length >= width ? s : " ".repeat(width - s.length) + s;
}

function main() {
  const suiteStartAll = Date.now();

  // Step 1: Engineering gate checks
  const checkScript = path.join(ROOT, "scripts", "check-project.js");
  const checkRes = spawnSync(process.execPath, [checkScript], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (checkRes.stdout) process.stdout.write(checkRes.stdout);
  if (checkRes.stderr) process.stderr.write(checkRes.stderr);
  if (checkRes.status !== 0) {
    console.error("\nAborting test run because scripts/check-project.js failed.");
    process.exit(1);
  }

  // Step 2: Run all deterministic test suites sequentially
  const suites = discoverSuites();
  const rows = [];

  for (const rel of suites) {
    console.log(`\n>>> Running ${rel} ...`);
    const t0 = Date.now();
    const res = spawnSync(process.execPath, [path.join(ROOT, rel)], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    });
    const elapsedMs = Date.now() - t0;
    const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
    const counts = parseSuiteCounts(combined, res.status);
    const ok = res.status === 0 && counts.failed === 0;

    if (!ok) {
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
    } else {
      console.log(`    ${counts.passed} passed, ${counts.failed} failed (${elapsedMs}ms)`);
    }

    rows.push({
      suite: rel,
      passed: counts.passed,
      failed: counts.failed,
      elapsedMs,
      ok,
      exitCode: res.status,
    });
  }

  const totalTimeMs = Date.now() - suiteStartAll;
  const totalPassed = rows.reduce((sum, r) => sum + r.passed, 0);
  const totalFailed = rows.reduce((sum, r) => sum + r.failed, 0);
  const allPassed = rows.every((r) => r.ok);

  console.log("\n========================================================================");
  console.log("ALL DETERMINISTIC SUITES SUMMARY");
  console.log("========================================================================");
  console.log(
    `${padRight("Suite", 32)} ${padLeft("Pass", 7)} ${padLeft("Fail", 7)} ${padLeft("Time", 10)}   Status`
  );
  console.log("-".repeat(72));
  for (const r of rows) {
    const statusLabel = r.ok ? "PASS" : `FAIL (exit=${r.exitCode})`;
    console.log(
      `${padRight(r.suite, 32)} ${padLeft(r.passed, 7)} ${padLeft(r.failed, 7)} ${padLeft(`${r.elapsedMs}ms`, 10)}   ${statusLabel}`
    );
  }
  console.log("-".repeat(72));
  console.log(
    `${padRight("TOTAL", 32)} ${padLeft(totalPassed, 7)} ${padLeft(totalFailed, 7)} ${padLeft(`${totalTimeMs}ms`, 10)}   ${allPassed ? "PASS" : "FAIL"}`
  );
  console.log("========================================================================");

  process.exit(allPassed ? 0 : 1);
}

main();
