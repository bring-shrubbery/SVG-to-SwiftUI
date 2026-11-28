import { SVGPathData } from "svg-pathdata";
import {
  arcsToCubics,
  explicitSubpathStarts,
  normalizedPathCommands,
} from "../elementHandlers/pathElementHandler/normalizePath";
import { convert } from "../index";
import { geometryBounds } from "../renderTree/bounds";
import { markerVertices } from "../renderTree/markers";
import { measureGeometryPath } from "../renderTree/pathMetrics";

interface Point {
  x: number;
  y: number;
}

interface Segment {
  from: Point;
  to: Point;
  controls: Point[];
}

/**
 * `M10 50 A40 20 30 0 1 90 50`: the radii are too small for the chord, so SVG
 * scales them by sqrt(1.75) and the arc is exactly half of an ellipse centred
 * on the chord's midpoint, rotated by 30 degrees.
 */
const ROTATED_ARC = "M10 50 A40 20 30 0 1 90 50";
const ELLIPSE = { cx: 50, cy: 50, rx: 40 * Math.sqrt(1.75), ry: 20 * Math.sqrt(1.75), rotation: (30 * Math.PI) / 180 };

function ellipseError(point: Point): number {
  const dx = point.x - ELLIPSE.cx;
  const dy = point.y - ELLIPSE.cy;
  const x = Math.cos(ELLIPSE.rotation) * dx + Math.sin(ELLIPSE.rotation) * dy;
  const y = -Math.sin(ELLIPSE.rotation) * dx + Math.cos(ELLIPSE.rotation) * dy;
  return Math.abs(Math.hypot(x / ELLIPSE.rx, y / ELLIPSE.ry) - 1);
}

function ellipsePoint(theta: number): Point {
  const x = ELLIPSE.rx * Math.cos(theta);
  const y = ELLIPSE.ry * Math.sin(theta);
  return {
    x: ELLIPSE.cx + Math.cos(ELLIPSE.rotation) * x - Math.sin(ELLIPSE.rotation) * y,
    y: ELLIPSE.cy + Math.sin(ELLIPSE.rotation) * x + Math.cos(ELLIPSE.rotation) * y,
  };
}

/** The half ellipse that the arc covers, sampled densely from (10, 50) to (90, 50). */
function referenceArc(samples = 2000): Point[] {
  const start = Math.atan2(20 / ELLIPSE.ry, (-40 * Math.cos(ELLIPSE.rotation)) / ELLIPSE.rx);
  return Array.from({ length: samples + 1 }, (_, index) => ellipsePoint(start + (Math.PI * index) / samples));
}

function cubicAt(segment: Segment, t: number): Point {
  const [c1, c2] = segment.controls as [Point, Point];
  const u = 1 - t;
  return {
    x: u ** 3 * segment.from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t ** 3 * segment.to.x,
    y: u ** 3 * segment.from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t ** 3 * segment.to.y,
  };
}

/** Read the generated Shape of a 100x100 viewBox back into user-space segments, the way Core Graphics draws it. */
function drawnSegments(swift: string): { segments: Segment[]; closes: number; moves: Point[] } {
  const coordinate = (source: string): number => {
    const value = source.trim();
    if (value === "width" || value === "height") return 100;
    return Number.parseFloat(value) * (/\*(width|height)$/.test(value) ? 100 : 1);
  };
  const points = (line: string): Point[] =>
    [...line.matchAll(/CGPoint\(x: ([^,]+), y: ([^)]+)\)/g)].map((match) => ({
      x: coordinate(match[1]!),
      y: coordinate(match[2]!),
    }));

  const segments: Segment[] = [];
  const moves: Point[] = [];
  let closes = 0;
  let current: Point = { x: 0, y: 0 };
  let start: Point = current;
  for (const line of swift.split("\n")) {
    const found = points(line);
    if (line.includes(".move(to:")) {
      current = found[0]!;
      start = current;
      moves.push(current);
    } else if (line.includes(".addLine(to:")) {
      segments.push({ from: current, to: found[0]!, controls: [] });
      current = found[0]!;
    } else if (line.includes(".addCurve(to:")) {
      segments.push({ from: current, to: found[0]!, controls: found.slice(1) });
      current = found[0]!;
    } else if (line.includes(".closeSubpath()")) {
      if (Math.hypot(current.x - start.x, current.y - start.y) > 1e-9) {
        segments.push({ from: current, to: start, controls: [] });
      }
      current = start;
      closes += 1;
    }
  }
  return { segments, closes, moves };
}

