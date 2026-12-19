/**
 * Nesting benchmark: realistic part sets run through the same path the app
 * uses (nestJob), reporting time, sheets, material utilisation and any
 * validation errors. Run with `bun run bench` or `bunx tsx scripts/bench-nesting.ts [filter]`.
 */
import {nestJob} from '../src/lib/nest-job';
import {defaultSettings,getStock,type SheetSettings} from '../src/lib/materials';
import {fixturePart,rectangle} from '../src/lib/test-fixtures';
import type {JobPart} from '../src/lib/job';
import {polygonArea} from '../src/lib/validate-sheet';

type P={x:number;y:number};
const stockId='srpp-3-black';
const mm=(v:number)=>v/25.4;
const base=fixturePart();

function part(id:string,loops:P[][],quantity:number):JobPart {
  const pts=loops.flat();
  const minX=Math.min(...pts.map(p=>p.x)),minY=Math.min(...pts.map(p=>p.y));
  const shifted=loops.map(l=>l.map(p=>({x:p.x-minX,y:p.y-minY})));
  const all=shifted.flat();
  const width=Math.max(...all.map(p=>p.x)),height=Math.max(...all.map(p=>p.y));
  return fixturePart({id,name:id,stockId,quantity,analysis:{...base.analysis,boundingBox:{minX:0,minY:0,maxX:width,maxY:height,width,height},closedLoopCount:loops.length,loops:shifted.map(points=>({points,perimeterIn:0}))}});
}
const circle=(cx:number,cy:number,r:number,n=64)=>Array.from({length:n},(_,i)=>({x:cx+r*Math.cos(2*Math.PI*i/n),y:cy+r*Math.sin(2*Math.PI*i/n)}));
const ellipse=(w:number,h:number,n=240)=>Array.from({length:n},(_,i)=>({x:w/2*(1+Math.cos(2*Math.PI*i/n)),y:h/2*(1+Math.sin(2*Math.PI*i/n))}));
const star=(r:number,inner:number,spikes:number)=>Array.from({length:spikes*2},(_,i)=>{const a=Math.PI*i/spikes,rad=i%2?inner:r;return {x:r+rad*Math.cos(a),y:r+rad*Math.sin(a)};});
const lShape=(w:number,h:number,t:number)=>[{x:0,y:0},{x:w,y:0},{x:w,y:t},{x:t,y:t},{x:t,y:h},{x:0,y:h}];

const sheet=(over:Partial<SheetSettings>={}):SheetSettings=>({...defaultSettings(getStock(stockId)),widthIn:24,heightIn:24,gapIn:mm(1.5),marginIn:mm(1.5),rotation:'free',...over});

type Scenario={name:string;parts:JobPart[];settings:SheetSettings};
const scenarios:Scenario[]=[
  {name:'ellipses-14',settings:sheet(),parts:Array.from({length:7},(_,i)=>part(`ellipse${i}`,[ellipse(4+i*.3,1.5+i*.1)],2))},
  {name:'rects-40',settings:sheet(),parts:Array.from({length:8},(_,i)=>part(`rect${i}`,[rectangle(1.5+i*.6,1+((i*7)%5)*.5)],5))},
  {name:'l-brackets-20',settings:sheet(),parts:[part('l-big',[lShape(6,4,1)],10),part('l-small',[lShape(3,3,.75)],10)]},
  {name:'plates-holes',settings:sheet(),parts:[part('plate',[rectangle(8,8),circle(4,4,3)],4),part('peg',[rectangle(1.5,1.5)],12),part('washer',[circle(1,1,1,48),circle(1,1,.4,32)],8)]},
  {name:'stars-12',settings:sheet(),parts:[part('star',[star(1.8,.8,8)],12)]},
  {name:'small-run-120',settings:sheet(),parts:[part('tab',[rectangle(1.5,1),circle(.75,.5,.2,24)],120)]},
  // Robot-plate style jobs that need several sheets, where ordering and
  // search decide the sheet count.
  {name:'mixed-plates-multi',settings:sheet(),parts:[
    part('side-plate',[rectangle(14,6),circle(3,3,1.2),circle(11,3,1.2)],4),
    part('gusset',[lShape(7,7,2)],8),
    part('bracket',[lShape(4,3,1),circle(.5,.5,.2,24)],12),
    part('spacer',[ellipse(3,2,96),circle(1.5,1,.4,32)],16),
    part('gear',[star(2.2,1.7,16)],6),
    part('tab',[rectangle(2,1.2)],24),
  ]},
  {name:'long-parts-multi',settings:sheet(),parts:[
    part('rail',[rectangle(20,1.5)],10),
    part('arm',[rectangle(11,2.5),circle(1.25,1.25,.5,32),circle(9.75,1.25,.5,32)],10),
    part('plate',[rectangle(7,5)],10),
  ]},
];

const filter=process.argv[2];
const rows=[];
for(const s of scenarios){
  if(filter&&!s.name.includes(filter))continue;
  const start=performance.now();
  const group=nestJob(s.parts,{[stockId]:s.settings})[0];
  const ms=performance.now()-start;
  const material=s.parts.reduce((sum,p)=>{
    const areas=p.analysis.loops.map(l=>polygonArea(l.points)).sort((a,b)=>b-a);
    return sum+(areas[0]-areas.slice(1).reduce((t,a)=>t+a,0))*p.quantity;
  },0);
  const sheets=group.nest.sheetsUsed;
  const errors=Object.values(group.errors).flat().length;
  // Area of the box enclosing each sheet's parts, summed: lower is tighter even
  // when two layouts use the same number of sheets.
  let envelope=0;
  // nest-bench's "sheets of material": full sheets plus the used share of the
  // last one, measured along y since parts fill from the bottom.
  const last=group.nest.placements.filter(p=>p.sheetIndex===sheets-1);
  const inner=s.settings.heightIn-2*s.settings.marginIn;
  const lastUsed=last.length?(Math.max(...last.map(p=>p.y+p.height))-s.settings.marginIn)/inner:0;
  const sheetsOfMaterial=+(Math.max(0,sheets-1)+lastUsed).toFixed(3);
  for(let i=0;i<sheets;i++){
    const on=group.nest.placements.filter(p=>p.sheetIndex===i);
    if(!on.length)continue;
    const w=Math.max(...on.map(p=>p.x+p.width))-Math.min(...on.map(p=>p.x));
    const h=Math.max(...on.map(p=>p.y+p.height))-Math.min(...on.map(p=>p.y));
    envelope+=w*h;
  }
  // Fingerprint of the layout, so a speed-only change can prove it changed nothing.
  let hash=2166136261;
  for(const ch of JSON.stringify(group.nest.placements.map(p=>[p.partId,p.sheetIndex,p.x.toFixed(6),p.y.toFixed(6),p.rotationDeg.toFixed(6)]))){hash^=ch.charCodeAt(0);hash=Math.imul(hash,16777619)>>>0;}
  const row={scenario:s.name,layout:hash.toString(16),ms:Math.round(ms),placed:group.nest.placements.length,unplaced:group.nest.unplaced.length,sheets,material:sheetsOfMaterial,utilPct:+(100*material/(sheets*s.settings.widthIn*s.settings.heightIn||1)).toFixed(1),envelopeIn2:+envelope.toFixed(1),errors};
  rows.push(row);
  console.log(JSON.stringify(row));
}
console.log(`total ms: ${rows.reduce((t,r)=>t+r.ms,0)}`);
