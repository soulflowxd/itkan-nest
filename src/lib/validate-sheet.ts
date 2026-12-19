import type { NestPlacement, NestPoint } from './reference/nesting';
import { holeFlags } from './reference/cut-edges.js';
import { sanitizeLoopPoints } from './reference/geometry/loop-hierarchy.js';
import { settingsErrors, usedAreas, type SheetSettings } from './materials.js';

const EPS = 2e-6; // DXF coordinates are written to six decimal places in inches.
const cross = (a: NestPoint, b: NestPoint, c: NestPoint) => (b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
function onSegment(p: NestPoint, a: NestPoint, b: NestPoint) {
  return Math.abs(cross(a,b,p)) < 1e-10 && p.x >= Math.min(a.x,b.x)-1e-10 && p.x <= Math.max(a.x,b.x)+1e-10 && p.y >= Math.min(a.y,b.y)-1e-10 && p.y <= Math.max(a.y,b.y)+1e-10;
}
function intersects(a: NestPoint, b: NestPoint, c: NestPoint, d: NestPoint): boolean {
  if (Math.max(a.x,b.x) < Math.min(c.x,d.x)-1e-10 || Math.max(c.x,d.x) < Math.min(a.x,b.x)-1e-10 || Math.max(a.y,b.y) < Math.min(c.y,d.y)-1e-10 || Math.max(c.y,d.y) < Math.min(a.y,b.y)-1e-10) return false;
  const ca=cross(a,b,c), da=cross(a,b,d), ac=cross(c,d,a), bc=cross(c,d,b);
  return (ca*da < 0 && ac*bc < 0) || onSegment(a,c,d) || onSegment(b,c,d) || onSegment(c,a,b) || onSegment(d,a,b);
}
function inside(p: NestPoint, polygon: NestPoint[]): boolean {
  let contained = false;
  for (let i=0,j=polygon.length-1;i<polygon.length;j=i++) {
    const a=polygon[i],b=polygon[j];
    if (onSegment(p,a,b)) return true;
    if ((a.y>p.y)!==(b.y>p.y) && p.x < (b.x-a.x)*(p.y-a.y)/(b.y-a.y)+a.x) contained=!contained;
  }
  return contained;
}
function pointDistance(p: NestPoint,a: NestPoint,b: NestPoint) {
  const dx=b.x-a.x,dy=b.y-a.y,l=dx*dx+dy*dy;
  const t=l ? Math.max(0,Math.min(1,((p.x-a.x)*dx+(p.y-a.y)*dy)/l)) : 0;
  return Math.hypot(p.x-a.x-t*dx,p.y-a.y-t*dy);
}
function segmentDistance(a: NestPoint,b: NestPoint,c: NestPoint,d: NestPoint) {
  if (intersects(a,b,c,d)) return 0;
  return Math.min(pointDistance(a,c,d),pointDistance(b,c,d),pointDistance(c,a,b),pointDistance(d,a,b));
}
export function polygonArea(points: NestPoint[]) {
  return Math.abs(points.reduce((sum,a,i) => {const b=points[(i+1)%points.length];return sum+a.x*b.y-b.x*a.y;},0))/2;
}
export function validateOutline(loops: NestPoint[][]): string[] {
  const errors: string[]=[];
  const clean = loops.map(sanitizeLoopPoints);
  if (!clean.length || clean.some(l => l.length < 3 || l.some(p => !Number.isFinite(p.x)||!Number.isFinite(p.y)) || polygonArea(l) < 1e-10)) return ['The file contains an invalid or zero-area contour.'];
  // The reference packer uses one outer footprint. Keep disconnected designs explicit.
  const flags=holeFlags(clean);
  if (flags.filter(f=>!f).length !== 1) errors.push('Import one connected part per file. Separate disconnected contours or islands into individual files.');
  for (const loop of clean) {
    for (let i=0;i<loop.length;i++) for (let j=i+2;j<loop.length;j++) {
      if (i===0 && j===loop.length-1) continue;
      if (intersects(loop[i],loop[(i+1)%loop.length],loop[j],loop[(j+1)%loop.length])) return [...errors,'A cut contour intersects itself. Repair the drawing before importing.'];
    }
  }
  for (let i=0;i<clean.length;i++) for(let j=i+1;j<clean.length;j++) {
    for(let a=0;a<clean[i].length;a++) for(let b=0;b<clean[j].length;b++) if(intersects(clean[i][a],clean[i][(a+1)%clean[i].length],clean[j][b],clean[j][(b+1)%clean[j].length])) return [...errors,'Cut contours cross or touch. Repair the drawing before importing.'];
  }
  return errors;
}
/**
 * One loop of an outline, in the outline's own coordinates, with its segments
 * as (ax, ay, bx, by, minX, minY, maxX, maxY) rows sorted by minX. Placing a
 * part only translates its outline, so this is worked out once per outline and
 * shared by every placement and every candidate spot that uses it.
 */
type PreparedLoop = { points: NestPoint[]; minX: number; minY: number; maxX: number; maxY: number; segments: Float64Array };
type PreparedOutline = { outer: PreparedLoop[]; holes: PreparedLoop[] };
const preparedOutlines = new WeakMap<NestPoint[][], PreparedOutline>();

function prepareLoop(points: NestPoint[]): PreparedLoop {
  const rows: number[][] = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    rows.push([a.x, a.y, b.x, b.y, Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)]);
    minX = Math.min(minX, a.x); minY = Math.min(minY, a.y); maxX = Math.max(maxX, a.x); maxY = Math.max(maxY, a.y);
  }
  rows.sort((r, s) => r[4] - s[4]);
  return { points, minX, minY, maxX, maxY, segments: Float64Array.from(rows.flat()) };
}