function svg(d: string, attributes = ""): string {
  return `<svg viewBox="0 0 100 100" width="100" height="100"><path d="${d}"${attributes}/></svg>`;
}

function key(point: Point): string {
  return `${point.x.toFixed(4)},${point.y.toFixed(4)}`;
}

/** Signed area of each drawn subpath (curves sampled); opposite signs mean opposite winding. */
function subpathAreas(swift: string): number[] {
  const areas: number[] = [];
  let points: Point[] = [];
  const flush = () => {
    if (points.length > 2) {
      let area = 0;
      points.forEach((point, index) => {
        const next = points[(index + 1) % points.length]!;
        area += point.x * next.y - next.x * point.y;
      });
      areas.push(area / 2);
    }
    points = [];
  };
  for (const line of swift.split("\n")) {
    if (line.includes(".move(to:")) flush();
    const { segments, moves } = drawnSegments(line);
    if (moves.length > 0) points.push(moves[0]!);
    for (const segment of segments) {
      if (segment.controls.length === 2) {
        // drawnSegments starts each single line at the origin, so rebuild the curve from the last point.
        const from = points[points.length - 1]!;
        for (const t of [0.25, 0.5, 0.75]) points.push(cubicAt({ ...segment, from }, t));
      }
      points.push(segment.to);
    }
  }
  flush();
  return areas;
}

/** Undirected edges, so a reversed subpath compares equal to the authored one. */
function edges(segments: Segment[]): string[] {
  return segments.map((segment) => [key(segment.from), key(segment.to)].sort().join(" - ")).sort();
}

