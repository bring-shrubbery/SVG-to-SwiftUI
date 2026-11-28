import type { ElementNode } from "svg-parser";
import { SVGPathData } from "svg-pathdata";
import type { SVGCommand } from "svg-pathdata/lib/types";

import type { SVGPathAttributes } from "../../svgTypes";
import type { TranspilerOptions } from "../../types";
import type { SwiftGenerator } from "../types";
import { arcToCubicCurves } from "./arcToCubicBezier";
import { generateClosePathSwift } from "./closePathGenerator";
import { generateCubicCurveSwift } from "./cubicCurveGenerator";
import { generateLineToSwift } from "./lineToGenerator";
import { generateMoveToSwift } from "./moveToGenerator";
import { explicitSubpathStarts, normalizedPathCommands } from "./normalizePath";
import { generateQuadCurveSwift } from "./quadCurveGenerator";

// ---------------------------------------------------------------------------
// Winding normalization: ensure the dominant (first) subpath is CW, matching
// CGPath.addRect/addEllipse natural winding, so overlapping elements don't
// create unwanted holes under the non-zero (winding) fill rule.
// Relative winding between subpaths within an element is preserved.
// ---------------------------------------------------------------------------

interface SimplePoint {
  x: number;
  y: number;
}

/**
 * Compute the signed area of a subpath using the shoelace formula.
 * Uses normalized commands (M, L, C, Q, Z only — absolute coords).
 * Samples bezier curves at intermediate points for accuracy.
 * Positive = CW in screen coords (y-down), Negative = CCW.
 */
function computeSubpathSignedArea(commands: SVGCommand[]): number {
  const points: SimplePoint[] = [];
  let curX = 0;
  let curY = 0;

  for (const cmd of commands) {
    switch (cmd.type) {
      case SVGPathData.MOVE_TO:
        curX = cmd.x;
        curY = cmd.y;
        points.push({ x: curX, y: curY });
        break;
      case SVGPathData.LINE_TO:
        curX = cmd.x;
        curY = cmd.y;
        points.push({ x: curX, y: curY });
        break;
      case SVGPathData.CURVE_TO: {
        const x0 = curX,
          y0 = curY;
        for (const t of [0.25, 0.5, 0.75]) {
          const mt = 1 - t;
          const px = mt * mt * mt * x0 + 3 * mt * mt * t * cmd.x1 + 3 * mt * t * t * cmd.x2 + t * t * t * cmd.x;
          const py = mt * mt * mt * y0 + 3 * mt * mt * t * cmd.y1 + 3 * mt * t * t * cmd.y2 + t * t * t * cmd.y;
          points.push({ x: px, y: py });
        }
        curX = cmd.x;
        curY = cmd.y;
        points.push({ x: curX, y: curY });
        break;
      }
      case SVGPathData.QUAD_TO: {
        const x0 = curX,
          y0 = curY;
        for (const t of [0.25, 0.5, 0.75]) {
          const mt = 1 - t;
          const px = mt * mt * x0 + 2 * mt * t * cmd.x1 + t * t * cmd.x;
          const py = mt * mt * y0 + 2 * mt * t * cmd.y1 + t * t * cmd.y;
          points.push({ x: px, y: py });
        }
        curX = cmd.x;
        curY = cmd.y;
        points.push({ x: curX, y: curY });
        break;
      }
      case SVGPathData.CLOSE_PATH:
        break;
    }
  }

  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const j = (i + 1) % points.length;
    area += points[i]!.x * points[j]!.y;
    area -= points[j]!.x * points[i]!.y;
  }
  return area / 2;
}

/**
 * Reverse a subpath's commands so CW becomes CCW and vice versa.
 * Input: normalized commands (only M, L, C, Q, Z — absolute coords).
 */
