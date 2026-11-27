// Fast drop-in for makefun-diff 1.0.0 (make.fun's own line diff).
//
// Same answer as makefun-diff on every { old, new } input, faster: the
// common prefix and suffix are cut before any search, and the middle runs
// a tight Myers greedy search over Int32Array V-vectors with no per-step
// allocation. The search first runs on the lines themselves: when the
// edit distance is small the snake compares are few, and interning would
// cost more than it saves. If the search starts comparing a lot, it
// restarts on the middle's lines interned to integer ids once, where each
// compare is one integer compare.
//
// The rule, as the bounty states it:
// - A text is cut into lines after every \n, the only separator (\r stays
//   part of its line); a last line with no \n is a line too. Two lines are
//   equal only when they are the same code units, newline or its absence
//   included.
// - The edit script keeps the common prefix of lines, then the common
//   suffix of the lines left; between them Myers's greedy search from the
//   first lines, keeping on each diagonal the path reaching furthest into
//   the old text. When a deletion and an insertion reach the same point the
//   deletion's path is kept (jsdiff keeps the insertion's). The search
//   never moves past either text's end, prunes no edge diagonal, and
//   follows every run of lines equal in both as far as it goes; the first
//   path to reach both ends is the script.
// - The patch: a line `makefun-diff/1 old=N new=M hunks=H deleted=D
//   inserted=I`, then each hunk's line `@ os ol ns nl` (os one more than
//   the old lines before the hunk, ol the old lines it covers, ns and nl
//   the same in the new text) and one line per line it covers, `=` and the
//   line if kept, `-` if deleted, `+` if inserted. Each run of changes
//   lists its deletions before its insertions and shows up to 3 kept lines
//   before and after it; two runs at most 6 kept lines apart share a hunk.
//   A line that ends its text with no newline is written with one and
//   followed by a line `%`. Identical texts are the first line alone.

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  let data = input;
  if (typeof data === 'string') data = JSON.parse(data);
  const oldText = data == null || data.old == null ? '' : String(data.old);
  const newText = data == null || data.new == null ? '' : String(data.new);
  if (oldText === newText) {
    const n = countLines(oldText);
    return `makefun-diff/1 old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }
  return diffPatch(oldText, newText);
}

/** Number of lines in a text, without building the array. */
function countLines(text) {
  if (text.length === 0) return 0;
  let count = 0;
  let pos = 0;
  for (;;) {
    const idx = text.indexOf('\n', pos);
    if (idx === -1) break;
    count++;
    pos = idx + 1;
  }
  if (pos < text.length) count++;
  return count;
}

/** Split a text into lines, each keeping its trailing \n if it has one. */
function splitLines(text) {
  const lines = [];
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      lines.push(text.slice(start));
      break;
    }
    lines.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  return lines;
}

function diffPatch(oldText, newText) {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const N = oldLines.length;
  const M = newLines.length;

  // Common prefix of lines, then common suffix of the lines left.
  let p = 0;
  const pLim = N < M ? N : M;
  while (p < pLim && oldLines[p] === newLines[p]) p++;
  let s = 0;
  const sLim = N - p < M - p ? N - p : M - p;
  while (s < sLim && oldLines[N - 1 - s] === newLines[M - 1 - s]) s++;
  const n = N - p - s;
  const m = M - p - s;

  // The whole edit script as op codes: KEEP / DEL / INS.
  const ops = [];
  for (let i = 0; i < p; i++) ops.push(KEEP);
  if (n === 0) {
    for (let j = 0; j < m; j++) ops.push(INS);
  } else if (m === 0) {
    for (let i = 0; i < n; i++) ops.push(DEL);
  } else {
    // Search the middle on the lines themselves first; restart on
    // interned ids if the search turns out to compare a lot (see below).
    const fwd = myersForward(oldLines, p, n, newLines, p, m, 100000);
    if (fwd !== null) {
      myersBacktrack(fwd.vs, fwd.D, n, m, ops);
    } else {
      // Intern only the middle lines to small integer ids, shared across
      // both texts, so the hot search compares ints instead of re-scanning
      // strings. The prefix and suffix never enter the search.
      const ids = new Map();
      const aIds = new Int32Array(n);
      const bIds = new Int32Array(m);
      let nextId = 1;
      for (let i = 0; i < n; i++) {
        const line = oldLines[p + i];
        let id = ids.get(line);
        if (id === undefined) {
          id = nextId++;
          ids.set(line, id);
        }
        aIds[i] = id;
      }
      for (let j = 0; j < m; j++) {
        const line = newLines[p + j];
        let id = ids.get(line);
        if (id === undefined) {
          id = nextId++;
          ids.set(line, id);
        }
        bIds[j] = id;
      }
      const fwd2 = myersForward(aIds, 0, n, bIds, 0, m, Infinity);
      myersBacktrack(fwd2.vs, fwd2.D, n, m, ops);
    }
  }
  for (let i = 0; i < s; i++) ops.push(KEEP);

  return renderPatch(oldLines, newLines, ops, N, M);
}

/**
 * Myers's greedy search, forward pass, on the sections a[aOff .. aOff+n)
 * and b[bOff .. bOff+m). `a` and `b` hold either the lines themselves or
 * their interned ids; the code is the same either way.
 *
 * For each d, each diagonal k keeps the furthest x reached. A diagonal's
 * x comes from the diagonal above by insertion (x unchanged) or from the
 * one below by deletion (x + 1); the deletion wins ties, so the insertion
 * is taken only when it reaches strictly further. Every diagonal then
 * follows its run of equal lines (the snake) as far as it goes. The first
 * (d, k) whose snake reaches both ends is the script's length. All
 * V-vectors are kept so the backtrack can retrace the exact path the
 * forward pass chose, step for step.
 *
 * Returns { vs, D }, or null when the snake compares pass maxCompares:
 * the caller then restarts the search on interned ids instead.
 */
function myersForward(a, aOff, n, b, bOff, m, maxCompares) {
  const vs = [];
  let prev = null;
  let compares = 0;
  for (let d = 0; d <= n + m; d++) {
    const cur = new Int32Array(d + 1);
    for (let ki = 0; ki <= d; ki++) {
      const k = -d + 2 * ki;
      let x;
      if (d === 0) {
        x = 0;
      } else if (k === -d) {
        x = prev[ki]; // only the insertion is possible
      } else if (k === d) {
        x = prev[ki - 1] + 1; // only the deletion is possible
      } else if (prev[ki] > prev[ki - 1] + 1) {
        x = prev[ki]; // insertion reaches strictly further
      } else {
        x = prev[ki - 1] + 1; // deletion, also on a tie
      }
      let y = x - k;
      while (x < n && y < m) {
        compares++;
        if (compares > maxCompares) return null;
        if (a[aOff + x] !== b[bOff + y]) break;
        x++;
        y++;
      }
      cur[ki] = x;
      if (x === n && y === m) {
        vs.push(cur);
        return { vs, D: d };
      }
    }
    vs.push(cur);
    prev = cur;
  }
  return { vs, D: n + m };
}

/** Backtrack from (n, m), retracing the forward decisions exactly. */
function myersBacktrack(vs, D, n, m, ops) {
  const rev = [];
  let x = n;
  let y = m;
  for (let d = D; d >= 1; d--) {
    const vPrev = vs[d - 1];
    const k = x - y;
    const ki = (k + d) / 2;
    let isIns;
    if (k === -d) isIns = true;
    else if (k === d) isIns = false;
    else isIns = vPrev[ki] > vPrev[ki - 1] + 1;
    let px;
    let py;
    if (isIns) {
      px = vPrev[ki];
      py = px - (k + 1);
    } else {
      px = vPrev[ki - 1];
      py = px - (k - 1);
    }
    // The point just after this step: (px + 1, py) for a deletion,
    // (px, py + 1) for an insertion. Walk the snake back to it.
    const sx = isIns ? px : px + 1;
    const sy = isIns ? py + 1 : py;
    while (x > sx && y > sy) {
      rev.push(KEEP);
      x--;
      y--;
    }
    if (isIns) {
      rev.push(INS);
      y--;
    } else {
      rev.push(DEL);
      x--;
    }
    x = px;
    y = py;
  }
  while (x > 0 && y > 0) {
    rev.push(KEEP);
    x--;
    y--;
  }
  for (let i = rev.length - 1; i >= 0; i--) ops.push(rev[i]);
}

/** Render the patch text for an edit script. */
function renderPatch(oldLines, newLines, ops, N, M) {
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < ops.length; i++) {
    if (ops[i] === DEL) deleted++;
    else if (ops[i] === INS) inserted++;
  }

  // Maximal runs of changes (no kept line inside).
  const runs = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i] === KEEP) {
      i++;
      continue;
    }
    const start = i;
    while (i < ops.length && ops[i] !== KEEP) i++;
    runs.push([start, i]);
  }

  // Runs at most 6 kept lines apart share a hunk.
  const groups = [];
  for (const r of runs) {
    if (groups.length === 0) {
      groups.push([r]);
      continue;
    }
    const g = groups[groups.length - 1];
    const prevRun = g[g.length - 1];
    if (r[0] - prevRun[1] <= 6) g.push(r);
    else groups.push([r]);
  }

  const out = [];
  out.push(
    `makefun-diff/1 old=${N} new=${M} hunks=${groups.length} deleted=${deleted} inserted=${inserted}\n`,
  );
  if (groups.length === 0) return out.join('');

  // Walk the ops once, tracking how many old/new lines each hunk starts
  // after, so the hunk headers can be written from the counts.
  let oi = 0;
  let ni = 0;
  let op = 0;
  for (const g of groups) {
    const firstRun = g[0];
    const lastRun = g[g.length - 1];
    const hunkStart = firstRun[0] - Math.min(3, firstRun[0]);
    const hunkEnd = lastRun[1] + Math.min(3, ops.length - lastRun[1]);
    while (op < hunkStart) {
      if (ops[op] === KEEP) {
        oi++;
        ni++;
      } else if (ops[op] === DEL) {
        oi++;
      } else {
        ni++;
      }
      op++;
    }
    const startOi = oi;
    const startNi = ni;
    let ol = 0;
    let nl = 0;
    for (let t = hunkStart; t < hunkEnd; t++) {
      if (ops[t] === KEEP) {
        ol++;
        nl++;
      } else if (ops[t] === DEL) {
        ol++;
      } else {
        nl++;
      }
    }
    out.push(`@ ${startOi + 1} ${ol} ${startNi + 1} ${nl}\n`);
    while (op < hunkEnd) {
      if (ops[op] === KEEP) {
        emitLine(out, '=', oldLines[oi]);
        oi++;
        ni++;
        op++;
      } else {
        // One run of changes: its deletions first, then its insertions.
        const runStart = op;
        while (op < hunkEnd && ops[op] !== KEEP) op++;
        for (let t = runStart; t < op; t++) {
          if (ops[t] === DEL) {
            emitLine(out, '-', oldLines[oi]);
            oi++;
          }
        }
        for (let t = runStart; t < op; t++) {
          if (ops[t] === INS) {
            emitLine(out, '+', newLines[ni]);
            ni++;
          }
        }
      }
    }
  }
  return out.join('');
}

/**
 * One patch line: the marker and the line itself. A line that ends its
 * text with no newline is written with one, followed by a line `%`.
 */
function emitLine(out, marker, line) {
  out.push(marker);
  out.push(line);
  if (!line.endsWith('\n')) out.push('\n%\n');
}
