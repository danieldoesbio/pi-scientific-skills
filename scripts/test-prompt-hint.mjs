#!/usr/bin/env node
// Offline checks for the per-request skill hint (extensions/hint.ts) and its
// hook in extensions/index.ts.
//
// What is checked:
//   1. Requests that match a skill get a hint naming that skill, and the hint
//      gives the SKILL.md path the model is asked to read.
//   2. Requests that match nothing (the same negatives sci_find must silence)
//      get no hint at all, so unrelated turns are not touched.
//   3. The before_agent_start hook appends the hint to the system prompt it
//      was given, keeps the original text intact, and leaves the turn alone
//      when the request matches nothing, the read tool is off, or
//      PI_SCI_HINT=off.
//
// What is NOT checked here: whether a model opens the skill. That needs live
// model runs on the laptop, which need Daniel's go.
//
// Usage: node scripts/test-prompt-hint.mjs  (or: npm run test:prompt-hint)
// Exit codes: 0 = OK, 1 = failures.
import { loadExtensionModule } from "./lib/load-extension.mjs";

const hint = await loadExtensionModule("extensions/hint.ts");

let checks = 0;
const failures = [];
const check = (label, ok, detail = "") => {
  checks++;
  if (ok) {
    console.log(`  ok      ${label}`);
  } else {
    failures.push(`${label}${detail ? ` - ${detail}` : ""}`);
    console.log(`  FAIL    ${label}${detail ? `\n          ${detail}` : ""}`);
  }
};

// Requests a skill in the pack covers. Each must name its skill in the top
// three. Chosen from the kinds of request the BixBench pilot made, not from
// the skill texts; a miss here is a ranking problem worth reading, not a test
// to loosen.
const POSITIVES = [
  ["fit a survival model", "scikit-survival"],
  ["differential expression with DESeq2 on bulk RNA-seq counts", "pydeseq2"],
  ["make a statistical model of counts with statsmodels", "statsmodels"],
];

// The same negatives test-search.mjs requires sci_find to answer with nothing.
const NEGATIVES = [
  "what is the weather today",
  "book a flight to paris",
  "asdfghjkl",
  "remind me to call my mother",
  "bamboo growth",
  "protein degradation",
  "lunch",
  "plumbing",
];

console.log("-- requests that match a skill --");
for (const [prompt, want] of POSITIVES) {
  const hits = hint.hintHits(prompt);
  const names = hits.map((h) => h.entry.name);
  check(
    `"${prompt}" names ${want}`,
    names.slice(0, 3).includes(want),
    `got [${names.join(", ") || "none"}]`,
  );
}