function prepared(outline: NestPoint[][]): PreparedOutline {
  let entry = preparedOutlines.get(outline);
  if (!entry) {
    const flags = holeFlags(outline);
    entry = {
      outer: outline.filter((_, i) => !flags[i]).map(prepareLoop),
      holes: outline.filter((_, i) => flags[i]).map(prepareLoop),
    };
    preparedOutlines.set(outline, entry);
  }
  return entry;
}

// Numeric twins of cross/onSegment/intersects/pointDistance above, on
// coordinates already translated, so pruned pair tests allocate nothing.
const crossN = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => (bx-ax)*(cy-ay)-(by-ay)*(cx-ax);
function onSegmentN(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  return Math.abs(crossN(ax,ay,bx,by,px,py)) < 1e-10 && px >= Math.min(ax,bx)-1e-10 && px <= Math.max(ax,bx)+1e-10 && py >= Math.min(ay,by)-1e-10 && py <= Math.max(ay,by)+1e-10;
}
function pointDistanceN(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx=bx-ax,dy=by-ay,l=dx*dx+dy*dy;
  const t=l ? Math.max(0,Math.min(1,((px-ax)*dx+(py-ay)*dy)/l)) : 0;
  return Math.hypot(px-ax-t*dx,py-ay-t*dy);
}
function segmentDistanceN(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number) {
  const apart = Math.max(ax,bx) < Math.min(cx,dx)-1e-10 || Math.max(cx,dx) < Math.min(ax,bx)-1e-10 || Math.max(ay,by) < Math.min(cy,dy)-1e-10 || Math.max(cy,dy) < Math.min(ay,by)-1e-10;
  if (!apart) {
    const ca=crossN(ax,ay,bx,by,cx,cy), da=crossN(ax,ay,bx,by,dx,dy), ac=crossN(cx,cy,dx,dy,ax,ay), bc=crossN(cx,cy,dx,dy,bx,by);
    if ((ca*da < 0 && ac*bc < 0) || onSegmentN(ax,ay,cx,cy,dx,dy) || onSegmentN(bx,by,cx,cy,dx,dy) || onSegmentN(cx,cy,ax,ay,bx,by) || onSegmentN(dx,dy,ax,ay,bx,by)) return 0;
  }
  return Math.min(pointDistanceN(ax,ay,cx,cy,dx,dy),pointDistanceN(bx,by,cx,cy,dx,dy),pointDistanceN(cx,cy,ax,ay,bx,by),pointDistanceN(dx,dy,ax,ay,bx,by));
}
function insideN(px: number, py: number, loop: PreparedLoop, ox: number, oy: number): boolean {
  const polygon = loop.points;
  let contained = false;
  for (let i=0,j=polygon.length-1;i<polygon.length;j=i++) {
    const ax=polygon[i].x+ox, ay=polygon[i].y+oy, bx=polygon[j].x+ox, by=polygon[j].y+oy;
    if (onSegmentN(px,py,ax,ay,bx,by)) return true;
    if ((ay>py)!==(by>py) && px < (bx-ax)*(py-ay)/(by-ay)+ax) contained=!contained;
  }
  return contained;
}