function reverseSubpath(commands: SVGCommand[]): SVGCommand[] {
  if (commands.length <= 1) return commands;

  const hasClose = commands[commands.length - 1]?.type === SVGPathData.CLOSE_PATH;
  const drawCmds = hasClose ? commands.slice(1, -1) : commands.slice(1);
  const firstMove = commands[0]!;
  if (firstMove.type !== SVGPathData.MOVE_TO) return commands;

  let curX = firstMove.x;
  let curY = firstMove.y;
  const trail: SimplePoint[] = [{ x: curX, y: curY }];
  for (const cmd of drawCmds) {
    if ("x" in cmd && "y" in cmd) {
      curX = cmd.x as number;
      curY = cmd.y as number;
    }
    trail.push({ x: curX, y: curY });
  }

  const result: SVGCommand[] = [
    { type: SVGPathData.MOVE_TO, relative: false, x: trail[trail.length - 1]!.x, y: trail[trail.length - 1]!.y },
  ];

  for (let i = drawCmds.length - 1; i >= 0; i--) {
    const cmd = drawCmds[i]!;
    const toPt = trail[i]!;

    switch (cmd.type) {
      case SVGPathData.LINE_TO:
        result.push({ type: SVGPathData.LINE_TO, relative: false, x: toPt.x, y: toPt.y });
        break;
      case SVGPathData.QUAD_TO:
        result.push({ type: SVGPathData.QUAD_TO, relative: false, x1: cmd.x1, y1: cmd.y1, x: toPt.x, y: toPt.y });
        break;
      case SVGPathData.CURVE_TO:
        result.push({
          type: SVGPathData.CURVE_TO,
          relative: false,
          x1: cmd.x2,
          y1: cmd.y2,
          x2: cmd.x1,
          y2: cmd.y1,
          x: toPt.x,
          y: toPt.y,
        });
        break;
      default:
        result.push({ type: SVGPathData.LINE_TO, relative: false, x: toPt.x, y: toPt.y });
        break;
    }
  }

  if (hasClose) {
    result.push({ type: SVGPathData.CLOSE_PATH });
  }

  return result;
}

// ---------------------------------------------------------------------------
// evenodd → nonzero conversion
//
// SwiftUI's `Path` renders with the non-zero winding rule by default. SVGs
// authored with `fill-rule="evenodd"` express "holes" by drawing nested
// subpaths in the same direction as their parent — even-odd then leaves
// odd-depth regions unfilled. Under non-zero winding, same-direction nested
// subpaths add up to a solid fill (no hole).
//
// To preserve the visual under non-zero we compute each subpath's containment
// depth (how many other subpaths it lies inside) and reverse every subpath at
// an odd depth. After reversal a point inside a nested subpath accumulates a
// winding total of 0, producing the same hole evenodd would have produced.
// ---------------------------------------------------------------------------

/** Split a flat command stream into one subpath per MOVE_TO. */
function splitSubpaths(commands: SVGCommand[]): SVGCommand[][] {
  const subpaths: SVGCommand[][] = [];
  let current: SVGCommand[] = [];
  for (const cmd of commands) {
    if (cmd.type === SVGPathData.MOVE_TO && current.length > 0) {
      subpaths.push(current);
      current = [];
    }
    current.push(cmd);
  }
  if (current.length > 0) subpaths.push(current);
  return subpaths;
}