console.log("\n-- hint text --");
{
  const block = hint.hintBlock(POSITIVES[0][0]);
  check("a matching request gets a block", typeof block === "string");
  check("the block asks for a read before code", block?.includes("read the SKILL.md") ?? false);
  check("the block gives an absolute SKILL.md path", /SKILL\.md: \//.test(block ?? ""));
  check("the block lists at most HINT_LIMIT skills", (block?.match(/^- /gm)?.length ?? 0) <= hint.HINT_LIMIT);
  const long = hint.formatHint([
    { entry: { name: "x", description: "word ".repeat(200), path: "/p/SKILL.md", dir: "/p" }, score: 1 },
  ]);
  const line = long?.split("\n").find((l) => l.startsWith("- x: ")) ?? "";
  check(
    "a long description is cut to the hint length",
    line.length <= hint.HINT_DESCRIPTION_CHARS + 40,
    `line is ${line.length} characters`,
  );
  check("no hits gives no block", hint.formatHint([]) === undefined);
  check("a slash command is never hinted", hint.hintHits("/skill:pydeseq2").length === 0);
  check("an empty prompt gives no hits", hint.hintHits("   ").length === 0);
}

console.log("\n-- the gate for long requests --");
{
  const hit = (name, score) => ({ entry: { name, description: "", path: `/p/${name}/SKILL.md`, dir: `/p/${name}` }, score });
  const long = "one two three four five six seven eight nine ten eleven twelve thirteen";
  const short = "one two three";
  const clear = [hit("a", 9), hit("b", 5)];
  const tied = [hit("a", 5), hit("b", 4.8)];
  const weak = [hit("a", 3), hit("b", 0.5)];
  check("a long request with a clear lead keeps its hits", hint.gateHits(long, clear).length === 2);
  check("a long request with a tied lead is silenced", hint.gateHits(long, tied).length === 0);
  check("a long request with a weak top is silenced", hint.gateHits(long, weak).length === 0);
  check("a short request keeps sci_find's hits even when weak", hint.gateHits(short, weak).length === 2);
  check("an exact skill name always keeps its hits", hint.gateHits("a", tied).length === 2);
  check("no hits stays no hits", hint.gateHits(long, []).length === 0);
}

console.log("\n-- requests that match nothing --");
for (const prompt of NEGATIVES) {
  const hits = hint.hintHits(prompt);
  check(`"${prompt}" gets no hint`, hits.length === 0, `got [${hits.map((h) => h.entry.name).join(", ")}]`);
}

console.log("\n-- before_agent_start hook (index.ts) --");
{
  // Register the real extension against doubles and keep its hooks.
  const handlers = {};
  const pi = {
    on: (event, fn) => {
      (handlers[event] ??= []).push(fn);
    },
    registerCommand: () => {},
    registerTool: () => {},
    getCommands: () => [],
    appendEntry: () => {},
    setSessionName: () => {},
    getSessionName: () => undefined,
  };
  const extension = await loadExtensionModule("extensions/index.ts");
  extension.default(pi);
  const hook = handlers.before_agent_start?.[0];
  check("the extension registers a before_agent_start hook", typeof hook === "function");

  const base = "BASE SYSTEM PROMPT";
  const options = { selectedTools: ["read", "bash", "edit", "write"] };
  const run = (prompt, systemPromptOptions = options) =>
    hook({ type: "before_agent_start", prompt, images: undefined, systemPrompt: base, systemPromptOptions }, {});

  const hooked = await run(POSITIVES[0][0]);
  check("a matching request returns a systemPrompt", typeof hooked?.systemPrompt === "string");
  check("the original system prompt is kept as a prefix", hooked?.systemPrompt.startsWith(base) ?? false);
  check(
    "the appended text names the matching skill",
    hooked?.systemPrompt.includes("scikit-survival") ?? false,
  );
  check("the hook returns no message, so nothing is stored in the session", hooked?.message === undefined);

  const quiet = await run(NEGATIVES[0]);
  check("an unrelated request leaves the turn alone", quiet === undefined, `returned ${JSON.stringify(quiet)}`);

  const customRun = await hook(
    { type: "before_agent_start", messageType: "custom", message: { content: POSITIVES[0][0] }, systemPrompt: base, systemPromptOptions: options },
    {},
  );
  check("a run opened by a custom message is not hinted", customRun === undefined);

  const noRead = await run(POSITIVES[0][0], { selectedTools: ["bash", "edit"] });
  check("no hint when the read tool is off", noRead === undefined);

  const noTools = await run(POSITIVES[0][0], undefined);
  check("a missing tool list still gets the hint", typeof noTools?.systemPrompt === "string");

  process.env.PI_SCI_HINT = "off";
  try {
    const disabled = await run(POSITIVES[0][0]);
    check("PI_SCI_HINT=off turns the hint off", disabled === undefined);
  } finally {
    delete process.env.PI_SCI_HINT;
  }
  const back = await run(POSITIVES[0][0]);
  check("the hint returns once PI_SCI_HINT is unset", typeof back?.systemPrompt === "string");
}

console.log(`\n${failures.length === 0 ? "PASS" : "FAIL"} - ${checks - failures.length}/${checks} checks`);
for (const failure of failures) console.log(`  [FAIL] ${failure}`);
process.exit(failures.length === 0 ? 0 : 1);
