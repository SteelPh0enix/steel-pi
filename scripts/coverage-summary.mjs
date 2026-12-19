#!/usr/bin/env node

import { readFileSync } from "node:fs";

const lcovFile = process.argv[2];
if (!lcovFile) {
  console.error("usage: coverage-summary <lcov.info>");
  process.exit(1);
}

const files = new Map();
let current;

function record(file) {
  if (!files.has(file)) {
    files.set(file, { lf: 0, lh: 0, brf: 0, brh: 0, fnf: 0, fnh: 0, uncovered: new Set() });
  }
  return files.get(file);
}

for (const line of readFileSync(lcovFile, "utf8").split("\n")) {
  if (line.startsWith("SF:")) {
    current = record(line.slice(3));
    continue;
  }
  if (!current) continue;
  if (line.startsWith("LF:")) {
    current.lf += Number(line.slice(3));
  } else if (line.startsWith("LH:")) {
    current.lh += Number(line.slice(3));
  } else if (line.startsWith("BRF:")) {
    current.brf += Number(line.slice(4));
  } else if (line.startsWith("BRH:")) {
    current.brh += Number(line.slice(4));
  } else if (line.startsWith("FNF:")) {
    current.fnf += Number(line.slice(4));
  } else if (line.startsWith("FNH:")) {
    current.fnh += Number(line.slice(4));
  } else if (line.startsWith("DA:")) {
    const [number, hits] = line.slice(3).split(",");
    if (Number(hits) === 0) current.uncovered.add(Number(number));
  } else if (line === "end_of_record") {
    current = undefined;
  }
}

function pct(hit, total) {
  return total > 0 ? `${((hit * 100) / total).toFixed(1)}%` : "n/a";
}

function compressLines(lines) {
  const sorted = [...lines].sort((a, b) => a - b);
  const ranges = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const start = sorted[index];
    let end = start;
    while (index + 1 < sorted.length && sorted[index + 1] === end + 1) {
      index += 1;
      end = sorted[index];
    }
    ranges.push(start === end ? String(start) : `${start}-${end}`);
  }
  return ranges.join(", ");
}

const entries = [...files.entries()];
const totals = { lf: 0, lh: 0, brf: 0, brh: 0, fnf: 0, fnh: 0 };

const rows = [
  "## Coverage",
  "",
  "| File | Lines | Branches | Functions | Uncovered lines |",
  "| --- | ---: | ---: | ---: | --- |",
];

for (const [file, data] of entries) {
  totals.lf += data.lf;
  totals.lh += data.lh;
  totals.brf += data.brf;
  totals.brh += data.brh;
  totals.fnf += data.fnf;
  totals.fnh += data.fnh;
  rows.push(
    `| \`${file}\` | ${pct(data.lh, data.lf)} | ${pct(data.brh, data.brf)} | ${pct(data.fnh, data.fnf)} | ${compressLines(data.uncovered)} |`,
  );
}

rows.push(
  `| **Total** | **${pct(totals.lh, totals.lf)}** | **${pct(totals.brh, totals.brf)}** | **${pct(totals.fnh, totals.fnf)}** | |`,
);
console.log(rows.join("\n"));
