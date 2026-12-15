import assert from "node:assert/strict";
import { within } from "../fake-agent/harness.mjs";

// Keep only marks and Paint boundaries for the producer's own layer. Trace
// payloads, strings rendered by the plugin and network events are never saved.
export async function beginPaintTrace(page, commits) {
  const cdp = await page.context().newCDPSession(page);
  const { root } = await cdp.send("DOM.getDocument");
  const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#producer" });
  const { node } = await cdp.send("DOM.describeNode", { nodeId });
  const origin = await page.evaluate(() => performance.timeOrigin);
  const marks = new Map(),
    paints = [];
  cdp.on("Tracing.dataCollected", ({ value }) => {
    for (const { name, args, ts, dur } of value) {
      if (name.startsWith("probe-step-"))
        marks.set(Number(name.slice(11)), { ts, start: args.data.startTime });
      if (name === "Paint" && args?.data?.nodeId === node.backendNodeId) paints.push({ ts, end: ts + dur });
    }
  });
  await cdp.send("Tracing.start", { categories: "devtools.timeline,blink.user_timing" });
  return async (samples, total) => {
    const complete = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
    await cdp.send("Tracing.end");
    await within(complete, "Chromium trace");
    await cdp.detach();
    assert.equal(
      commits.length,
      total,
      "Expected exactly one commit per step; build with tokamaq-db/publication-probe",
    );
    paints.sort((a, b) => a.ts - b.ts);
    for (const sample of samples) {
      const { step, start, delivered, end } = sample;
      const mark = marks.get(step);
      assert.ok(mark, "Missing DOM mark for step " + step);
      const paint = paints.find((p) => p.ts >= mark.ts);
      assert.ok(paint, "Missing producer Paint for step " + step);
      const painted = mark.start + (paint.end - mark.ts) / 1000;
      const committed = commits[step - 1] / 1000 - origin;
      // Same-host wall clock vs. the browser's reduced-precision clock.
      assert.ok(start - 1 <= committed && committed <= delivered + 1, "Commit outside step " + step);
      assert.ok(painted >= committed && painted <= end + 1, "Paint outside step " + step);
      sample.commitToPaint = painted - committed;
    }
  };
}
