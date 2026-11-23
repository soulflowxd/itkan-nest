import { Ruler, RotateCw, MoveHorizontal, Scan, Info } from 'lucide-react';
import { useJobStore } from '../stores/job-store';
import { defaultSettings, dimension, getStock, inToMm, number, settingsErrors, srppTextureUrl, thicknessLabel, type SheetSettings } from '../lib/materials';
import { useState } from 'react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { SegmentedControl } from './ui/toggle-group';

const UNIT_OPTIONS=[{value:'in',label:'in',ariaLabel:'Inches'},{value:'mm',label:'mm',ariaLabel:'Millimeters'}] as const;

function DimensionField({label,value,onChange,disabled,unit='in'}:{label:string;value:number;onChange:(n:number)=>void;disabled:boolean;unit?:'in'|'mm'}) {
  const [editing,setEditing]=useState<string|null>(null);
  const shown=unit==='mm'?inToMm(value):value;
  return <label className="dimension-field">{label}<div className="input-unit"><input key={unit} aria-label={label} inputMode="decimal" type="number" step="any" min="0" value={editing??String(Number(shown.toFixed(unit==='mm'?3:4)))} disabled={disabled} onFocus={()=>setEditing(String(Number(shown.toFixed(6))))} onChange={e=>{setEditing(e.target.value);onChange(unit==='mm'?Number(e.target.value)/25.4:Number(e.target.value));}} onBlur={()=>setEditing(null)}/><span>{unit}</span></div><span className="field-hint">{unit==='mm'?`${number(value,4)} in`:`${number(inToMm(value),3)} mm`}</span></label>;
}
export function StockPanel({stockId,onSelect,disabled}:{stockId:string;onSelect:(id:string)=>void;disabled:boolean}) {
  const [sheetUnit,setSheetUnit]=useState<'in'|'mm'>('in');
  const [placementUnit,setPlacementUnit]=useState<'in'|'mm'>('in');
  const {parts,settings,updateSettings}=useJobStore();
  const groups=[...new Set(parts.map(p=>p.stockId))];
  if(!groups.length)return <aside className="stock-panel"><div className="panel-section"><div className="section-heading"><span className="section-icon"><Ruler size={16}/></span><h2>Sheet setup</h2></div><p className="section-description">Upload a part and choose its material and thickness to set up a sheet.</p></div></aside>;
  const stock=getStock(stockId);
  const texture=srppTextureUrl(stock);
  const s=settings[stockId]??defaultSettings(stock);
  const update=(patch:Partial<SheetSettings>)=>updateSettings(stockId,patch);
  const errors=settingsErrors(s);
  return <aside className="stock-panel">
    <div className="panel-section"><div className="section-heading"><span className="section-icon"><Ruler size={16}/></span><h2>Sheet setup</h2></div>
      <p className="section-description">One material and thickness per sheet.</p>
      {groups.length>1&&<label>Material group<Select value={stockId} onValueChange={onSelect}><SelectTrigger aria-label="Active material group"><SelectValue/></SelectTrigger><SelectContent>{groups.map(id=><SelectItem value={id} key={id}>{getStock(id).material} · {thicknessLabel(getStock(id).thicknessMm)} · {getStock(id).color}</SelectItem>)}</SelectContent></Select></label>}
      <div className="stock-summary"><span className={`material-swatch ${stock.color.toLowerCase()}`} style={texture?{backgroundImage:`url(${texture})`,backgroundSize:'64px 64px'}:undefined}/><div><strong>{stock.material}</strong><p>{thicknessLabel(stock.thicknessMm)} · {stock.color}</p></div><span className="stock-vendor">SWYFT</span></div>
      <label>Sheet size<Select disabled={disabled} value={Math.abs(s.widthIn-stock.widthMm/25.4)<1e-8&&Math.abs(s.heightIn-stock.heightMm/25.4)<1e-8?'stock':'custom'} onValueChange={value=>{if(value==='stock')update({widthIn:stock.widthMm/25.4,heightIn:stock.heightMm/25.4});}}><SelectTrigger aria-label="Sheet size preset"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="stock">SWYFT stock · {number(stock.widthMm/25.4)}″ × {number(stock.heightMm/25.4)}″ ({stock.widthMm} × {stock.heightMm} mm)</SelectItem><SelectItem value="custom">Custom sheet / remnant</SelectItem></SelectContent></Select></label>
      <div className="placement-heading"><h3 className="subheading">Sheet dimensions</h3><SegmentedControl className="unit-switch" aria-label="Sheet dimension units" value={sheetUnit} onValueChange={setSheetUnit} options={UNIT_OPTIONS}/></div>
      <div className="field-pair dimension-pair"><DimensionField key={`width-${sheetUnit}`} label="Sheet width" value={s.widthIn} onChange={widthIn=>update({widthIn})} disabled={disabled} unit={sheetUnit}/><DimensionField key={`height-${sheetUnit}`} label="Sheet height" value={s.heightIn} onChange={heightIn=>update({heightIn})} disabled={disabled} unit={sheetUnit}/></div>
      <button className="text-button rotate-sheet" disabled={disabled} onClick={()=>update({widthIn:s.heightIn,heightIn:s.widthIn})}><RotateCw size={13}/>Swap width & height</button>
    </div>
    <div className="panel-section"><div className="placement-heading"><h3 className="subheading"><MoveHorizontal size={15}/>Placement rules</h3><SegmentedControl className="unit-switch" aria-label="Placement rule units" value={placementUnit} onValueChange={setPlacementUnit} options={UNIT_OPTIONS}/></div><div className="field-pair dimension-pair"><DimensionField label="Part spacing" value={s.gapIn} onChange={gapIn=>update({gapIn})} disabled={disabled} unit={placementUnit}/><DimensionField label="Edge margin" value={s.marginIn} onChange={marginIn=>update({marginIn})} disabled={disabled} unit={placementUnit}/></div>
      <label>Rotation<span className="static-field">Free rotation · automatic</span></label>
      <p className="field-hint">The optimizer chooses and refines any angle automatically. No angle or increment to enter.</p>
      <p className="field-hint"><Scan size={13}/>Small parts may fit inside large through-holes when the full part clears the cut path.</p>
      {errors.length>0&&<div className="error-message" role="alert">{errors.join(' ')}</div>}
    </div>
    <div className="panel-section export-guide"><h3 className="subheading">Cut layer guide</h3><div className="legend-row"><span className="line-swatch blue"/><div><strong>Outside contours</strong><p>Blue · outward kerf offset</p></div><span className="layer-code">05</span></div><div className="legend-row"><span className="line-swatch red"/><div><strong>Holes & internal cuts</strong><p>Red · inward kerf offset</p></div><span className="layer-code">01</span></div><p className="guide-note"><Info size={14}/><span>DXF uses nominal dimensions. Apply kerf compensation in your cutting software.</span></p></div>
    <div className="stock-footer">Inches first. Millimeters alongside.<br/><span>Current stock: {dimension(s.widthIn)} × {dimension(s.heightIn)}</span></div>
  </aside>;
}
