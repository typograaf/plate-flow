/**
 * Turning the line mask into paths.
 *
 * The mask is already what a vector tracer would want: a one-pixel skeleton,
 * not a filled shape. So this walks the skeleton directly and emits centrelines,
 * rather than tracing region boundaries the way an image tracer would — that
 * would give the *outline* of every stroke, two paths per line, and no stroke
 * width to edit afterwards.
 *
 * The result is a set of polylines, thinned by Douglas–Peucker and written out
 * as quadratic segments through the midpoints, which turns a staircase of
 * pixels back into something that reads as a drawn curve.
 */

/**
 * Zhang–Suen thinning: erodes the mask to a one-pixel skeleton.
 *
 * The mask comes out two or three pixels wide, because the strength is smoothed
 * before it is thresholded. Walking a band that wide produces several parallel
 * chains along every line, and the drawing comes out furry — each line built
 * from a handful of overlapping strokes.
 *
 * Suppressing non-maxima across the ridge was the obvious fix and the wrong
 * one: it is a per-pixel test, and it cannot promise the result stays joined
 * up. On a diagonal ridge it removes alternate pixels and draws a dashed line.
 * This is the classic alternative, and its defining property is exactly the one
 * that matters here — it only removes a pixel when doing so cannot disconnect
 * its neighbourhood.
 */
function thin(marked, width, height) {
  const at = (x, y) => marked[y * width + x];
  const doomed = [];

  for (let pass = 0; pass < 40; pass++) {
    let removed = 0;

    for (const step of [0, 1]) {
      doomed.length = 0;

      for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
          if (!at(x, y)) continue;

          const p2 = at(x, y - 1);
          const p3 = at(x + 1, y - 1);
          const p4 = at(x + 1, y);
          const p5 = at(x + 1, y + 1);
          const p6 = at(x, y + 1);
          const p7 = at(x - 1, y + 1);
          const p8 = at(x - 1, y);
          const p9 = at(x - 1, y - 1);

          const neighbours = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (neighbours < 2 || neighbours > 6) continue;

          // one run of background-to-foreground around the ring means removing
          // this pixel cannot split what is around it
          const ring = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
          let transitions = 0;
          for (let i = 0; i < 8; i++) if (ring[i] === 0 && ring[i + 1] === 1) transitions++;
          if (transitions !== 1) continue;

          if (step === 0) {
            if (p2 * p4 * p6 !== 0 || p4 * p6 * p8 !== 0) continue;
          } else if (p2 * p4 * p8 !== 0 || p2 * p6 * p8 !== 0) {
            continue;
          }

          doomed.push(y * width + x);
        }
      }

      for (const i of doomed) marked[i] = 0;
      removed += doomed.length;
    }

    if (removed === 0) break;
  }
}

// orthogonal first: taking diagonals only when there is no straight step keeps
// the chains from zig-zagging across pixel corners
const NEIGHBOURS = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

/**
 * Steps over a short break, but only towards where the chain was already
 * heading. A gap along a line lies ahead of it; the space between two parallel
 * lines lies to the side, and never gets crossed.
 */
function jump(x, y, dirX, dirY, marked, visited, width, height, reach) {
  let best = null;
  let bestScore = -1;

  for (let dy = -reach; dy <= reach; dy++) {
    for (let dx = -reach; dx <= reach; dx++) {
      const lengthSq = dx * dx + dy * dy;
      if (lengthSq <= 2 || lengthSq > reach * reach) continue;

      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const i = ny * width + nx;
      if (!marked[i] || visited[i]) continue;

      const length = Math.sqrt(lengthSq);
      const ahead = (dx * dirX + dy * dirY) / length;
      if (ahead < 0.7) continue;

      const score = ahead / length;
      if (score > bestScore) {
        bestScore = score;
        best = [nx, ny];
      }
    }
  }
  return best;
}