/**
 * Whether any segment of `a` (shifted by oa) and any of `b` (shifted by ob)
 * satisfy `tooClose`. Only pairs whose boxes come within `reach` of each other
 * are measured: any pair further apart is at least that far apart, and
 * `reach` is at least the largest distance `tooClose` can reject.
 */
function anyCloseSegments(a: PreparedLoop, oax: number, oay: number, b: PreparedLoop, obx: number, oby: number, reach: number, tooClose: (distance: number) => boolean) {
  const A = a.segments, B = b.segments;
  // B's box in A's frame, grown by reach, and A's in B's.
  const bMinX = b.minX+obx-oax-reach, bMaxX = b.maxX+obx-oax+reach, bMinY = b.minY+oby-oay-reach, bMaxY = b.maxY+oby-oay+reach;
  const aMinX = a.minX+oax-obx-reach, aMaxX = a.maxX+oax-obx+reach, aMinY = a.minY+oay-oby-reach, aMaxY = a.maxY+oay-oby+reach;
  const near: number[] = [];
  for (let j = 0; j < B.length; j += 8) {
    if (B[j+4] > aMaxX) break;
    if (B[j+6] < aMinX || B[j+5] > aMaxY || B[j+7] < aMinY) continue;
    near.push(j);
  }
  if (!near.length) return false;
  const dx = obx - oax, dy = oby - oay;
  for (let i = 0; i < A.length; i += 8) {
    if (A[i+4] > bMaxX) break;
    if (A[i+6] < bMinX || A[i+5] > bMaxY || A[i+7] < bMinY) continue;
    const loX = A[i+4]-reach, hiX = A[i+6]+reach, loY = A[i+5]-reach, hiY = A[i+7]+reach;
    for (const j of near) {
      if (B[j+4]+dx > hiX) break;
      if (B[j+6]+dx < loX || B[j+5]+dy > hiY || B[j+7]+dy < loY) continue;
      const distance = segmentDistanceN(A[i]+oax,A[i+1]+oay,A[i+2]+oax,A[i+3]+oay,B[j]+obx,B[j+1]+oby,B[j+2]+obx,B[j+3]+oby);
      if (tooClose(distance)) return true;
    }
  }
  return false;
}

/** insideHoleWithClearance, on prepared loops. */
function insideHoleWithClearanceN(outer: PreparedLoop, ox: number, oy: number, hole: PreparedLoop, hx: number, hy: number, gap: number): boolean {
  // A point beyond the hole's box by more than the on-edge tolerance is outside it.
  if (outer.minX+ox < hole.minX+hx-1e-9 || outer.maxX+ox > hole.maxX+hx+1e-9 || outer.minY+oy < hole.minY+hy-1e-9 || outer.maxY+oy > hole.maxY+hy+1e-9) return false;
  if (!outer.points.every(point => insideN(point.x+ox, point.y+oy, hole, hx, hy))) return false;
  const limit = Math.max(gap-EPS, EPS);
  return !anyCloseSegments(outer, ox, oy, hole, hx, hy, Math.max(limit, 1e-9), distance => distance < limit);
}

