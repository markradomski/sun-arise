/** Benchmark page entry. Development only — see `terrainHorizon.ts`. */

import * as bench from "./run";
import * as phase3b from "./phase3bRun";

const out = document.getElementById("out") as HTMLPreElement;
const controls = document.getElementById("controls") as HTMLDivElement;

function render() {
  out.textContent = [...bench.log, ...phase3b.log].join("\n") || "idle";
  out.scrollTop = out.scrollHeight;
}

const stages: [string, () => Promise<unknown>][] = [
  ["All", () => bench.runAll()],
  ["Cold probes", () => bench.stageColdProbes()],
  ["Radius", () => bench.stageRadius()],
  ["Variants", () => bench.stageVariants()],
  ["Accuracy", () => bench.stageAccuracy()],
  ["Clustering", () => bench.stageClustering()],
  ["Field", () => bench.stageFieldProjection()],
  ["Shared grid", () => bench.stageGridAlternative("cataract-gorge")],
  ["Failures", () => bench.stageFailures()],
  ["3B convergence", () => phase3b.stageConvergence()],
  ["3B candidates", () => phase3b.stageCandidates()],
  ["3B shared refine", () => phase3b.stageSharedRefinement()],
  ["3B failures", () => phase3b.stageFailures()],
  ["3B scaling", () => phase3b.stageScaling()],
];

for (const [label, fn] of stages) {
  const button = document.createElement("button");
  button.textContent = label;
  button.addEventListener("click", async () => {
    button.disabled = true;
    const timer = window.setInterval(render, 500);
    try {
      await fn();
    } catch (error) {
      out.textContent += `\nFAILED: ${String(error)}`;
    } finally {
      window.clearInterval(timer);
      render();
      button.disabled = false;
    }
  });
  controls.append(button);
}

declare global {
  interface Window {
    BENCH: typeof bench;
    P3B: typeof phase3b;
  }
}

window.BENCH = bench;
window.P3B = phase3b;
render();
