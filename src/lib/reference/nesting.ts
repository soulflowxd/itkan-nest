/**
 * Raster auto nester.
 *
 * Collision is tested against the real part contour rasterised onto a grid,
 * not against bounding boxes, so a concave part can tuck into another part's
 * concavity, which is the whole point of nesting. Parts with no contour fall
 * back to their bounding rectangle, which behaves like a plain box packer.
 *
 * What collides is the part's FOOTPRINT, everything inside its outer
 * boundary, cutouts included, not just its material. Cutting a part severs
 * every one of its loops, so a neighbour whose material merely threads
 * through the cutouts would be sliced apart on the bed. A part that is mostly
 * hole rasterises to a thin skeleton, and two skeletons interleave without a
 * single cell colliding: tight on screen, impossible to cut. Cutout space is
 * offered to another part only when its whole padded footprint fits inside
 * a cutout. A collision test alone would let skeletal parts interleave.
 *
 * Several packing strategies are run and the best result kept, because none
 * of them wins on every set of parts, see STRATEGIES.
 *
 * Placement is quantised to the grid. Optional free rotation derives angles
 * from geometry and adaptively refines them without a fixed angular increment.
 */

import { convexHull, freeRotationSeeds, refineFreeRotation } from './free-rotation.js';
import { placementsConflict } from '../validate-sheet.js';

export type NestPoint = { x: number; y: number };

/**
 * Closed loops of a part contour, in inches, with the part's bounding box
 * moved to the origin. The loop enclosing the most area is taken as the outer
 * boundary; the rest are cutouts. Order does not matter.
 */
export type NestOutline = NestPoint[][];

export type NestPart = {
  id: string;
  label: string;
  widthIn: number;
  heightIn: number;
  quantity: number;
  /** Job this part belongs to. Echoed onto placements so the nest can be
   *  coloured and labelled by order without the packer knowing what an order is. */
  orderNumber?: string;
  /** The same job's id, carried through so a placement can link to its order. */
  orderId?: string;
  outline?: NestOutline;
};

export type NestPlacement = {
  partId: string;
  label: string;
  sheetIndex: number;
  /** Which physical sheet this landed on; see NestStock.id. */
  sheetId: string;
  /** The job this part is for, carried through from NestPart. */
  orderNumber?: string;
  orderId?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotationDeg: number;
  /**
   * The outline already rotated and normalised to the origin, so drawing a
   * placement is a translate, the view never repeats the rotation math.
   */
  outline: NestOutline;
};

/**
 * A sheet the nester may pack into: a full sheet of fresh stock, or a
 * part-used one from inventory whose remaining area is an arbitrary shape.
 */
export type NestStock = {
  /** Stable id echoed onto every placement, so a caller knows which sheet. */
  id: string;
  widthIn: number;
  heightIn: number;
  /**
   * Loops bounding the still-usable area, in sheet coordinates. Omitted means
   * the whole rectangle is usable, which is what fresh stock is.
   */
  usable?: NestOutline;
  /** Already-used rectangles, measured from the sheet's lower-left corner. */
  blocked?: {x:number;y:number;width:number;height:number}[];
};

export type NestResult = {
  sheetsUsed: number;
  placements: NestPlacement[];
  unplaced: NestPart[];
};

/** Bare sheet edge kept clear of any part. */
const MARGIN_IN = 0.25;
/** Minimum material left between two neighbouring parts. */
const GAP_IN = 0.2;
/**
 * Cells per gap. The gap is kept as a whole number of cells, so a cell a third
 * of it keeps the gap at exactly GAP_IN. Cells sized from the sheet instead,
 * 220 across, rounded the gap and every part's edge outward, and neighbours
 * sat up to 0.4 inch apart.
 */
const CELLS_PER_GAP = 3;
/** Most cells across a sheet's longer edge; a bigger sheet gets coarser cells rather than a slow nest. */
const MAX_GRID = 900;
/** Cells across the longer edge for the second, coarse nest; see nestOntoStock. */
const COARSE_GRID = 220;
/**
 * Units packed in one pass. Only a longer run is split, and each later pass
 * starts on fresh sheets, so a split can leave one sheet part-empty. It was
 * 150, which left one part-empty sheet per 150 pieces once splitting replaced
 * dropping them, and setup is now charged per sheet.
 */
const MAX_UNITS = 2000;
/** Past this many parts, only the cheapest strategy runs. */
const MULTI_STRATEGY_LIMIT = 40;

/** A rasterised part: 1 where the part is solid, row-major, y up. */
type Mask = { w: number; h: number; cells: Uint8Array };

function rectOutline(widthIn: number, heightIn: number): NestOutline {
  return [[
    { x: 0, y: 0 },
    { x: widthIn, y: 0 },
    { x: widthIn, y: heightIn },
    { x: 0, y: heightIn },
  ]];
}

export function rotateOutline(outline: NestOutline, degrees: number): NestOutline {
  if (degrees === 0) return outline;
  const radians = (degrees * Math.PI) / 180;
  // Snap the quarter turns so an axis-aligned part stays exactly axis-aligned
  // rather than picking up a floating-point tilt.
  const exact = degrees % 90 === 0;
  const cos = exact ? Math.round(Math.cos(radians)) : Math.cos(radians);
  const sin = exact ? Math.round(Math.sin(radians)) : Math.sin(radians);
  const rotated = outline.map((loop) =>
    loop.map((point) => ({ x: point.x * cos - point.y * sin, y: point.x * sin + point.y * cos })));
  // Rotating about the origin walks the part off it; pull it back so the
  // bounding box starts at (0, 0) again.
  const points = rotated.flat();
  const minX = Math.min(...points.map((point) => point.x));
  const minY = Math.min(...points.map((point) => point.y));
  return rotated.map((loop) => loop.map((point) => ({ x: point.x - minX, y: point.y - minY })));
}

function outlineExtent(outline: NestOutline) {
  const points = outline.flat();
  return {
    width: Math.max(...points.map((point) => point.x)),
    height: Math.max(...points.map((point) => point.y)),
  };
}

