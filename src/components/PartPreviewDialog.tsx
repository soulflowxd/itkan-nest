import { useMemo, useRef, useState } from 'react';
import { Download, Maximize, Minus, Plus } from 'lucide-react';
import type { GeometryAnalysis } from '../lib/reference/geometry/types';
import { outlineFromAnalysis } from '../lib/reference/nest-outline';
import { outlinePathData } from '../lib/reference/nesting';
import { holeFlags } from '../lib/reference/cut-edges';
import { dimension, number } from '../lib/materials';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { Hint } from './ui/tooltip';

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;

/** Full-size view of the exact contours a part's DXF export writes. */
export function PartPreviewDialog({
  open,
  onOpenChange,
  name,
  analysis,
  onDownload,
  downloadDisabledReason,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  analysis: GeometryAnalysis;
  onDownload: () => void;
  downloadDisabledReason?: string;
}) {
  const [zoom, setZoom] = useState(1);
  const viewport = useRef<HTMLDivElement>(null);
  const drawing = useMemo(() => {
    const loops = outlineFromAnalysis(analysis) ?? [];
    return { loops, holes: holeFlags(loops) };
  }, [analysis]);
  const { width, height } = analysis.boundingBox;
  const size = Math.max(width, height) || 1;
  const pad = size * 0.16;
  const text = size * 0.032;
  const holeCount = drawing.holes.filter(Boolean).length;
  const outsideCount = drawing.loops.length - holeCount;

  return (
    <Dialog open={open} onOpenChange={value => { onOpenChange(value); if (!value) setZoom(1); }}>
      <DialogContent className="part-preview-dialog max-w-[920px]" closeLabel="Close DXF preview" onOpenAutoFocus={event => { event.preventDefault(); viewport.current?.focus(); }}>
        <DialogHeader>
          <DialogTitle className="truncate normal-case tracking-[0.01em]" title={name}>{name}</DialogTitle>
          <DialogDescription>DXF preview. These are the exact contours the export writes, at nominal size.</DialogDescription>
        </DialogHeader>

        <div className="part-preview-stage">
          <div className="part-preview-toolbar">
            <div className="preview-legend">
              <span><i className="legend-dot outside" />Outside contours</span>
              <span><i className="legend-dot holes" />Holes / inside cuts</span>
            </div>
            <div className="zoom-controls">
              <Hint label="Zoom out"><button type="button" aria-label="Zoom out" disabled={zoom <= ZOOM_MIN} onClick={() => setZoom(z => Math.max(ZOOM_MIN, z - 0.25))}><Minus size={15} /></button></Hint>
              <span aria-live="polite">{Math.round(zoom * 100)}%</span>
              <Hint label="Zoom in"><button type="button" aria-label="Zoom in" disabled={zoom >= ZOOM_MAX} onClick={() => setZoom(z => Math.min(ZOOM_MAX, z + 0.25))}><Plus size={15} /></button></Hint>
              <Hint label="Fit part"><button type="button" aria-label="Fit part" onClick={() => setZoom(1)}><Maximize size={15} /></button></Hint>
            </div>
          </div>
          <div ref={viewport} className="part-preview-viewport" tabIndex={0} role="region" aria-label="DXF drawing, scroll to pan">
            {drawing.loops.length ? (
              <div className="part-preview-scroll" style={{ width: `${zoom * 100}%`, height: `${zoom * 100}%` }}>
                <svg
                  className="part-preview-svg"
                  viewBox={`${-pad} ${-pad} ${width + pad * 2} ${height + pad * 2}`}
                  role="img"
                  aria-label={`${name}: ${outsideCount} outside ${outsideCount === 1 ? 'contour' : 'contours'} and ${holeCount} ${holeCount === 1 ? 'hole' : 'holes'}, ${dimension(width)} by ${dimension(height)}`}
                >
                  <g transform={`translate(0 ${height}) scale(1 -1)`}>
                    <path className="part-preview-fill" d={outlinePathData(drawing.loops)} fillRule="evenodd" />
                    {drawing.loops.map((loop, i) => (
                      <path key={i} className={drawing.holes[i] ? 'part-preview-hole' : 'part-preview-outside'} d={outlinePathData([loop])} fill="none" vectorEffect="non-scaling-stroke" />
                    ))}
                  </g>
                  <g className="part-preview-dims" strokeWidth={size * 0.0025}>
                    <line x1={0} y1={-pad * 0.45} x2={width} y2={-pad * 0.45} />
                    <line x1={0} y1={-pad * 0.62} x2={0} y2={-pad * 0.28} />
                    <line x1={width} y1={-pad * 0.62} x2={width} y2={-pad * 0.28} />
                    <text x={width / 2} y={-pad * 0.6} textAnchor="middle" fontSize={text}>{dimension(width)}</text>
                    <line x1={-pad * 0.45} y1={0} x2={-pad * 0.45} y2={height} />
                    <line x1={-pad * 0.62} y1={0} x2={-pad * 0.28} y2={0} />
                    <line x1={-pad * 0.62} y1={height} x2={-pad * 0.28} y2={height} />
                    <text transform={`translate(${-pad * 0.6} ${height / 2}) rotate(-90)`} textAnchor="middle" fontSize={text}>{dimension(height)}</text>
                    <path d={`M 0 ${height - pad * 0.12} V ${height} H ${pad * 0.12}`} fill="none" strokeWidth={size * 0.004} />
                    <text x={0} y={height + pad * 0.38} fontSize={text * 0.8}>ORIGIN · 0, 0</text>
                  </g>
                </svg>
              </div>
            ) : (
              <p className="part-preview-empty">This part has no closed contours to preview.</p>
            )}
          </div>
        </div>

        <dl className="part-preview-stats">
          <div><dt>Size</dt><dd>{dimension(width)} × {dimension(height)}</dd></div>
          <div><dt>Contours</dt><dd>{outsideCount} outside · {holeCount} {holeCount === 1 ? 'hole' : 'holes'}</dd></div>
          <div><dt>Cut length</dt><dd>{number(analysis.cutLengthIn, 2)}″ ({number(analysis.cutLengthIn * 25.4, 1)} mm)</dd></div>
        </dl>

        <div className="part-preview-footer">
          <p className="field-hint">{downloadDisabledReason ?? 'Blue outside contours and red holes, on separate layers. Apply kerf offsets in your cutting software.'}</p>
          <button type="button" className="primary-button" disabled={!!downloadDisabledReason || !drawing.loops.length} onClick={onDownload}>
            <Download size={15} />Download DXF
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