/** Sample a subpath into a polyline; beziers contribute intermediate points. */
function sampleSubpathPoints(commands: SVGCommand[]): SimplePoint[] {
  const points: SimplePoint[] = [];
  let curX = 0;
  let curY = 0;
  for (const cmd of commands) {
    switch (cmd.type) {
      case SVGPathData.MOVE_TO:
      case SVGPathData.LINE_TO:
        curX = cmd.x;
        curY = cmd.y;
        points.push({ x: curX, y: curY });
        break;
      case SVGPathData.CURVE_TO: {
        const x0 = curX;
        const y0 = curY;
        for (const t of [0.25, 0.5, 0.75]) {
          const mt = 1 - t;
          const px = mt * mt * mt * x0 + 3 * mt * mt * t * cmd.x1 + 3 * mt * t * t * cmd.x2 + t * t * t * cmd.x;
          const py = mt * mt * mt * y0 + 3 * mt * mt * t * cmd.y1 + 3 * mt * t * t * cmd.y2 + t * t * t * cmd.y;
          points.push({ x: px, y: py });
        }
        curX = cmd.x;
        curY = cmd.y;
        points.push({ x: curX, y: curY });
        break;
      }
      case SVGPathData.QUAD_TO: {
        const x0 = curX;
        const y0 = curY;
        for (const t of [0.25, 0.5, 0.75]) {
          const mt = 1 - t;
          const px = mt * mt * x0 + 2 * mt * t * cmd.x1 + t * t * cmd.x;
          const py = mt * mt * y0 + 2 * mt * t * cmd.y1 + t * t * cmd.y;
          points.push({ x: px, y: py });
        }
        curX = cmd.x;
        curY = cmd.y;
        points.push({ x: curX, y: curY });
        break;
      }
      case SVGPathData.CLOSE_PATH:
        break;
    }
  }
  return points;
}

/** Ray-cast point-in-polygon. Polygon is implicitly closed (last → first). */
function pointInPolygon(pt: SimplePoint, polygon: SimplePoint[]): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!;
    const b = polygon[j]!;
    const intersects = a.y > pt.y !== b.y > pt.y && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y || 1e-12) + a.x;
    if (intersects) inside = !inside;
  }
  return inside;
}

/**
 * For each subpath, count how many *other* subpaths contain it — that's its
 * nesting depth. Reverse every subpath at odd depth so a non-zero fill
 * produces the same visual that evenodd would have.
 *
 * Containment is tested by sampling many probe points along subpath i's
 * boundary (edge midpoints of the sampled polyline) and checking what
 * fraction of those probes fall inside subpath j. A single centroid is
 * unreliable for concentric shapes (donut-style geometry), where both
 * subpaths share a centroid; using many boundary probes keeps the test
 * accurate for both Moon-style nesting and centered donuts.
 */
function evenOddToNonZero(commands: SVGCommand[]): SVGCommand[] {
  const subpaths = splitSubpaths(commands);
  if (subpaths.length <= 1) return commands;

  const sampled = subpaths.map(sampleSubpathPoints);

  // Probes: midpoints of every sampled edge of each subpath. These lie on
  // subpath i's boundary, so checking "are most of i's probes inside j?" is
  // a robust containment test independent of where i and j are centered.
  const probes: SimplePoint[][] = sampled.map((pts) => {
    if (pts.length < 2) return [];
    const out: SimplePoint[] = [];
    for (let k = 0; k < pts.length; k++) {
      const a = pts[k]!;
      const b = pts[(k + 1) % pts.length]!;
      out.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    }
    return out;
  });

  const result: SVGCommand[] = [];
  for (let i = 0; i < subpaths.length; i++) {
    let depth = 0;
    const myProbes = probes[i]!;
    if (myProbes.length > 0) {
      for (let j = 0; j < subpaths.length; j++) {
        if (i === j) continue;
        let inside = 0;
        for (const p of myProbes) if (pointInPolygon(p, sampled[j]!)) inside++;
        if (inside * 2 > myProbes.length) depth++;
      }
    }
    if (depth % 2 === 1) {
      result.push(...reverseSubpath(subpaths[i]!));
    } else {
      result.push(...subpaths[i]!);
    }
  }
  return result;
}

/**
 * Check if the first (dominant) subpath is CCW. If so, reverse ALL subpaths
 * to flip their winding while preserving relative winding between them.
 * This makes the dominant subpath CW (matching addRect/addEllipse).
 */