describe("arcs with an x-axis rotation", () => {
  test("the generated Shape follows the rotated ellipse between the authored end points", () => {
    const { segments } = drawnSegments(convert(svg(ROTATED_ARC)));
    expect(segments.length).toBeGreaterThan(0);
    const ends = [key(segments[0]!.from), key(segments[segments.length - 1]!.to)].sort();
    expect(ends).toEqual([key({ x: 10, y: 50 }), key({ x: 90, y: 50 })]);
    for (const segment of segments) {
      expect(segment.controls).toHaveLength(2);
      for (const t of [0, 0.25, 0.5, 0.75, 1]) {
        const point = cubicAt(segment, t);
        expect(ellipseError(point)).toBeLessThan(2e-3);
        expect(point.y).toBeLessThan(50 + 1e-6);
      }
    }
  });

  test("an even-odd path with rotated arcs keeps both ellipses", () => {
    const outer = "M10 50 A40 20 30 0 1 90 50 A40 20 30 0 1 10 50 Z";
    const inner = "M40 50 A10 5 30 0 1 60 50 A10 5 30 0 1 40 50 Z";
    const swift = convert(svg(`${outer} ${inner}`, ' fill-rule="evenodd"'));
    const { segments, closes } = drawnSegments(swift);
    expect(closes).toBe(2);
    // SwiftUI fills non-zero, so the hole must wind against the outer ellipse.
    const areas = subpathAreas(swift);
    expect(areas).toHaveLength(2);
    expect(Math.sign(areas[0]!)).toBe(-Math.sign(areas[1]!));
    const onInner = (point: Point) =>
      ellipseError({ x: ELLIPSE.cx + (point.x - 50) * 4, y: ELLIPSE.cy + (point.y - 50) * 4 });
    for (const segment of segments.filter((item) => item.controls.length === 2)) {
      const point = cubicAt(segment, 0.5);
      expect(Math.min(ellipseError(point), onInner(point))).toBeLessThan(2e-3);
    }
  });

  test("normalized commands end every arc on its authored point", () => {
    const commands = normalizedPathCommands(ROTATED_ARC);
    expect(commands.every((command) => command.type !== SVGPathData.ARC)).toBe(true);
    const last = commands[commands.length - 1]!;
    expect(last).toMatchObject({ type: SVGPathData.CURVE_TO, x: 90, y: 50 });
  });

  test("degenerate arcs follow the SVG rules", () => {
    const zeroRadius = arcsToCubics(new SVGPathData("M0 0 A0 5 0 0 1 10 10").toAbs().commands);
    expect(zeroRadius[1]).toMatchObject({ type: SVGPathData.LINE_TO, x: 10, y: 10 });
    const samePoint = arcsToCubics(new SVGPathData("M5 5 A4 4 0 0 1 5 5 L9 9").toAbs().commands);
    expect(samePoint.map((command) => command.type)).toEqual([SVGPathData.MOVE_TO, SVGPathData.LINE_TO]);
  });

  test("an even-odd path keeps its hole when the hole contains an arc that is omitted", () => {
    // svg-pathdata's own conversion threw on the same-point arc, and the hole was lost in the fallback.
    const swift = convert(svg("M10 10 H90 V90 H10 Z M30 30 A5 5 0 0 1 30 30 H70 V70 H30 Z", ' fill-rule="evenodd"'));
    const areas = subpathAreas(swift);
    expect(areas).toHaveLength(2);
    expect(Math.sign(areas[0]!)).toBe(-Math.sign(areas[1]!));
  });

  test("an arc right after a close path starts at the subpath's initial point", () => {
    // From (10, 10) to (50, 50) with radius 20: the radii are scaled up to a half circle around (30, 30).
    const commands = normalizedPathCommands("M10 10 L50 10 L50 50 Z A20 20 0 0 1 50 50");
    const curves = commands.slice(4);
    expect(curves.length).toBeGreaterThan(0);
    let from: Point = { x: 10, y: 10 };
    for (const curve of curves) {
      if (curve.type !== SVGPathData.CURVE_TO) throw new Error("expected only curves after the close path");
      const controls = [
        { x: curve.x1, y: curve.y1 },
        { x: curve.x2, y: curve.y2 },
      ];
      const middle = cubicAt({ from, to: { x: curve.x, y: curve.y }, controls }, 0.5);
      expect(Math.hypot(middle.x - 30, middle.y - 30)).toBeCloseTo(Math.hypot(20, 20), 1);
      from = { x: curve.x, y: curve.y };
    }
    expect(from).toEqual({ x: 50, y: 50 });
  });

  test("path metrics measure the rotated ellipse", () => {
    const reference = referenceArc();
    let expected = 0;
    for (let index = 1; index < reference.length; index++) {
      expected += Math.hypot(
        reference[index]!.x - reference[index - 1]!.x,
        reference[index]!.y - reference[index - 1]!.y,
      );
    }
    const metrics = measureGeometryPath({ type: "path", d: ROTATED_ARC });
    const last = metrics.points[metrics.points.length - 1]!;
    expect(last.x).toBeCloseTo(90, 6);
    expect(last.y).toBeCloseTo(50, 6);
    expect(Math.abs(metrics.length - expected) / expected).toBeLessThan(2e-3);
    for (const point of metrics.points) expect(ellipseError(point)).toBeLessThan(2e-3);
  });

  test("marker directions are the ellipse tangents", () => {
    const reference = referenceArc(200000);
    const angle = (from: Point, to: Point) => (Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI;
    const vertices = markerVertices({ type: "path", d: ROTATED_ARC });
    expect(vertices).toHaveLength(2);
    expect(vertices[0]!.angle).toBeCloseTo(angle(reference[0]!, reference[1]!), 1);
    expect(vertices[1]!.angle).toBeCloseTo(
      angle(reference[reference.length - 2]!, reference[reference.length - 1]!),
      1,
    );
  });

  // Bounds do not go through the arc conversion and were already right; this guards them.
  test("geometry bounds cover the rotated ellipse", () => {
    const reference = referenceArc();
    const xs = reference.map((point) => point.x);
    const ys = reference.map((point) => point.y);
    const bounds = geometryBounds({ type: "path", d: ROTATED_ARC })!;
    expect(bounds.x).toBeCloseTo(Math.min(...xs), 1);
    expect(bounds.y).toBeCloseTo(Math.min(...ys), 1);
    expect(bounds.x + bounds.width).toBeCloseTo(Math.max(...xs), 1);
    expect(bounds.y + bounds.height).toBeCloseTo(Math.max(...ys), 1);
  });
});

describe("segments after a close path without a new M", () => {
  test("the implied subpath start is written out", () => {
    const commands = explicitSubpathStarts(new SVGPathData("M10 10 L20 20 Z l20 -10 z M1 1 L2 2").toAbs().commands);
    expect(commands.map((command) => command.type)).toEqual([
      SVGPathData.MOVE_TO,
      SVGPathData.LINE_TO,
      SVGPathData.CLOSE_PATH,
      SVGPathData.MOVE_TO,
      SVGPathData.LINE_TO,
      SVGPathData.CLOSE_PATH,
      SVGPathData.MOVE_TO,
      SVGPathData.LINE_TO,
    ]);
    expect(commands[3]).toMatchObject({ x: 10, y: 10 });
    expect(commands[4]).toMatchObject({ x: 30, y: 0 });

    const repeatedClose = explicitSubpathStarts(new SVGPathData("M0 0 L1 1 Z Z L2 2").toAbs().commands);
    expect(repeatedClose.map((command) => command.type)).toEqual([
      SVGPathData.MOVE_TO,
      SVGPathData.LINE_TO,
      SVGPathData.CLOSE_PATH,
      SVGPathData.CLOSE_PATH,
      SVGPathData.MOVE_TO,
      SVGPathData.LINE_TO,
    ]);
  });

  test("a leading subpath that draws nothing does not decide the winding", () => {
    // "M Z" then a counter-clockwise triangle: the triangle is still turned clockwise, as with an explicit M.
    const implied = subpathAreas(convert(svg("M10 10 Z L10 40 L40 40 Z")));
    const explicit = subpathAreas(convert(svg("M10 10 L10 40 L40 40 Z")));
    expect(explicit).toHaveLength(1);
    expect(explicit[0]!).toBeGreaterThan(0);
    expect(implied).toEqual(explicit);
  });

  test("the segment starts at the closed subpath's initial point", () => {
    const { segments, closes } = drawnSegments(convert(svg("M10 10 L20 20 Z l20 -10")));
    expect(closes).toBe(1);
    expect(edges(segments)).toEqual(
      edges([
        { from: { x: 10, y: 10 }, to: { x: 20, y: 20 }, controls: [] },
        { from: { x: 20, y: 20 }, to: { x: 10, y: 10 }, controls: [] },
        { from: { x: 10, y: 10 }, to: { x: 30, y: 0 }, controls: [] },
      ]),
    );
  });

  test("a reversed path keeps both closed subpaths", () => {
    // The first triangle is counter-clockwise, so the whole path is reversed.
    const { segments, closes } = drawnSegments(convert(svg("M10 10 L10 40 L40 40 Z l30 0 l0 30 z")));
    const triangle = (a: Point, b: Point, c: Point): Segment[] => [
      { from: a, to: b, controls: [] },
      { from: b, to: c, controls: [] },
      { from: c, to: a, controls: [] },
    ];
    expect(closes).toBe(2);
    expect(edges(segments)).toEqual(
      edges([
        ...triangle({ x: 10, y: 10 }, { x: 10, y: 40 }, { x: 40, y: 40 }),
        ...triangle({ x: 10, y: 10 }, { x: 40, y: 10 }, { x: 40, y: 40 }),
      ]),
    );
  });

  test("an even-odd path keeps a hole that starts after a close path", () => {
    const swift = convert(svg("M10 10 H90 V90 H10 Z m20 20 h40 v40 h-40 z l-5 -5", ' fill-rule="evenodd"'));
    const { segments, closes } = drawnSegments(swift);
    expect(closes).toBe(2);
    const areas = subpathAreas(swift);
    expect(Math.sign(areas[0]!)).toBe(-Math.sign(areas[1]!));
    expect(edges(segments)).toContain([key({ x: 30, y: 30 }), key({ x: 25, y: 25 })].sort().join(" - "));
    expect(segments).toHaveLength(9);
  });
});