function walk(startX, startY, marked, visited, width, height, reach) {
  const points = [];
  let x = startX;
  let y = startY;
  let dirX = 0;
  let dirY = 0;

  for (;;) {
    points.push([x, y]);
    visited[y * width + x] = 1;

    let next = null;
    for (const [dx, dy] of NEIGHBOURS) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const i = ny * width + nx;
      if (marked[i] && !visited[i]) {
        next = [nx, ny];
        break;
      }
    }

    if (!next && (dirX || dirY)) {
      next = jump(x, y, dirX, dirY, marked, visited, width, height, reach);
    }
    if (!next) break;

    // a junction ends the path: carrying on through one turns two lines that
    // cross into a single stroke that doubles back on itself
    if (crossings(next[0], next[1], marked, width, height) >= 3) {
      points.push(next);
      visited[next[1] * width + next[0]] = 1;
      break;
    }

    dirX = next[0] - x;
    dirY = next[1] - y;
    const length = Math.hypot(dirX, dirY) || 1;
    dirX /= length;
    dirY /= length;
    x = next[0];
    y = next[1];
  }

  return points;
}

/**
 * Removes the short stubs thinning leaves behind. A band that narrows to a
 * point, or a place where two lines almost touch, thins to a main run with a
 * couple of pixels hanging off it — and each of those walks as its own path,
 * which is what ties the little knots.
 */
function prune(marked, width, height, maxLength = 5) {
  const at = (x, y) => (x < 0 || y < 0 || x >= width || y >= height ? 0 : marked[y * width + x]);

  for (let pass = 0; pass < 3; pass++) {
    const ends = [];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (marked[y * width + x] && crossings(x, y, marked, width, height) === 1) ends.push([x, y]);
      }
    }
    if (!ends.length) return;

    let removed = 0;
    for (const [sx, sy] of ends) {
      if (!marked[sy * width + sx]) continue;

      const branch = [];
      let x = sx;
      let y = sy;

      for (let step = 0; step <= maxLength; step++) {
        branch.push([x, y]);
        let next = null;
        for (const [dx, dy] of NEIGHBOURS) {
          const nx = x + dx;
          const ny = y + dy;
          if (!at(nx, ny)) continue;
          if (branch.some(([bx, by]) => bx === nx && by === ny)) continue;
          next = [nx, ny];
          break;
        }
        if (!next) break;

        // reached a junction: everything walked so far was a stub
        if (crossings(next[0], next[1], marked, width, height) >= 3) {
          for (const [bx, by] of branch) marked[by * width + bx] = 0;
          removed += branch.length;
          break;
        }
        x = next[0];
        y = next[1];
      }
    }
    if (!removed) return;
  }
}

/**
 * A moving average along the chain, endpoints held. Thinning returns a chain
 * that steps between whole pixels, so a smooth arc arrives as a staircase with
 * a pixel of jitter on it — and simplifying that keeps the jitter as genuine
 * detail, which is what makes the curves look shaky rather than drawn.
 */
function smoothChain(points, passes = 2) {
  if (points.length < 5) return points;

  let current = points;
  for (let pass = 0; pass < passes; pass++) {
    const next = [current[0]];
    for (let i = 1; i < current.length - 1; i++) {
      const [ax, ay] = current[i - 1];
      const [bx, by] = current[i];
      const [cx, cy] = current[i + 1];
      next.push([(ax + 2 * bx + cx) / 4, (ay + 2 * by + cy) / 4]);
    }
    next.push(current[current.length - 1]);
    current = next;
  }
  return current;
}

/**
 * Crossing number: how many separate runs of neighbours a pixel has, walking
 * the ring around it. One means an end, two a point along a line, three or more
 * a junction.
 *
 * Counting neighbours instead does not work on an eight-connected skeleton,
 * where a line stepping diagonally has three neighbours at every step of the
 * staircase. Using that as a junction test cuts the line at every step.
 */
function crossings(x, y, marked, width, height) {
  const at = (dx, dy) => {
    const nx = x + dx;
    const ny = y + dy;
    return nx < 0 || ny < 0 || nx >= width || ny >= height ? 0 : marked[ny * width + nx];
  };

  // clockwise around the ring, back to the start
  const ring = [
    at(0, -1), at(1, -1), at(1, 0), at(1, 1),
    at(0, 1), at(-1, 1), at(-1, 0), at(-1, -1),
    at(0, -1),
  ];

  let runs = 0;
  for (let i = 0; i < 8; i++) if (ring[i] === 0 && ring[i + 1] === 1) runs++;
  return runs;
}