function ensureDominantCW(commands: SVGCommand[]): { commands: SVGCommand[]; reversed: boolean } {
  // Split into subpaths
  const subpaths: SVGCommand[][] = [];
  let current: SVGCommand[] = [];

  for (const cmd of commands) {
    if (cmd.type === SVGPathData.MOVE_TO && current.length > 0) {
      subpaths.push(current);
      current = [];
    }
    current.push(cmd);
  }
  if (current.length > 0) {
    subpaths.push(current);
  }

  if (subpaths.length === 0) return { commands, reversed: false };

  // Check the first subpath's winding. A subpath that is only "M Z" draws
  // nothing, so it does not count as the first one.
  const dominant =
    subpaths.find(
      (subpath) => !(subpath.length > 1 && subpath.slice(1).every((cmd) => cmd.type === SVGPathData.CLOSE_PATH)),
    ) ?? subpaths[0]!;
  const firstArea = computeSubpathSignedArea(dominant);
  if (firstArea >= 0) {
    // Already CW or degenerate — no change needed
    return { commands, reversed: false };
  }

  // First subpath is CCW — reverse ALL subpaths to flip winding
  const result: SVGCommand[] = [];
  for (const subpath of subpaths) {
    result.push(...reverseSubpath(subpath));
  }

  return { commands: result, reversed: true };
}

/**
 * Converts SVG Path element to SwiftUI path string.
 * @param element SVG Path Element
 * @param options Transpiler options
 */
export default function handlePathElement(element: ElementNode, options: TranspilerOptions): string[] {
  const properties = element.properties as unknown;

  if (properties) {
    const props = properties as SVGPathAttributes;

    if (!props.d) {
      throw new Error("Parameter `d` has to be provided on the <path> element!");
    }

    options.lastPathId++;

    const pathData = new SVGPathData(props.d).toAbs();

    // SwiftUI's Path uses non-zero winding by default. When the SVG declares
    // fill-rule="evenodd", reverse odd-depth nested subpaths so that a
    // non-zero fill of the resulting Path produces the same visual as evenodd.
    if (options.fillRule === "evenodd") {
      try {
        const normalized = explicitSubpathStarts(normalizedPathCommands(props.d));
        const converted = evenOddToNonZero(normalized);
        return convertPathToSwift(converted, options);
      } catch {
        // Fall through to untransformed output on arc/normalization failure.
      }
    }

    // For filled paths, normalize winding to CW to match addRect/addEllipse
    if (options.normalizeWindingCW) {
      try {
        // Normalize a copy for winding detection (resolve H/V/S/T/A to M/L/C/Q/Z)
        const forAnalysis = explicitSubpathStarts(normalizedPathCommands(props.d));

        const { commands: cwCommands, reversed } = ensureDominantCW(forAnalysis);

        if (reversed) {
          return convertPathToSwift(cwCommands, options);
        }
      } catch {
        // Fall through to use original commands if normalization fails
      }
    }

    // No reversal needed — use original commands to preserve exact output format
    return convertPathToSwift(pathData.commands, options);
  } else {
    throw new Error("Path element does not have any properties!");
  }
}

/**
 * Converts a list of `SVGCommand`s to SwiftUI Path
 * @param data Path data if SVGCommand[] type.
 * @param options Transpiler options
 */