/** Exact pair check shared by nesting and the final DXF export gate. */
export function placementsConflict(p: NestPlacement, other: NestPlacement, gap: number): boolean {
  if(p.x>other.x+other.width+gap || other.x>p.x+p.width+gap || p.y>other.y+other.height+gap || other.y>p.y+p.height+gap) return false;
  const mine = prepared(p.outline), theirs = prepared(other.outline);
  if(mine.outer.some(a=>theirs.holes.some(h=>insideHoleWithClearanceN(a,p.x,p.y,h,other.x,other.y,gap))) || theirs.outer.some(a=>mine.holes.some(h=>insideHoleWithClearanceN(a,other.x,other.y,h,p.x,p.y,gap)))) return false;
  const reach = Math.max(gap, 0) + 1e-9;
  for(const a of mine.outer) for(const b of theirs.outer) {
    const boxesMeet = !(a.minX+p.x > b.maxX+other.x+1e-9 || b.minX+other.x > a.maxX+p.x+1e-9 || a.minY+p.y > b.maxY+other.y+1e-9 || b.minY+other.y > a.maxY+p.y+1e-9);
    if(boxesMeet && (insideN(a.points[0].x+p.x,a.points[0].y+p.y,b,other.x,other.y) || insideN(b.points[0].x+other.x,b.points[0].y+other.y,a,p.x,p.y))) return true;
    if(anyCloseSegments(a,p.x,p.y,b,other.x,other.y,reach,distance=>distance<=1e-10 || distance<gap-EPS)) return true;
  }
  return false;
}
export function validateSheet(placements: NestPlacement[], settings: SheetSettings, sheetIndex=0): string[] {
  const errors = settingsErrors(settings);
  if (errors.length) return errors;
  const polygons=placements.map(p => {
    const flags=holeFlags(p.outline);
    return p.outline.filter((_,i)=>!flags[i]).map(l=>l.map(v=>({x:v.x+p.x,y:v.y+p.y})));
  });
  for (let i=0;i<placements.length;i++) {
    const p=placements[i];
    const points=p.outline.flat().map(v=>({x:v.x+p.x,y:v.y+p.y}));
    if (!points.length || ![p.x,p.y,p.width,p.height].every(Number.isFinite) || points.some(v=>!Number.isFinite(v.x)||!Number.isFinite(v.y))) {errors.push(`${p.label}: invalid coordinates.`);continue;}
    if (points.some(v=>v.x<settings.marginIn-EPS||v.y<settings.marginIn-EPS||v.x>settings.widthIn-settings.marginIn+EPS||v.y>settings.heightIn-settings.marginIn+EPS)) errors.push(`${p.label}: outside the sheet margin.`);
    for (const area of usedAreas(settings,sheetIndex)) {
      const blocked=[{x:area.x,y:area.y},{x:area.x+area.width,y:area.y},{x:area.x+area.width,y:area.y+area.height},{x:area.x,y:area.y+area.height}];
      let invalid=false;
      for (const polygon of polygons[i]) {
        if (inside(polygon[0],blocked)||inside(blocked[0],polygon)) invalid=true;
        for(let a=0;a<polygon.length&&!invalid;a++)for(let b=0;b<blocked.length;b++) {
          const distance=segmentDistance(polygon[a],polygon[(a+1)%polygon.length],blocked[b],blocked[(b+1)%blocked.length]);
          if(distance<=EPS||distance<settings.gapIn-EPS){invalid=true;break;}
        }
      }
      if(invalid)errors.push(`${p.label}: overlaps a marked used area or its spacing.`);
    }
    for (let j=0;j<i;j++) if(placementsConflict(p,placements[j],settings.gapIn)) errors.push(`${p.label} and ${placements[j].label}: overlap or insufficient spacing.`);
  }
  return errors;
}