/** Douglas–Peucker, iterative so a long chain cannot blow the stack. */
function simplify(points, tolerance) {
  if (points.length < 3) return points;

  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    if (last <= first + 1) continue;

    const [x1, y1] = points[first];
    const [x2, y2] = points[last];
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lengthSq = dx * dx + dy * dy;

    let worst = 0;
    let worstIndex = -1;
    for (let i = first + 1; i < last; i++) {
      const [px, py] = points[i];
      let distanceSq;
      if (lengthSq === 0) {
        distanceSq = (px - x1) ** 2 + (py - y1) ** 2;
      } else {
        const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lengthSq));
        distanceSq = (px - (x1 + t * dx)) ** 2 + (py - (y1 + t * dy)) ** 2;
      }
      if (distanceSq > worst) {
        worst = distanceSq;
        worstIndex = i;
      }
    }

    if (worst > tolerance * tolerance && worstIndex > 0) {
      keep[worstIndex] = 1;
      stack.push([first, worstIndex], [worstIndex, last]);
    }
  }

  const out = [];
  for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
  return out;
}

/**
 * @param {Uint8Array} pixels RGBA, red channel above 127 meaning "line here"
 * @returns {number[][][]} polylines in pixel coordinates
 */
export function traceMask(
  pixels,
  width,
  height,
  { minPoints = 3, minLength = 5, tolerance = 0.9, reach = 7 } = {}
) {
  const marked = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) marked[i] = pixels[i * 4] > 127 ? 1 : 0;
  thin(marked, width, height);
  prune(marked, width, height);

  const visited = new Uint8Array(width * height);
  const paths = [];

  const collect = (x, y) => {
    const points = walk(x, y, marked, visited, width, height, reach);
    if (points.length < minPoints) return;

    // a handful of pixels is a speck, not a line, and it would export as a dot
    let length = 0;
    for (let i = 1; i < points.length; i++) {
      length += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    }
    if (length < minLength) return;

    paths.push(simplify(smoothChain(points), tolerance));
  };

  // open runs first, started from their ends, so a line is one path rather than
  // two halves meeting wherever the scan happened to reach it
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!marked[i] || visited[i]) continue;
      if (crossings(x, y, marked, width, height) === 1) collect(x, y);
    }
  }

  // then whatever is left, which is closed loops and junction leftovers
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (marked[i] && !visited[i]) collect(x, y);
    }
  }

  return paths;
}

/**
 * Quadratic segments through the midpoints of the polyline: each vertex becomes
 * a control point and each midpoint an anchor, which smooths the pixel
 * staircase without pulling the curve away from the points it was traced from.
 */
function pathData(points, scale, precision = 2) {
  const f = (v) => +(v / scale).toFixed(precision);
  if (points.length === 2) {
    return `M${f(points[0][0])} ${f(points[0][1])}L${f(points[1][0])} ${f(points[1][1])}`;
  }

  let d = `M${f(points[0][0])} ${f(points[0][1])}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [cx, cy] = points[i];
    const [nx, ny] = points[i + 1];
    d += `Q${f(cx)} ${f(cy)} ${f((cx + nx) / 2)} ${f((cy + ny) / 2)}`;
  }
  const last = points[points.length - 1];
  d += `L${f(last[0])} ${f(last[1])}`;
  return d;
}

/** The same midpoint-quadratic curve, drawn into a 2D context. */
export function strokePaths(ctx, paths, scale) {
  for (const points of paths) {
    if (points.length < 2) continue;
    ctx.beginPath();
    ctx.moveTo(points[0][0] * scale, points[0][1] * scale);

    if (points.length === 2) {
      ctx.lineTo(points[1][0] * scale, points[1][1] * scale);
    } else {
      for (let i = 1; i < points.length - 1; i++) {
        const [cx, cy] = points[i];
        const [nx, ny] = points[i + 1];
        ctx.quadraticCurveTo(
          cx * scale,
          cy * scale,
          ((cx + nx) / 2) * scale,
          ((cy + ny) / 2) * scale
        );
      }
      const last = points[points.length - 1];
      ctx.lineTo(last[0] * scale, last[1] * scale);
    }
    ctx.stroke();
  }
}

export function buildSVG(paths, { width, height, scale, stroke, strokeWidth, background }) {
  const body = paths
    .map((points) => `<path d="${pathData(points, scale)}"/>`)
    .join("\n    ");

  const backdrop = background
    ? `\n  <rect width="${width}" height="${height}" fill="${background}"/>`
    : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${backdrop}
  <g fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">
    ${body}
  </g>
</svg>
`;
}