function loopArea(loop: NestPoint[]) {
  let sum = 0;
  for (let index = 0; index < loop.length; index += 1) {
    const a = loop[index];
    const b = loop[(index + 1) % loop.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

/** The part's outer boundary: the loop enclosing the most area. */
function outerLoop(outline: NestOutline) {
  let best = outline[0];
  let bestArea = -1;
  for (const loop of outline) {
    const area = loopArea(loop);
    if (area > bestArea) {
      bestArea = area;
      best = loop;
    }
  }
  return best;
}

/**
 * Scanline fill with the even-odd rule. Edges are then stamped in so thin
 * features and the boundary itself survive at coarse cell sizes; a cell that
 * is wrongly solid only costs a little packing density, whereas a wrongly
 * empty one lets parts overlap.
 *
 * `dims` forces the output size so masks rasterised from different subsets of
 * the same part stay aligned cell for cell.
 */
function rasterize(outline: NestOutline, cell: number, dims?: { w: number; h: number }): Mask {
  const extent = outlineExtent(outline);
  const w = dims?.w ?? Math.max(1, Math.ceil(extent.width / cell));
  const h = dims?.h ?? Math.max(1, Math.ceil(extent.height / cell));
  const cells = new Uint8Array(w * h);

  const edges = outline.flatMap((loop) =>
    loop.map((from, index) => ({ from, to: loop[(index + 1) % loop.length] })));

  for (let row = 0; row < h; row += 1) {
    const y = (row + 0.5) * cell;
    const crossings: number[] = [];
    for (const { from, to } of edges) {
      if (from.y === to.y) continue;
      if (y < Math.min(from.y, to.y) || y >= Math.max(from.y, to.y)) continue;
      crossings.push(from.x + ((y - from.y) / (to.y - from.y)) * (to.x - from.x));
    }
    crossings.sort((a, b) => a - b);
    for (let pair = 0; pair + 1 < crossings.length; pair += 2) {
      const startCol = Math.max(0, Math.ceil(crossings[pair] / cell - 0.5));
      const endCol = Math.min(w - 1, Math.floor(crossings[pair + 1] / cell - 0.5));
      for (let col = startCol; col <= endCol; col += 1) cells[row * w + col] = 1;
    }
  }

  for (const { from, to } of edges) stampSegment(cells, w, h, cell, from, to);
  return { w, h, cells };
}

/** Mark every cell a segment passes through, sampled at half-cell steps. */
function stampSegment(cells: Uint8Array, w: number, h: number, cell: number, from: NestPoint, to: NestPoint) {
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  const steps = Math.max(1, Math.ceil((length / cell) * 2));
  for (let step = 0; step <= steps; step += 1) {
    const t = step / steps;
    const col = Math.floor((from.x + (to.x - from.x) * t) / cell);
    const row = Math.floor((from.y + (to.y - from.y) * t) / cell);
    if (col >= 0 && col < w && row >= 0 && row < h) cells[row * w + col] = 1;
  }
}

/**
 * Grow a mask by `radius` cells in every direction. Testing the grown mask
 * against neighbours already placed is what enforces the gap between parts,
 * including across a concave notch one part is tucked into.
 */
function dilate(mask: Mask, radius: number): Mask {
  if (radius <= 0) return mask;
  const w = mask.w + radius * 2;
  const h = mask.h + radius * 2;
  const cells = new Uint8Array(w * h);
  // Square dilation is separable. Sliding windows visit each output cell
  // twice instead of stamping a whole square for every occupied input cell.
  const horizontal=new Uint8Array(w*mask.h);
  for(let row=0;row<mask.h;row++){
    let count=0;
    for(let col=0;col<w;col++){
      if(col<mask.w)count+=mask.cells[row*mask.w+col];
      const leaving=col-2*radius-1;
      if(leaving>=0&&leaving<mask.w)count-=mask.cells[row*mask.w+leaving];
      horizontal[row*w+col]=count>0?1:0;
    }
  }
  for(let col=0;col<w;col++){
    let count=0;
    for(let row=0;row<h;row++){
      if(row<mask.h)count+=horizontal[row*w+col];
      const leaving=row-2*radius-1;
      if(leaving>=0&&leaving<mask.h)count-=horizontal[leaving*w+col];
      cells[row*w+col]=count>0?1:0;
    }
  }
  return { w, h, cells };
}

/**
 * The same grid packed 32 cells to a word. Every candidate position has to be
 * collision-tested, so the search runs a word at a time rather than a cell at
 * a time, that is what buys the resolution and the exhaustive scan below.
 */
type Bitmask = {
  w: number; h: number; words: number; bits: Uint32Array;
  /**
   * Every run of set cells as (row, firstCol, length) triples, longest first.
   * Only built for the padded masks the search places; see nextSpanFit.
   */
  spans?: Int32Array;
};

function toBitmask(mask: Mask): Bitmask {
  const words = (mask.w + 31) >> 5;
  const bits = new Uint32Array(words * mask.h);
  for (let row = 0; row < mask.h; row += 1) {
    for (let col = 0; col < mask.w; col += 1) {
      if (mask.cells[row * mask.w + col]) bits[row * words + (col >> 5)] |= 1 << (col & 31);
    }
  }
  return { w: mask.w, h: mask.h, words, bits };
}

/** OR `src`'s row, shifted right by `shift` bits, into `dst` starting at word `dstStart`. */
function orShiftedRow(dst: Uint32Array, dstStart: number, dstWords: number, src: Uint32Array, srcStart: number, srcWords: number, shift: number) {
  const wordShift = shift >>> 5;
  const bitShift = shift & 31;
  for (let word = 0; word < srcWords; word += 1) {
    const value = src[srcStart + word];
    if (!value) continue;
    const target = word + wordShift;
    if (target < dstWords) dst[dstStart + target] |= value << bitShift;
    if (bitShift && target + 1 < dstWords) dst[dstStart + target + 1] |= value >>> (32 - bitShift);
  }
}

/**
 * dilate() then toBitmask(), done on whole words: each set cell covers the
 * (2r+1)-square whose lower-left corner it is, in a mask grown by r on every
 * side, exactly as dilate's sliding windows do.
 */
function dilateBits(mask: Bitmask, radius: number): Bitmask {
  if (radius <= 0) return mask;
  const w = mask.w + radius * 2;
  const h = mask.h + radius * 2;
  const words = (w + 31) >> 5;
  const horizontal = new Uint32Array(words * mask.h);
  for (let row = 0; row < mask.h; row += 1) {
    for (let shift = 0; shift <= radius * 2; shift += 1) {
      orShiftedRow(horizontal, row * words, words, mask.bits, row * mask.words, mask.words, shift);
    }
  }
  const bits = new Uint32Array(words * h);
  for (let row = 0; row < mask.h; row += 1) {
    const source = row * words;
    for (let offset = 0; offset <= radius * 2; offset += 1) {
      const target = (row + offset) * words;
      for (let word = 0; word < words; word += 1) bits[target + word] |= horizontal[source + word];
    }
  }
  return { w, h, words, bits };
}

/** The mask's horizontal runs, longest first: those reject a spot soonest. */
function withSpans(mask: Bitmask): Bitmask {
  const runs: [number, number, number][] = [];
  for (let row = 0; row < mask.h; row += 1) {
    let start = -1;
    for (let col = 0; col <= mask.w; col += 1) {
      const on = col < mask.w && (mask.bits[row * mask.words + (col >> 5)] >>> (col & 31)) & 1;
      if (on && start < 0) start = col;
      else if (!on && start >= 0) {
        runs.push([row, start, col - start]);
        start = -1;
      }
    }
  }
  // Neighbouring rows tend to pass or fail together, so ties are scattered
  // over the mask's height (golden-ratio order) to reject a spot sooner.
  const scatter = (row: number) => (row * 0.6180339887498949) % 1;
  runs.sort((a, b) => b[2] - a[2] || scatter(a[0]) - scatter(b[0]) || a[0] - b[0]);
  return { ...mask, spans: Int32Array.from(runs.flat()) };
}

type Sheet = {
  /** Which physical sheet this is; echoed onto placements. */
  id: string;
  /** Union of every placed part's footprint. */
  grid: Bitmask;
  /**
   * Cutout interiors of placed parts that nothing has since been placed into.
   * A part may go here, but only if it fits *entirely* within, see canPlace.
   */
  cutouts: Bitmask;
  /** Set once anything with a cutout lands, so the extra test can be skipped. */
  hasCutouts: boolean;
  /** Bounding box of everything placed so far, used to score tightness. */
  used: { minCol: number; minRow: number; maxCol: number; maxRow: number } | null;
  /**
   * For each cell, how many cells from it rightward are still open, meaning
   * free or cutout space. A spot can only work if every run of the part's
   * mask lies on open cells, so one lookup per run rejects most spots, and
   * the blocking cell it finds says how far the scan may jump; see nextSpanFit.
   */
  runs: Uint16Array;
  /** Longest open run in each row, so a whole row of spots can be ruled out at once. */
  rowMax: Uint16Array;
  /** Open cells in each row, and in all, for the search's area bound. */
  rowOpen: Uint16Array;
  openCells: number;
};

/** Spans checked per row before scanning it; the longest, spread over the mask. */
const ROW_CHECK_SPANS = 24;

/**
 * False when some run of the mask is longer than every open stretch of the
 * sheet row it would sit on, so no column of this origin row can work.
 */
function rowCanHold(sheet: Sheet, spans: Int32Array, row: number) {
  const end = Math.min(spans.length, ROW_CHECK_SPANS * 3);
  for (let index = 0; index < end; index += 3) {
    if (sheet.rowMax[row + spans[index]] < spans[index + 2]) return false;
  }
  return true;
}

/** Recompute the open-run lengths of rows [from, to). */
function refreshRuns(sheet: Sheet, from: number, to: number) {
  const { w, words } = sheet.grid;
  const grid = sheet.grid.bits;
  const cutouts = sheet.cutouts.bits;
  for (let row = from; row < to; row += 1) {
    let run = 0;
    let longest = 0;
    let open = 0;
    const base = row * words;
    for (let col = w - 1; col >= 0; col -= 1) {
      const word = base + (col >> 5);
      const bit = 1 << (col & 31);
      run = !(grid[word] & bit) || cutouts[word] & bit ? run + 1 : 0;
      sheet.runs[row * w + col] = run;
      if (run > longest) longest = run;
      if (run) open += 1;
    }
    sheet.rowMax[row] = longest;
    sheet.openCells += open - sheet.rowOpen[row];
    sheet.rowOpen[row] = open;
  }
}

/**
 * The first origin column from `col` to `lastCol` in `row` at which every run
 * of the mask lands on open cells, or -1. A spot that passes is exactly one
 * whose whole mask is free or cutout space, so with no cutouts on the sheet
 * it needs no further test. When a run falls short, the cell that ended its
 * open stretch would sit under that same run at every origin up to it, so the
 * scan resumes just past it rather than one column on.
 */
function nextSpanFit(sheet: Sheet, spans: Int32Array, row: number, col: number, lastCol: number): number {
  const runs = sheet.runs;
  const w = sheet.grid.w;
  outer: while (col <= lastCol) {
    for (let index = 0; index < spans.length; index += 3) {
      const open = runs[(row + spans[index]) * w + col + spans[index + 1]];
      if (open < spans[index + 2]) {
        col += open + 1;
        continue outer;
      }
    }
    return col;
  }
  return -1;
}

function fits(sheet: Bitmask, mask: Bitmask, originCol: number, originRow: number) {
  if (originCol + mask.w > sheet.w || originRow + mask.h > sheet.h) return false;
  const wordOffset = originCol >>> 5;
  const bitOffset = originCol & 31;
  for (let row = 0; row < mask.h; row += 1) {
    const maskRow = row * mask.words;
    const sheetRow = (originRow + row) * sheet.words;
    for (let word = 0; word <= mask.words; word += 1) {
      const current = word < mask.words ? mask.bits[maskRow + word] : 0;
      const previous = word > 0 ? mask.bits[maskRow + word - 1] : 0;
      const shifted = bitOffset === 0 ? current : (current << bitOffset) | (previous >>> (32 - bitOffset));
      if (shifted === 0) continue;
      const index = wordOffset + word;
      // Bounds were checked above, so anything past the last word is empty
      // sheet that the part cannot reach.
      if (index >= sheet.words) return false;
      if (sheet.bits[sheetRow + index] & shifted) return false;
    }
  }
  return true;
}

/**
 * True when every cell of `mask` is already set in `sheet`. This is the
 * containment test that makes cutout nesting safe: a part is only allowed into
 * cutout space if the whole of it, padded for clearance, lies within, so its
 * cut path can never meet the cut path around it. A collision test cannot say
 * this, which is why treating cutouts as merely "not material" let skeletal
 * parts thread through each other.
 */
function containedIn(sheet: Bitmask, mask: Bitmask, originCol: number, originRow: number) {
  if (originCol + mask.w > sheet.w || originRow + mask.h > sheet.h) return false;
  const wordOffset = originCol >>> 5;
  const bitOffset = originCol & 31;
  for (let row = 0; row < mask.h; row += 1) {
    const maskRow = row * mask.words;
    const sheetRow = (originRow + row) * sheet.words;
    for (let word = 0; word <= mask.words; word += 1) {
      const current = word < mask.words ? mask.bits[maskRow + word] : 0;
      const previous = word > 0 ? mask.bits[maskRow + word - 1] : 0;
      const shifted = bitOffset === 0 ? current : (current << bitOffset) | (previous >>> (32 - bitOffset));
      if (shifted === 0) continue;
      const index = wordOffset + word;
      if (index >= sheet.words) return false;
      if (shifted & ~sheet.bits[sheetRow + index]) return false;
    }
  }
  return true;
}

/**
 * Either the spot is clear of every footprint, or it lies wholly inside cutout
 * space that a placed part has left behind.
 */
function canPlace(sheet: Sheet, mask: Bitmask, col: number, row: number) {
  if (fits(sheet.grid, mask, col, row)) return true;
  return sheet.hasCutouts && containedIn(sheet.cutouts, mask, col, row);
}

function stamp(sheet: Bitmask, mask: Bitmask, originCol: number, originRow: number, clear = false) {
  const wordOffset = originCol >>> 5;
  const bitOffset = originCol & 31;
  for (let row = 0; row < mask.h; row += 1) {
    const maskRow = row * mask.words;
    const sheetRow = (originRow + row) * sheet.words;
    for (let word = 0; word <= mask.words; word += 1) {
      const current = word < mask.words ? mask.bits[maskRow + word] : 0;
      const previous = word > 0 ? mask.bits[maskRow + word - 1] : 0;
      const shifted = bitOffset === 0 ? current : (current << bitOffset) | (previous >>> (32 - bitOffset));
      if (shifted === 0) continue;
      const index = sheetRow + wordOffset + word;
      if (clear) sheet.bits[index] &= ~shifted;
      else sheet.bits[index] |= shifted;
    }
  }
}

type Spot = { col: number; row: number; cost: number };
const acceptSpot: (col: number, row: number) => boolean = () => true;

/**
 * Bottom-left fill: the lowest row that fits, then the leftmost column in it.
 * Keeps the free area in one usable block, which is what lets later parts
 * still find room.
 *
 * `from` is a spot, as row * width + col, known to be no later than the first
 * one that fits, so the scan can start there; see SearchMemo.
 */
function findBottomLeft(sheet: Sheet, mask: Bitmask, from = 0, exact = acceptSpot, limit = Infinity): Spot | null {
  const w = sheet.grid.w;
  const lastCol = w - mask.w;
  if (lastCol < 0) return null;
  const spans = mask.spans!;
  const startRow = Math.floor(from / w);
  for (let row = startRow; row + mask.h <= sheet.grid.h; row += 1) {
    // `limit` is the cost of a spot the caller already holds; nothing past it
    // in scan order can beat it, so the scan stops there.
    if (row * w > limit) return null;
    if (!rowCanHold(sheet, spans, row)) continue;
    let col = row === startRow ? from % w : 0;
    while (col <= lastCol) {
      col = nextSpanFit(sheet, spans, row, col, lastCol);
      if (col < 0) break;
      const cost = row * w + col;
      if (cost > limit) return null;
      if ((!sheet.hasCutouts || canPlace(sheet, mask, col, row)) && exact(col, row)) return { col, row, cost };
      col += 1;
    }
  }
  return null;
}

/**
 * Area of the sheet's occupied bounding box once this part is added. Dropping
 * a part into an existing gap grows the envelope by nothing, while sitting
 * alongside grows it a lot, so this pulls parts into each other's concavities
 *, tighter to look at, but it can leave an L-shaped remainder too narrow for
 * the next part. Which of the two wins depends on the parts, so both run.
 */
function findTightest(sheet: Sheet, mask: Bitmask, from = 0, exact = acceptSpot, limit = Infinity): Spot | null {
  void from;
  const lastCol = sheet.grid.w - mask.w;
  if (lastCol < 0) return null;
  const spans = mask.spans!;
  let best: Spot | null = null;
  // Before anything is found, only spots no costlier than the caller's
  // `limit` could replace what it already holds; after, only cheaper ones.
  const tooCostly = (cost: number) => (best ? cost >= best.cost : cost > limit);
  for (let row = 0; row + mask.h <= sheet.grid.h; row += 1) {
    const rowMin=Math.min(sheet.used?.minRow??row,row);
    const rowMax=Math.max(sheet.used?.maxRow??row+mask.h-1,row+mask.h-1);
    const minWidth=Math.max(mask.w,sheet.used?sheet.used.maxCol-sheet.used.minCol+1:0);
    if(tooCostly((rowMax-rowMin+1)*minWidth)){
      if(row>=(sheet.used?.minRow??0))break;
      continue;
    }
    if (!rowCanHold(sheet, spans, row)) continue;
    let col = 0;
    while (col <= lastCol) {
      // Columns skipped here cannot hold the mask at all, so the cost cut
      // below still sees every column that could win, in the same order.
      col = nextSpanFit(sheet, spans, row, col, lastCol);
      if (col < 0) break;
      const minCol = Math.min(sheet.used?.minCol ?? col, col);
      const minRow = Math.min(sheet.used?.minRow ?? row, row);
      const maxCol = Math.max(sheet.used?.maxCol ?? col + mask.w - 1, col + mask.w - 1);
      const maxRow = Math.max(sheet.used?.maxRow ?? row + mask.h - 1, row + mask.h - 1);
      const cost = (maxCol - minCol + 1) * (maxRow - minRow + 1);
      // Ties go to the lower, more-left position already held.
      if (tooCostly(cost)) {
        // Past the occupied left edge the envelope can only grow. All later
        // columns have the same or worse cost, so skip the rest of this row.
        if(col>=(sheet.used?.minCol??0))break;
        col += 1;
        continue;
      }
      if ((!sheet.hasCutouts || canPlace(sheet, mask, col, row)) && exact(col, row)) best = { col, row, cost };
      col += 1;
    }
  }
  return best;
}

type Strategy = {
  /** Angles a contoured part may be turned to. */
  rotations: number[];
  /** `limit`: a spot costing more than this is of no use to the caller. */
  find: (sheet: Sheet, mask: Bitmask, from: number, exact: (col: number, row: number) => boolean, limit?: number) => Spot | null;
  /**
   * Whether the spot found is the first that fits in scan order, so the next
   * search for the same mask on the same sheet may start from it.
   */
  resumable: boolean;
};

/*
 * No single rule wins on every set of parts, and each of these loses badly on
 * some: bottom-left leaves curved parts looking loose, tightest-envelope can
 * cost a whole extra sheet, and fine angles let a part sink lower while
 * sprawling. Running all of them and keeping the best result is cheap
 * relative to the sheets it saves.
 */
const STRATEGIES: Strategy[] = [
  { rotations: [0, 90, 180, 270], find: findBottomLeft, resumable: true },
  { rotations: [0, 90, 180, 270], find: findTightest, resumable: false },
  { rotations: [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330], find: findBottomLeft, resumable: true },
];

/**
 * What earlier searches learned, keyed by sheet, part and orientation: -1 when
 * the mask fits nowhere on that sheet, else the spot to resume scanning from.
 *
 * Both hold because a sheet only ever fills. A placement claims free cells and
 * never frees any, and the cutout space it offers was free space a moment
 * before, so a spot that did not fit never starts to. A mask that fit nowhere
 * never will, and its first fitting spot in scan order can only move later.
 * That is what makes it affordable to try every open sheet for every part:
 * without it, each copy of a part rescanned the full sheets ahead of it, and
 * the nester limited itself to the last three sheets, so the cutouts and edges
 * left on earlier ones were never filled.
 */
type SearchMemo = Map<string, number>;

type Candidate = {
  rotationDeg: number;
  outline: NestOutline;
  width: number;
  height: number;
  /** Footprint grown by the gap; used to test whether a spot is free. */
  padded: Bitmask;
  /**
   * Everything inside the outer boundary, holes included. Cutting a part
   * severs every one of its loops, so the whole footprint is consumed, a
   * neighbour may not thread its material through these cutouts.
   */
  footprint: Bitmask;
  /**
   * The part's cutout interiors, and whether it has any worth offering at
   * all. Offered to later parts as space they may sit wholly inside, never as
   * space they may merely avoid colliding with. Built on first use: only a
   * candidate that is actually placed needs them, and free rotation tries
   * many that never are.
   */
  holes: () => { cutouts: Bitmask; hasCutouts: boolean };
  padding: number;
};


/** How a search pass may be cut short and what it may share; see bestPack. */
type PassControl = {
  /** Give up once the pass would need more sheets than this. */
  ceiling?: number;
  /** Rasterised orientations shared between passes over the same parts. */
  cache?: Map<string, Candidate[]>;
  /** Material area of a part, for the area bound. */
  areaOf?: (part: NestPart) => number;
};

/** Pack every unit with one strategy. Cheap enough to run several times. */
function packWith(
  strategy: Strategy,
  units: NestPart[],
  cell: number,
  stock: NestStock[],
  fresh: NestStock,
  gapCells: number, options: NestOptions): NestResult;
function packWith(
  strategy: Strategy,
  units: NestPart[],
  cell: number,
  stock: NestStock[],
  fresh: NestStock,
  gapCells: number, options: NestOptions, control: PassControl): NestResult | null;
function packWith(
  strategy: Strategy,
  units: NestPart[],
  cell: number,
  stock: NestStock[],
  fresh: NestStock,
  gapCells: number, options: NestOptions, control: PassControl = {}): NestResult | null {
  const marginCells = Math.ceil(options.marginIn / cell);

  /** Grid dimensions for a sheet, inset by the margin kept clear of its edge. */
  function sheetGrid(spec: NestStock) {
    return {
      cols: Math.max(0, Math.floor(spec.widthIn / cell) - marginCells * 2),
      rows: Math.max(0, Math.floor(spec.heightIn / cell) - marginCells * 2),
    };
  }

  /**
   * Build a sheet, pre-occupying everything outside its usable region. Fresh
   * stock has no region and starts empty; a part-used sheet from inventory
   * starts with its already-cut area blocked, so the packer treats a remnant
   * exactly like a sheet that happens to be mostly full.
   */
  function makeSheet(spec: NestStock): Sheet {
    const { cols, rows } = sheetGrid(spec);
    const words = (cols + 31) >> 5;
    const sheet: Sheet = {
      id: spec.id,
      grid: { w: cols, h: rows, words, bits: new Uint32Array(words * rows) },
      cutouts: { w: cols, h: rows, words, bits: new Uint32Array(words * rows) },
      hasCutouts: false,
      used: null,
      runs: new Uint16Array(Math.max(0, cols) * Math.max(0, rows)),
      rowMax: new Uint16Array(Math.max(0, rows)),
      rowOpen: new Uint16Array(Math.max(0, rows)),
      openCells: 0,
    };
    if (cols <= 0 || rows <= 0) return sheet;

    for (const area of spec.blocked??[]) {
      const left = Math.max(0,Math.floor((area.x-options.marginIn)/cell));
      const right = Math.min(cols,Math.ceil((area.x+area.width-options.marginIn)/cell));
      const bottom = Math.max(0,Math.floor((area.y-options.marginIn)/cell));
      const top = Math.min(rows,Math.ceil((area.y+area.height-options.marginIn)/cell));
      for(let row=bottom;row<top;row++)for(let col=left;col<right;col++)sheet.grid.bits[row*words+(col>>5)]|=1<<(col&31);
    }
    if (!spec.usable?.length) {
      refreshRuns(sheet, 0, rows);
      return sheet;
    }

    // The grid's (0,0) is MARGIN_IN into the sheet, so shift the region to match.
    const shifted = spec.usable.map((loop) => loop.map((point) => ({ x: point.x - options.marginIn, y: point.y - options.marginIn })));
    const usable = rasterize(shifted, cell, { w: cols, h: rows });
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        if (usable.cells[row * cols + col]) continue;
        sheet.grid.bits[row * words + (col >> 5)] |= 1 << (col & 31);
      }
    }
    refreshRuns(sheet, 0, rows);
    return sheet;
  }

  // One part may appear many times; rasterising it once per rotation and
  // reusing that keeps the cost proportional to distinct parts, not units.
  const candidateCache = control.cache ?? new Map<string, Candidate[]>();
  function candidateAt(part: NestPart, rotationDeg: number): Candidate {
      const base = part.outline?.length ? part.outline : rectOutline(part.widthIn, part.heightIn);
      const outline = rotateOutline(base, rotationDeg);
      const { width, height } = outlineExtent(outline);
      // The footprint drives collision: everything inside the outer boundary
      // is consumed when the part is cut. The material raster is only needed
      // to work out which of those cells are cutouts.
      const footprint = rasterize([outerLoop(outline)], cell);
      const footprintBits = toBitmask(footprint);
      let holes: { cutouts: Bitmask; hasCutouts: boolean } | undefined;
      const buildHoles = () => {
        /*
         * Cutout space, eroded by the clearance gap so a part nested inside can
         * never come closer than GAP_IN to the cut path around it. Erosion is
         * dilation of the complement, done here by growing the material and
         * subtracting it.
         */
        const cutouts: Mask = { w: footprint.w, h: footprint.h, cells: new Uint8Array(footprint.cells.length) };
        let cutoutCells = 0;
        // Only when cutout nesting is enabled and the part has an inner loop.
        if (options.allowInsideHoles && outline.length > 1) {
          const material = rasterize(outline, cell, footprint);
          const grownMaterial = dilate(material, gapCells);
          for (let row = 0; row < footprint.h; row += 1) {
            for (let col = 0; col < footprint.w; col += 1) {
              const index = row * footprint.w + col;
              const grown = grownMaterial.cells[(row + gapCells) * grownMaterial.w + (col + gapCells)];
              if (footprint.cells[index] && !grown) {
                cutouts.cells[index] = 1;
                cutoutCells += 1;
              }
            }
          }
        }
        return { cutouts: toBitmask(cutouts), hasCutouts: options.allowInsideHoles && cutoutCells > 0 };
      };
      return {
        rotationDeg,
        outline,
        width,
        height,
        footprint: footprintBits,
        holes: () => (holes ??= buildHoles()),
        padded: withSpans(dilateBits(footprintBits, gapCells)),
        padding: gapCells,
      };
  }
  function candidatesFor(part: NestPart): Candidate[] {
    const cached = candidateCache.get(part.id);
    if (cached) return cached;
    const base = part.outline?.length ? part.outline : rectOutline(part.widthIn, part.heightIn);
    const rotations = options.freeRotation
      ? freeRotationSeeds(base, fresh.widthIn - 2 * (options.marginIn + options.gapIn), fresh.heightIn - 2 * (options.marginIn + options.gapIn))
      : part.outline?.length ? strategy.rotations : strategy.rotations.filter(deg => deg % 90 === 0);
    const built: Candidate[] = [];
    const seen = new Set<string>();
    for (const rotationDeg of rotations) {
      const candidate = candidateAt(part, rotationDeg);
      const mask = candidate.footprint;
      const signature = `${mask.w}x${mask.h}:${mask.bits.join(',')}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      built.push(candidate);
    }
    candidateCache.set(part.id, built);
    return built;
  }

  const sheets: Sheet[] = [];
  const memo: SearchMemo = new Map();
  const placements: NestPlacement[] = [];
  const unplaced: NestPart[] = [];

  // Material still to place, for the area bound below.
  let remainingArea = control.ceiling !== undefined && control.areaOf ? units.reduce((sum, unit) => sum + control.areaOf!(unit), 0) : 0;
  const freshCells = (() => { const { cols, rows } = sheetGrid(fresh); return cols * rows; })();

  for (const unit of units) {
    const candidates = candidatesFor(unit);
    /*
     * Anything larger than the biggest sheet on offer in every orientation can
     * never be cut, however the rest of that sheet is arranged. Fresh stock is
     * the largest thing available, so it sets the ceiling.
     */
    const largest = sheetGrid(fresh);
    if (!candidates.some((c) => c.padded.w <= largest.cols && c.padded.h <= largest.rows)) {
      unplaced.push(unit);
      if (control.areaOf) remainingArea -= control.areaOf(unit);
      continue;
    }

    let placed = false;
    // Every open sheet, oldest first, so a gap or cutout left on an early sheet
    // is filled before a new sheet is started; the memo keeps this cheap.
    for (let sheetIndex = 0; sheetIndex <= sheets.length && !placed; sheetIndex += 1) {
      if (sheetIndex === sheets.length) {
        if (control.ceiling !== undefined) {
          // A pass already as many sheets in as the best one cannot beat it.
          if (sheets.length >= control.ceiling) return null;
          // Nor can one whose remaining parts outweigh all the room it has
          // left: open space on its sheets plus the sheets it may still open.
          // (nest-pack's lower bound; it only abandons passes, never a layout.)
          if (control.areaOf) {
            const openCells = sheets.reduce((sum, open) => sum + open.openCells, 0);
            const room = (openCells + (control.ceiling - sheets.length) * freshCells) * cell * cell;
            if (remainingArea > room * (1 + 1e-9)) return null;
          }
        }
        /*
         * Open the next sheet: inventory first, in the order the caller gave
         * (smallest usable area first, so big stock is preserved), and only
         * then a fresh sheet. Cutting from a remnant is always preferable to
         * breaking into new material.
         */
        const spec = sheetIndex < stock.length
          ? stock[sheetIndex]
          : { ...fresh, id: `${fresh.id}-${sheetIndex - stock.length + 1}` };
        sheets.push(makeSheet(spec));
      }
      const sheet = sheets[sheetIndex];

      type CandidateFit = { candidate: Candidate; col: number; row: number; cost: number };
      const spread = (fit: CandidateFit) => ((fit.col + fit.candidate.padding) * cell + fit.candidate.width) * ((fit.row + fit.candidate.padding) * cell + fit.candidate.height);
      const betterFit = (a: CandidateFit, b: CandidateFit) => a.cost < b.cost || (a.cost === b.cost && spread(a) < spread(b) - 1e-12);
      let best: CandidateFit | null = null;
      const exactFit = (candidate: Candidate) => (col: number, row: number) => {
        const proposed: NestPlacement = {
          partId: unit.id, label: unit.label, sheetIndex, sheetId: sheet.id,
          x: options.marginIn + (col + candidate.padding) * cell,
          y: options.marginIn + (row + candidate.padding) * cell,
          width: candidate.width, height: candidate.height,
          rotationDeg: candidate.rotationDeg, outline: candidate.outline,
        };
        return !placements.some(previous => previous.sheetIndex === sheetIndex && placementsConflict(proposed,previous,options.gapIn));
      };
      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index];
        const key = `${sheetIndex}:${unit.id}:${index}`;
        const known = memo.get(key);
        if (known === -1) continue;
        // Once an orientation has a spot, another can only win at the same
        // cost or lower, so its search may stop there.
        const limit = best ? best.cost : Infinity;
        const from = strategy.resumable ? known ?? 0 : 0;
        if (from > limit) continue;
        const spot = strategy.find(sheet, candidate.padded, from, exactFit(candidate), limit);
        if (!spot) {
          // Nothing before `limit` means the first fit, if any, lies past it.
          if (limit === Infinity) memo.set(key, -1);
          else if (strategy.resumable) memo.set(key, limit + 1);
          continue;
        }
        if (strategy.resumable) memo.set(key, spot.cost);
        // The strategy's own cost decides between orientations too, so a turn
        // that lets the part sit better wins on the same terms.
        const fit = { candidate, ...spot };
        if (!best || (options.freeRotation ? betterFit(fit, best) : spot.cost < best.cost)) best = fit;
      }
      if (!best) continue;

      if (options.freeRotation) {
        // The walk revisits angles as it steps back and forth.
        const tried = new Map<number, Candidate>();
        const refined = refineFreeRotation(best, fit => fit.candidate.rotationDeg, (angle, incumbent) => {
          let candidate = tried.get(angle);
          if (!candidate) {
            candidate = candidateAt(unit, angle);
            tried.set(angle, candidate);
          }
          // A trial only replaces the incumbent at its cost or lower.
          const spot = strategy.find(sheet, candidate.padded, 0, exactFit(candidate), incumbent.cost);
          return spot ? {candidate, ...spot} : null;
        }, betterFit);
        if (refined !== best) {
          best = refined;
          // Reuse successful unrestricted orientations for later copies.
          if (!candidates.some(c => Math.abs(c.rotationDeg - refined.candidate.rotationDeg) < 1e-8)) candidates.push(refined.candidate);
        }
      }

      // The spot was found for the padded mask, whose origin sits `padding`
      // cells outside the part itself.
      const solidCol = best.col + best.candidate.padding;
      const solidRow = best.row + best.candidate.padding;
      /*
       * Claim the whole footprint, then publish this part's cutouts as space a
       * later part may sit wholly inside. The cutouts are NOT removed from the
       * footprint grid, a part gets in there by passing containedIn, never by
       * merely failing to collide, which is what kept two skeletons apart.
       *
       * Anything the new part covers stops being available, including cutout
       * space it was itself nested into.
       */
      stamp(sheet.grid, best.candidate.footprint, solidCol, solidRow);
      stamp(sheet.cutouts, best.candidate.footprint, solidCol, solidRow, true);
      const holes = best.candidate.holes();
      if (holes.hasCutouts) {
        stamp(sheet.cutouts, holes.cutouts, solidCol, solidRow);
        sheet.hasCutouts = true;
      }
      refreshRuns(sheet, solidRow, solidRow + best.candidate.footprint.h);
      sheet.used = {
        minCol: Math.min(sheet.used?.minCol ?? solidCol, solidCol),
        minRow: Math.min(sheet.used?.minRow ?? solidRow, solidRow),
        maxCol: Math.max(sheet.used?.maxCol ?? 0, solidCol + best.candidate.footprint.w - 1),
        maxRow: Math.max(sheet.used?.maxRow ?? 0, solidRow + best.candidate.footprint.h - 1),
      };
      placements.push({
        partId: unit.id,
        label: unit.label,
        sheetIndex,
        sheetId: sheet.id,
        orderNumber: unit.orderNumber,
        orderId: unit.orderId,
        x: options.marginIn + solidCol * cell,
        y: options.marginIn + solidRow * cell,
        width: best.candidate.width,
        height: best.candidate.height,
        rotationDeg: best.candidate.rotationDeg,
        outline: best.candidate.outline,
      });
      placed = true;
    }

    if (!placed) unplaced.push(unit);
    if (control.areaOf) remainingArea -= control.areaOf(unit);
  }

  return { sheetsUsed: sheets.length, placements, unplaced };
}

/**
 * Rank a nest: fewest parts left over, then fewest sheets, then the tightest
 * layout. The last term is what decides between runs that use the same
 * material, it is why a queue of two parts comes out interlocked rather than
 * sitting side by side with a wedge of sheet between them.
 */
function nestScore(result: NestResult) {
  let spread = 0;
  // How far up the last sheet its parts reach. Every earlier sheet is used
  // up either way, so on a multi-sheet nest this is the material it actually
  // saves: a lower top edge leaves a whole-width offcut (nest-bench's "sheets
  // of material"). One sheet keeps the tightness tie-break alone, as before.
  let lastTop = 0;
  for (const placement of result.placements) {
    spread += (placement.x + placement.width) * (placement.y + placement.height);
    if (result.sheetsUsed > 1 && placement.sheetIndex === result.sheetsUsed - 1) lastTop = Math.max(lastTop, placement.y + placement.height);
  }
  // Rounded to a hundredth of an inch so near-equal tops fall through to spread.
  return [result.unplaced.length, result.sheetsUsed, Math.round(lastTop * 100), spread];
}

/** Lexicographic compare of two scores: earlier terms dominate later ones. */
function isBetter(score: number[], incumbent: number[]) {
  for (let index = 0; index < score.length; index += 1) {
    if (score[index] !== incumbent[index]) return score[index] < incumbent[index];
  }
  return false;
}

/**
 * Nest onto inventory first, then onto fresh stock.
 *
 * `stock` is consumed in the order given, so the caller decides the policy,
 * passing part-used sheets smallest-area-first spends offcuts before breaking
 * into a full sheet, which is what keeps a rack from filling with remnants.
 * Once inventory runs out, fresh sheets are opened without limit.
 */
export type NestOptions = {
  marginIn: number; gapIn: number; rotations?: number[]; allowInsideHoles: boolean; freeRotation?: boolean;
  /** Extra time, in ms, to spend trying other part orders; 0 turns it off. */
  searchMs?: number;
};
export function nestOntoStock(parts: NestPart[], stock: NestStock[], fresh: NestStock, overrides: Partial<NestOptions> = {}): NestResult {
  const options: NestOptions = {marginIn: MARGIN_IN, gapIn: GAP_IN, allowInsideHoles: true, ...overrides};
  const largestEdge = Math.max(
    fresh.widthIn,
    fresh.heightIn, ...stock.flatMap((sheet) => [sheet.widthIn, sheet.heightIn]));

  // Biggest first: large pieces need the open sheet, and the gaps they leave
  // are what the smaller ones then nest into.
  const units = parts
    .flatMap((part) => Array.from({ length: part.quantity }, () => part))
    .sort((a, b) => b.widthIn * b.heightIn - a.widthIn * a.heightIn);

  /*
   * Nested twice, at the fine cell and at the coarse one, keeping whichever
   * needs fewer sheets. The fine cell nearly always wins, but on the odd set
   * of parts the coarse one packs a sheet tighter, and keeping the better
   * means no order needs more sheets, or pays more setup, than it did when
   * the coarse cell was all there was.
   */
  let best: NestResult | null = null;
  let bestScore: number[] | null = null;
  const cells = [Math.max(options.gapIn / CELLS_PER_GAP, largestEdge / MAX_GRID), largestEdge / COARSE_GRID];
  for (const [index, cell] of cells.entries()) {
    // Only the fine cell searches further orders: it is the one that wins.
    const result = nestAtCell(units, stock, fresh, cell, options, index === 0);
    const score = nestScore(result);
    if (!bestScore || isBetter(score, bestScore)) {
      best = result;
      bestScore = score;
    }
  }
  return best!;
}

/**
 * Every unit, at one cell size. One size for every sheet in the run: part
 * masks are rasterised once and must line up with whichever sheet they are
 * tested against.
 */
function nestAtCell(units: NestPart[], stock: NestStock[], fresh: NestStock, cell: number, options: NestOptions, explore = false): NestResult {
  const marginCells = Math.ceil(options.marginIn / cell);
  // Rounded up, so the gap is never less than GAP_IN; the allowance stops a
  // float like 3.0000000000000004 from rounding up to a whole extra cell.
  const gapCells = Math.max(1, Math.ceil(options.gapIn / cell - 1e-9));

  const freshCols = Math.floor(fresh.widthIn / cell) - marginCells * 2;
  const freshRows = Math.floor(fresh.heightIn / cell) - marginCells * 2;
  if (freshCols <= 0 || freshRows <= 0) return { sheetsUsed: 0, placements: [], unplaced: units };

  /*
   * Every unit is nested. This used to stop at MAX_UNITS and drop the rest
   * without a word: no placement, not even an entry in `unplaced`, so pieces
   * past the limit were missing from the page, from the sheet DXF and from any
   * count of sheets, with nothing on screen to say so. A long run is now packed
   * a pass at a time. Each pass gets the stock the earlier passes never opened,
   * then fresh sheets numbered on from theirs, so the placements read exactly
   * as if a single pass had made them.
   */
  const combined: NestResult = { sheetsUsed: 0, placements: [], unplaced: [] };
  let stockLeft = stock;
  let freshOpened = 0;
  for (let start = 0; start < units.length; start += MAX_UNITS) {
    const pass = bestPack(units.slice(start, start + MAX_UNITS), cell, stockLeft, fresh, gapCells, options, explore);
    for (const placement of pass.placements) {
      combined.placements.push({
        ...placement,
        sheetIndex: placement.sheetIndex + combined.sheetsUsed,
        sheetId: renumberFresh(placement.sheetId, fresh.id, freshOpened),
      });
    }
    combined.unplaced.push(...pass.unplaced);
    // A pass opens stock before fresh sheets, so its first sheets are stock.
    const stockOpened = Math.min(pass.sheetsUsed, stockLeft.length);
    stockLeft = stockLeft.slice(stockOpened);
    freshOpened += pass.sheetsUsed - stockOpened;
    combined.sheetsUsed += pass.sheetsUsed;
  }
  return combined;
}

/**
 * One pass: every strategy on the same units, keeping the best result, then,
 * with `explore`, the winning strategy again on other part orders.
 *
 * A greedy packer is only as good as the order it is fed, and no single order
 * wins on every job, which is why nest-pack runs many passes and keeps the
 * best. The group's whole nest stays within options.searchMs, and each pass is abandoned as soon as it
 * provably needs more sheets than the best so far, and a pass only replaces
 * the incumbent when it scores strictly better, so exploring can never make a
 * nest worse than the plain biggest-first one it starts from.
 */
function bestPack(units: NestPart[], cell: number, stock: NestStock[], fresh: NestStock, gapCells: number, options: NestOptions, explore = false): NestResult {
  const started = performance.now();
  let best: NestResult | null = null;
  let bestScore: number[] | null = null;
  let winner: Strategy | null = null;
  // A long queue is already slow to pack once; trying every strategy on it
  // would put seconds onto the page render for a marginal density gain.
  // With explicit angles, the third strategy repeats the first exactly: its
  // only difference was its angle list. Don't repeat a costly fine-angle run.
  const strategies = units.length > MULTI_STRATEGY_LIMIT ? STRATEGIES.slice(0, 1) : options.rotations ? STRATEGIES.slice(0, 2) : STRATEGIES;
  // How long a full pass with the winning strategy took, so a pass that
  // could not finish inside the budget is never started; see below.
  let passMs = 0;
  for (const strategy of strategies) {
    const configured = {...strategy, rotations: options.rotations ?? strategy.rotations};
    const passStart = performance.now();
    const result = packWith(configured, units, cell, stock, fresh, gapCells, options);
    const elapsed = performance.now() - passStart;
    const score = nestScore(result);
    if (!bestScore || isBetter(score, bestScore)) {
      best = result;
      bestScore = score;
      winner = configured;
      passMs = elapsed;
    }
  }
  const budget = options.searchMs ?? DEFAULT_SEARCH_MS;
  if (!explore || budget <= 0 || units.length < 2 || !best!.placements.length) return best!;

  // Parts the base pass could not place at all are too big for any sheet;
  // they need no room, so they must not count towards the area bound.
  const tooBig = new Set(best!.unplaced.map((part) => part.id));
  const metrics = partMetrics(units);
  const areaOf = (part: NestPart) => (tooBig.has(part.id) ? 0 : metrics.get(part.id)!.area);
  const shared = new Map<string, Candidate[]>();
  for (const order of explorationOrders(units, metrics)) {
    // The budget covers the whole group, plain passes included, and a pass is
    // only started if one as long as the winning plain pass would still end
    // inside it. Checking the clock alone let a late pass run a whole pass over.
    if (performance.now() - started + passMs > budget) break;
    const result = packWith(winner!, order, cell, stock, fresh, gapCells, options, { ceiling: best!.sheetsUsed, cache: shared, areaOf });
    if (!result) continue;
    const score = nestScore(result);
    if (isBetter(score, bestScore!)) {
      best = result;
      bestScore = score;
    }
  }
  return best!;
}

/** Extra search time per material group, after the plain passes; see bestPack. */
const DEFAULT_SEARCH_MS = 2500;

type PartMetrics = { area: number; hullScore: number; longest: number; box: number };

/** Per distinct part: material area, hull area times diameter, longest side, box area. */
function partMetrics(units: NestPart[]) {
  const metrics = new Map<string, PartMetrics>();
  for (const part of units) {
    if (metrics.has(part.id)) continue;
    const outline = part.outline?.length ? part.outline : rectOutline(part.widthIn, part.heightIn);
    const outer = outerLoop(outline);
    const holes = outline.filter((loop) => loop !== outer).reduce((sum, loop) => sum + loopArea(loop), 0);
    const hull = convexHull(outer);
    metrics.set(part.id, {
      area: Math.max(0, loopArea(outer) - holes),
      hullScore: loopArea(hull) * hullDiameter(hull),
      longest: Math.max(part.widthIn, part.heightIn),
      box: part.widthIn * part.heightIn,
    });
  }
  return metrics;
}

/**
 * Widest distance across a convex polygon, by rotating calipers: linear in
 * its corners. A densely drawn round part has every point on its hull, so
 * comparing all pairs would cost seconds on an outline of thousands.
 */
function hullDiameter(hull: NestPoint[]) {
  const n = hull.length;
  const distance = (a: NestPoint, b: NestPoint) => Math.hypot(a.x - b.x, a.y - b.y);
  if (n < 2) return 0;
  if (n === 2) return distance(hull[0], hull[1]);
  const twiceArea = (a: NestPoint, b: NestPoint, c: NestPoint) => Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
  let diameter = 0;
  let far = 1;
  for (let i = 0; i < n; i += 1) {
    const a = hull[i];
    const b = hull[(i + 1) % n];
    // The corner furthest from edge ab only moves forward as the edge does.
    while (twiceArea(a, b, hull[(far + 1) % n]) > twiceArea(a, b, hull[far])) far = (far + 1) % n;
    diameter = Math.max(diameter, distance(a, hull[far]), distance(b, hull[far]));
  }
  return diameter;
}

/** Small deterministic generator, so the same job always nests the same way. */
function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Part orders worth trying after biggest-box-first, most promising first:
 * nest-pack's convex hull area times diameter, longest side, true material
 * area, then box area with growing random jitter so near-equal parts swap
 * places. Ties keep input order. Orders identical to one already tried are
 * skipped.
 */
function explorationOrders(units: NestPart[], metrics: Map<string, PartMetrics>): NestPart[][] {
  const seen = new Set<string>([units.map((unit) => unit.id).join('\n')]);
  const orders: NestPart[][] = [];
  const add = (key: (part: NestPart, index: number) => number) => {
    const order = units.map((part, index) => ({ part, index, key: key(part, index) }))
      .sort((a, b) => b.key - a.key || a.index - b.index)
      .map((entry) => entry.part);
    const signature = order.map((unit) => unit.id).join('\n');
    if (seen.has(signature)) return;
    seen.add(signature);
    orders.push(order);
  };
  add((part) => metrics.get(part.id)!.hullScore);
  add((part) => metrics.get(part.id)!.longest);
  add((part) => metrics.get(part.id)!.area);
  for (let pass = 1; pass <= 12; pass += 1) {
    const random = seededRandom(0x9e3779b9 * pass);
    const spread = Math.min(0.8, 0.15 * pass);
    add((part) => metrics.get(part.id)!.box * (1 + spread * (random() - 0.5)));
  }
  return orders;
}

/**
 * A later pass numbers its fresh sheets from 1 again; move them on past the
 * ones earlier passes opened so every fresh sheet keeps a distinct id.
 */
function renumberFresh(sheetId: string, freshId: string, alreadyOpened: number) {
  if (!alreadyOpened || !sheetId.startsWith(`${freshId}-`)) return sheetId;
  return `${freshId}-${Number(sheetId.slice(freshId.length + 1)) + alreadyOpened}`;
}

/** Nest onto fresh stock only, no inventory involved. */
export function nestParts(parts: NestPart[], sheetWidthIn: number, sheetHeightIn: number, options: Partial<NestOptions> = {}): NestResult {
  return nestOntoStock(parts, [], { id: "new", widthIn: sheetWidthIn, heightIn: sheetHeightIn }, options);
}

/**
 * One path per part: every loop in a single `d` so `evenodd` renders interior
 * loops as holes rather than as filled islands on top of the part.
 */
export function outlinePathData(outline: NestOutline) {
  return outline
    .map((points) => `M${points.map((point) => `${point.x.toFixed(4)} ${point.y.toFixed(4)}`).join("L")}Z`)
    .join("");
}

/**
 * Map a placement into SVG space. Placements are y-up from the sheet's bottom
 * edge; SVG is y-down from its top, so the flip has to be about the SHEET, not
 * about the part.
 *
 * Using `placement.y + placement.height` instead looks right for a single part
 * and is badly wrong for a layout: it offsets every part by its own height, so
 * parts that share a sheet edge come out aligned by their tops instead. Two
 * disjoint parts of different heights then render overlapping, a phantom
 * collision that no amount of fixing the packer will remove.
 *
 * Rotation is already baked into the placement's outline, so there is none to
 * apply here.
 */
export function outlineTransform(placement: Pick<NestPlacement, "x" | "y">, sheetHeightIn: number) {
  return `matrix(1 0 0 -1 ${placement.x} ${sheetHeightIn - placement.y})`;
}

/** Where a placement's centre lands in SVG space, for labelling. */
export function placementCentre(placement: Pick<NestPlacement, "x" | "y" | "width" | "height">, sheetHeightIn: number) {
  return { x: placement.x + placement.width / 2, y: sheetHeightIn - (placement.y + placement.height / 2) };
}