const convertPathToSwift: SwiftGenerator<SVGCommand[]> = (data, options) => {
  const swiftAccumulator: string[] = [];

  // Track the last quad control point for T (smooth quad) command chaining
  let lastQuadControl: { x: number; y: number } | null = null;
  let currentX = 0;
  let currentY = 0;
  let subpathStartX = 0;
  let subpathStartY = 0;

  for (let i = 0; i < data.length; i++) {
    const el = data[i];

    // Handle data depending on command type.
    switch (el?.type) {
      // Command M
      case SVGPathData.MOVE_TO: {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { type, relative, ...d } = el;
        swiftAccumulator.push(...generateMoveToSwift(d, options));
        currentX = d.x;
        currentY = d.y;
        subpathStartX = d.x;
        subpathStartY = d.y;
        break;
      }
      // Command L
      case SVGPathData.LINE_TO: {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { type, relative, ...d } = el;
        swiftAccumulator.push(...generateLineToSwift(d, options));
        currentX = d.x;
        currentY = d.y;
        break;
      }
      // Command H
      case SVGPathData.HORIZ_LINE_TO: {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { type, relative, ...d } = el;

        swiftAccumulator.push(...generateLineToSwift({ x: d.x, y: currentY }, options));
        currentX = d.x;
        break;
      }
      // Command V
      case SVGPathData.VERT_LINE_TO: {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { type, relative, ...d } = el;

        swiftAccumulator.push(...generateLineToSwift({ x: currentX, y: d.y }, options));
        currentY = d.y;
        break;
      }
      // Command Z
      case SVGPathData.CLOSE_PATH: {
        swiftAccumulator.push(...generateClosePathSwift(null, options));
        currentX = subpathStartX;
        currentY = subpathStartY;
        break;
      }
      // Command Q
      case SVGPathData.QUAD_TO: {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { type, relative, ...d } = el;
        lastQuadControl = { x: d.x1, y: d.y1 };
        swiftAccumulator.push(...generateQuadCurveSwift(d, options));
        currentX = d.x;
        currentY = d.y;
        break;
      }
      // Command T
      case SVGPathData.SMOOTH_QUAD_TO: {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { type, relative, ...d } = el;
        const prevElement = data[i - 1];

        // Reflect the last quad control point around the previous endpoint,
        // or use the current point if previous command is not Q/T
        let x1: number;
        let y1: number;

        if (
          lastQuadControl &&
          (prevElement?.type === SVGPathData.QUAD_TO || prevElement?.type === SVGPathData.SMOOTH_QUAD_TO)
        ) {
          x1 = 2 * currentX - lastQuadControl.x;
          y1 = 2 * currentY - lastQuadControl.y;
        } else {
          x1 = currentX;
          y1 = currentY;
        }

        lastQuadControl = { x: x1, y: y1 };
        swiftAccumulator.push(...generateQuadCurveSwift({ ...d, x1, y1 }, options));
        currentX = d.x;
        currentY = d.y;
        break;
      }
      // Command C
      case SVGPathData.CURVE_TO: {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { type, relative, ...d } = el;
        swiftAccumulator.push(...generateCubicCurveSwift(d, options));
        currentX = d.x;
        currentY = d.y;
        break;
      }
      // Command S
      case SVGPathData.SMOOTH_CURVE_TO: {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { type, relative, ...d } = el;
        const prevElement = data[i - 1];

        // Setup first control point: reflect cp2 of previous C/S,
        // or use current point if previous command is not C/S
        let x1: number;
        let y1: number;

        if (prevElement?.type === SVGPathData.CURVE_TO || prevElement?.type === SVGPathData.SMOOTH_CURVE_TO) {
          x1 = 2 * currentX - prevElement.x2;
          y1 = 2 * currentY - prevElement.y2;
        } else {
          x1 = currentX;
          y1 = currentY;
        }

        const swiftLines = generateCubicCurveSwift({ ...d, x1, y1 }, options);

        swiftAccumulator.push(...swiftLines);
        currentX = d.x;
        currentY = d.y;
        break;
      }
      // Command A
      case SVGPathData.ARC: {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { type, relative, ...d } = el;

        const curves = arcToCubicCurves({
          x1: currentX,
          y1: currentY,
          rx: d.rX,
          ry: d.rY,
          xAxisRotation: d.xRot,
          largeArc: d.lArcFlag !== 0,
          sweep: d.sweepFlag !== 0,
          x2: d.x,
          y2: d.y,
        });

        for (const curve of curves) {
          swiftAccumulator.push(...generateCubicCurveSwift(curve, options));
        }
        currentX = d.x;
        currentY = d.y;
        break;
      }
    }
  }

  return swiftAccumulator;
};
