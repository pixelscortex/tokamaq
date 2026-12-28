// Exhaustive breadth-first model of plugins/ai liveness.ts settleStrandedQueue + turns.ts begin/enqueue/finish.
// 1 tick = one sweep. SILENCE is shortened to 3 ticks; one thread; devices A, B, C.
const FIX = process.argv.includes("--fix"),
  SILENCE = 3,
  MAX = 4,
  DEV = ["A", "B", "C"],
  DEPTH = +(process.env.DEPTH ?? 14);
const init = { now: 0, dead: [], turns: [], freeHead: null };
const clone = (s) => structuredClone(s);
const active = (s) => s.turns.find((t) => t.st === "running");
const queue = (s) =>
  s.turns.filter((t) => t.st === "queued").sort((a, b) => a.start - b.start || a.id - b.id);
// Ghost: since when has the current head been able to start?
function ghost(s) {
  const head = active(s) ? undefined : queue(s)[0];
  if (!head) s.freeHead = null;
  else if (s.freeHead?.id !== head.id) s.freeHead = { id: head.id, since: s.now };
  return s;
}
function lastEndedAt(s) {
  const ended = s.turns.filter((t) => t.st === "ended");
  if (!ended.length) return 0;
  if (FIX) return Math.max(...ended.map((t) => t.end)); // latest finishedAt
  return ended.reduce((a, b) => (b.start > a.start ? b : a)).end; // latest startedAt, as lastEndedTurnOf does
}
function* next(s) {
  if (s.turns.length < MAX)
    for (const d of DEV)
      if (!s.dead.includes(d)) {
        const n = clone(s);
        n.turns.push({ id: n.turns.length, d, st: "queued", start: n.now, end: 0 });
        yield [`${d} sends #${n.turns.length - 1}`, ghost(n)];
      }
  const head = queue(s)[0];
  if (!active(s) && head && !s.dead.includes(head.d)) {
    const n = clone(s),
      t = n.turns[head.id];
    t.st = "running";
    t.start = n.now;
    yield [`#${t.id} begins`, ghost(n)];
  }
  if (active(s)) {
    const n = clone(s),
      t = active(n);
    t.st = "ended";
    t.end = n.now;
    yield [`#${t.id} finishes`, ghost(n)];
  }
  for (const d of DEV)
    if (!s.dead.includes(d) && s.dead.length < 1) {
      const n = clone(s);
      n.dead.push(d);
      yield [`${d}'s app quits`, n];
    }
  {
    // tick + sweep
    const n = clone(s);
    n.now++;
    const h = active(n) ? undefined : queue(n)[0];
    let bad;
    if (h && Math.max(h.start, lastEndedAt(n)) <= n.now - SILENCE) {
      const waited = n.now - n.freeHead.since;
      for (const t of queue(n))
        if (t.d === h.d) {
          t.st = "ended";
          t.end = n.now;
        }
      if (!n.dead.includes(h.d) && waited < SILENCE)
        bad = `#${h.id} from ${h.d} (app OPEN) interrupted after ${waited} tick(s) at the head, promised ${SILENCE}`;
    }
    yield [`tick+sweep -> t${n.now}`, ghost(n), bad];
  }
}
const seen = new Set([JSON.stringify(init)]);
let layer = [{ s: init, trace: [] }],
  count = 1;
for (let depth = 1; depth <= DEPTH && layer.length; depth++) {
  const out = [];
  for (const { s, trace } of layer)
    for (const [name, n, bad] of next(s)) {
      if (bad) {
        console.log(
          `VIOLATION after ${count} states, ${depth} steps\n  ${[...trace, name].join("\n  ")}\n=> ${bad}`,
        );
        process.exit(1);
      }
      if (n.turns.filter((t) => t.st === "running").length > 1) {
        console.log("TWO RUNNING");
        process.exit(1);
      }
      const k = JSON.stringify(n);
      if (seen.has(k)) continue;
      seen.add(k);
      count++;
      out.push({ s: n, trace: [...trace, name] });
    }
  layer = out;
}
console.log(`OK: ${count} states, every sequence up to ${DEPTH} steps`);
