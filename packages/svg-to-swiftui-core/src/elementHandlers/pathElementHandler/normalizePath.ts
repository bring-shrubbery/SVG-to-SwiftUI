import { SVGPathData } from "svg-pathdata";
import type { SVGCommand } from "svg-pathdata/lib/types";

import { arcToCubicCurves } from "./arcToCubicBezier";

/**
 * Replace every elliptical arc in absolute path commands with cubic curves.
 *
 * svg-pathdata 6 ships its own `aToC()`, but it places arcs with a non-zero
 * x-axis-rotation wrongly, so the arcs go through the converter that the Swift
 * generator already uses.
 */
export function arcsToCubics(commands: SVGCommand[]): SVGCommand[] {
  const result: SVGCommand[] = [];
  let currentX = 0;
  let currentY = 0;
  let startX = 0;
  let startY = 0;

  for (const command of commands) {
    if (command.type === SVGPathData.ARC) {
      const { x, y } = command;
      if (command.rX === 0 || command.rY === 0) {
        // SVG renders an arc with a zero radius as a straight line.
        result.push({ type: SVGPathData.LINE_TO, relative: false, x, y });
      } else {
        // An arc whose end points coincide is omitted, so it yields no curves.
        const curves = arcToCubicCurves({
          x1: currentX,
          y1: currentY,
          rx: command.rX,
          ry: command.rY,
          xAxisRotation: command.xRot,
          largeArc: command.lArcFlag !== 0,
          sweep: command.sweepFlag !== 0,
          x2: x,
          y2: y,
        });
        curves.forEach((curve, index) => {
          // End the last curve on the authored point, not on a rounded one.
          const last = index === curves.length - 1;
          result.push({
            type: SVGPathData.CURVE_TO,
            relative: false,
            x1: curve.x1,
            y1: curve.y1,
            x2: curve.x2,
            y2: curve.y2,
            x: last ? x : curve.x,
            y: last ? y : curve.y,
          });
        });
      }
      currentX = x;
      currentY = y;
      continue;
    }

    result.push(command);
    if (command.type === SVGPathData.CLOSE_PATH) {
      currentX = startX;
      currentY = startY;
      continue;
    }
    if (command.type === SVGPathData.HORIZ_LINE_TO) currentX = command.x;
    else if (command.type === SVGPathData.VERT_LINE_TO) currentY = command.y;
    else {
      currentX = command.x;
      currentY = command.y;
    }
    if (command.type === SVGPathData.MOVE_TO) {
      startX = currentX;
      startY = currentY;
    }
  }

  return result;
}

/**
 * Give every subpath its own MOVE_TO.
 *
 * After a close path, SVG starts the next subpath at the closed subpath's
 * initial point without needing an `M`. Code that splits or reverses subpaths
 * relies on one MOVE_TO per subpath, so the implied one is written out.
 */
export function explicitSubpathStarts(commands: SVGCommand[]): SVGCommand[] {
  const result: SVGCommand[] = [];
  let startX = 0;
  let startY = 0;

  commands.forEach((command, index) => {
    result.push(command);
    if (command.type === SVGPathData.MOVE_TO) {
      startX = command.x;
      startY = command.y;
      return;
    }
    if (command.type !== SVGPathData.CLOSE_PATH) return;
    const next = commands[index + 1];
    if (next && next.type !== SVGPathData.MOVE_TO && next.type !== SVGPathData.CLOSE_PATH) {
      result.push({ type: SVGPathData.MOVE_TO, relative: false, x: startX, y: startY });
    }
  });

  return result;
}

/**
 * Absolute path commands reduced to move, line, cubic, quadratic and close:
 * H and V become lines, S and T become full curves, arcs become cubics.
 */
export function normalizedPathCommands(d: string): SVGCommand[] {
  const commands = new SVGPathData(d).toAbs().normalizeHVZ(false, true, true).normalizeST().commands;
  return arcsToCubics(commands);
}
