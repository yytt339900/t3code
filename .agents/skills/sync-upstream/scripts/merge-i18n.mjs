import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const unmerged = NodeChildProcess.execFileSync("git", ["diff", "--name-only", "--diff-filter=U"], {
  encoding: "utf8",
})
  .split(/\r?\n/)
  .filter((file) => file.endsWith(".json") && file.includes("/i18n/translations/"));

if (unmerged.length === 0) {
  console.log("No unmerged i18n JSON files found.");
  process.exit(0);
}

console.log(`Merging ${unmerged.length} i18n JSON files...`);

function readStage(stage, file) {
  try {
    const raw = NodeChildProcess.execFileSync("git", ["show", `:${stage}:${file}`], {
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024,
    });
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

for (const file of unmerged) {
  const base = readStage(1, file);
  const ours = readStage(2, file);
  const theirs = readStage(3, file);

  const merged = {};
  let addedFromOurs = 0;
  let keptOursOverride = 0;

  // Start from upstream (theirs) to keep upstream key order, updates, and removals.
  for (const [key, value] of Object.entries(theirs)) {
    if (Object.hasOwn(ours, key)) {
      const oursJson = JSON.stringify(ours[key]);
      const baseJson = Object.hasOwn(base, key) ? JSON.stringify(base[key]) : undefined;
      const theirsJson = JSON.stringify(value);
      if (theirsJson === baseJson && oursJson !== baseJson) {
        merged[key] = ours[key];
        keptOursOverride += 1;
      } else {
        merged[key] = value;
      }
    } else {
      merged[key] = value;
    }
  }

  // Keep keys added or uniquely customized on the DIY fork.
  for (const [key, value] of Object.entries(ours)) {
    if (Object.hasOwn(merged, key)) continue;
    const inBase = Object.hasOwn(base, key);
    if (!inBase || JSON.stringify(value) !== JSON.stringify(base[key])) {
      merged[key] = value;
      addedFromOurs += 1;
    }
  }

  const lines = Object.entries(merged).map(
    ([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`,
  );
  NodeFS.writeFileSync(file, `{\n${lines.join(",\n")}\n}\n`, "utf8");
  console.log(
    `  ${file}: ${Object.keys(merged).length} keys (+${addedFromOurs} DIY, ${keptOursOverride} overrides)`,
  );
}
