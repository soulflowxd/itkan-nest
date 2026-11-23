import { AVAILABLE_STOCKS, thicknessLabel } from '../lib/materials';
import { nearestStockThickness } from '../lib/reference/geometry/thickness';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';

export type StockChoice={material:string;thicknessMm:number|null;color:string};
export function choiceForMaterial(material:string, sourceThicknessMm?:number|null):StockChoice {
  const options=AVAILABLE_STOCKS.filter(s=>s.material===material);
  const thicknesses=[...new Set(options.map(s=>s.thicknessMm))];
  const thicknessMm=thicknesses.length===1?thicknesses[0]:nearestStockThickness(sourceThicknessMm,options)?.thicknessMm??null;
  const matching=options.filter(s=>s.thicknessMm===thicknessMm);
  return {material,thicknessMm,color:matching.length===1?matching[0].color:''};
}
export function StockSelector({value,onChange,disabled=false,sourceThicknessMm}:{value:StockChoice;onChange:(choice:StockChoice)=>void;disabled?:boolean;sourceThicknessMm?:number|null}) {
  const materials=[...new Set(AVAILABLE_STOCKS.map(s=>s.material))];
  const thicknesses=[...new Set(AVAILABLE_STOCKS.filter(s=>s.material===value.material).map(s=>s.thicknessMm))];
  const colors=[...new Set(AVAILABLE_STOCKS.filter(s=>s.material===value.material&&s.thicknessMm===value.thicknessMm).map(s=>s.color))];
  return <div className="stock-selector">
    <label>Material<Select value={value.material} disabled={disabled} onValueChange={material=>onChange(choiceForMaterial(material,sourceThicknessMm))}><SelectTrigger aria-label="Part material"><SelectValue placeholder="Select material"/></SelectTrigger><SelectContent>{materials.map(m=><SelectItem key={m} value={m}>{m}</SelectItem>)}</SelectContent></Select></label>
    <label>Thickness<Select value={value.thicknessMm===null?'':String(value.thicknessMm)} disabled={disabled||!value.material} onValueChange={raw=>{const mm=Number(raw);const matching=AVAILABLE_STOCKS.filter(s=>s.material===value.material&&s.thicknessMm===mm);onChange({...value,thicknessMm:mm,color:matching.length===1?matching[0].color:''});}}><SelectTrigger aria-label="Part thickness"><SelectValue placeholder={value.material?'Select thickness':'Select material first'}/></SelectTrigger><SelectContent>{thicknesses.map(mm=><SelectItem key={mm} value={String(mm)}>{thicknessLabel(mm)}</SelectItem>)}</SelectContent></Select></label>
    {colors.length>1&&<label>Color<Select value={value.color} disabled={disabled} onValueChange={color=>onChange({...value,color})}><SelectTrigger aria-label="Part color"><SelectValue placeholder="Select color"/></SelectTrigger><SelectContent>{colors.map(c=><SelectItem key={c} value={c}>{c}</SelectItem>)}</SelectContent></Select></label>}
  </div>;
}
