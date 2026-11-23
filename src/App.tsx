import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ChevronRight, ChevronDown, FolderOpen, Save, Play, LoaderCircle, X, RotateCcw, CircleHelp, Download, Sun, Moon, CircleAlert, LogIn, KeyRound, LogOut } from 'lucide-react';
import { ImportPanel, type CadImportHandle } from './components/ImportPanel';
import { PartList } from './components/PartList';
import { StockPanel } from './components/StockPanel';
import { SheetPreview } from './components/SheetPreview';
import { currentJob, useJobStore } from './stores/job-store';
import { defaultSettings, getStock } from './lib/materials';
import { runNest, runServerNest } from './lib/worker-client';
import { parseJob, MAX_PROJECT_BYTES } from './lib/job';
import { downloadFile, exportSheet } from './lib/export-sheet';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './components/ui/dialog';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from './components/ui/alert-dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from './components/ui/dropdown-menu';
import { Hint, TooltipProvider } from './components/ui/tooltip';

export default function App() {
  const {name,setName,parts,settings,results,clear}=useJobStore();
  const [busy,setBusy]=useState<'import'|'nest'|null>(null);
  const [error,setError]=useState('');
  const [draggingFiles,setDraggingFiles]=useState(false);
  const dragDepth=useRef(0);
  const [active,setActive]=useState('srpp-3-black');
  const [sheetIndices,setSheetIndices]=useState<Record<string,number>>({});
  const [help,setHelp]=useState(false);
  const [reset,setReset]=useState(false);
  const [signInOpen,setSignInOpen]=useState(false);
  const [passwordOpen,setPasswordOpen]=useState(false);
  const [identifier,setIdentifier]=useState('');
  const [password,setPassword]=useState('');
  const [newPassword,setNewPassword]=useState('');
  const [confirmPassword,setConfirmPassword]=useState('');
  const [authError,setAuthError]=useState('');
  const [authBusy,setAuthBusy]=useState(false);
  const [admin,setAdmin]=useState(false);
  const [oauthAdmin,setOauthAdmin]=useState(false);
  const [adminAvailable,setAdminAvailable]=useState(false);
  const [oauthAvailable,setOauthAvailable]=useState(false);
  const [nestMode,setNestMode]=useState<'local'|'server'>('local');
  const [theme,setTheme]=useState<'light'|'dark'>(()=>{try{return localStorage.getItem('itkan-nest-theme')==='light'?'light':'dark';}catch{return 'dark';}});
  const themeSwitchTimer=useRef<number|null>(null);
  const themeSwitching=useRef(false);
  useEffect(()=>{document.documentElement.dataset.theme=theme;document.querySelector('meta[name="theme-color"]')?.setAttribute('content',theme==='dark'?'#0d1117':'#f7fcff');try{localStorage.setItem('itkan-nest-theme',theme);}catch{/* Storage may be disabled. */}},[theme]);
  useEffect(()=>()=>{if(themeSwitchTimer.current!==null)window.clearTimeout(themeSwitchTimer.current);document.documentElement.classList.remove('theme-preparing','theme-swipe','theme-to-light','theme-to-dark');},[]);
  function toggleTheme() {
    if(themeSwitching.current)return;
    const root=document.documentElement;
    const next=theme==='dark'?'light':'dark';
    if(window.matchMedia('(prefers-reduced-motion: reduce)').matches||!document.startViewTransition){setTheme(next);return;}
    themeSwitching.current=true;
    const toggle=root.querySelector('.theme-toggle')?.getBoundingClientRect();
    root.style.setProperty('--theme-origin-x',`${toggle ? toggle.left+toggle.width/2 : window.innerWidth}px`);
    root.style.setProperty('--theme-origin-y',`${toggle ? toggle.top+toggle.height/2 : 0}px`);
    root.classList.add('theme-preparing',`theme-to-${next}`);
    themeSwitchTimer.current=window.setTimeout(()=>{
      themeSwitchTimer.current=null;
      root.classList.add('theme-swipe');
      const transition=document.startViewTransition(()=>flushSync(()=>setTheme(next)));
      void transition.finished.finally(()=>{root.classList.remove('theme-preparing','theme-swipe','theme-to-light','theme-to-dark');themeSwitching.current=false;});
    },240);
  }
  useEffect(()=>{if(!import.meta.env.PROD)return;const refresh=()=>{void fetch('/api/auth/session',{cache:'no-store'}).then(response=>response.ok?response.json():null).then(data=>{setAdmin(!!data?.admin);setOauthAdmin(!!data?.oauthAdmin);setAdminAvailable(!!data?.configured);setOauthAvailable(!!data?.oauthConfigured);if(!data?.admin)setNestMode('local');}).catch(()=>{});};refresh();window.addEventListener('focus',refresh);return()=>window.removeEventListener('focus',refresh);},[]);
  const closeDialogs=useCallback(()=>{setHelp(false);setReset(false);setSignInOpen(false);setPasswordOpen(false);setPassword('');setNewPassword('');setConfirmPassword('');setAuthError('');},[]);
  async function signIn(event:React.FormEvent<HTMLFormElement>){
    event.preventDefault();setAuthBusy(true);setAuthError('');
    try{
      const response=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({identifier,password})});
      if(!response.ok){const body=await response.json().catch(()=>null);throw new Error(body?.error??'Sign-in failed.');}
      setAdmin(true);setSignInOpen(false);setPassword('');
    }catch(cause){setAuthError(cause instanceof Error?cause.message:'Sign-in failed.');}
    finally{setAuthBusy(false);}
  }
  async function setAdminPassword(event:React.FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(newPassword!==confirmPassword){setAuthError('Passwords do not match.');return;}
    setAuthBusy(true);setAuthError('');
    try{
      const response=await fetch('/api/auth/password',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:newPassword})});
      if(!response.ok){const body=await response.json().catch(()=>null);throw new Error(body?.error??'Could not save the password.');}
      setAdminAvailable(true);closeDialogs();
    }catch(cause){setAuthError(cause instanceof Error?cause.message:'Could not save the password.');}
    finally{setAuthBusy(false);}
  }
  const controller=useRef<AbortController|null>(null);
  const open=useRef<HTMLInputElement>(null);
  const cadImport=useRef<CadImportHandle>(null);
  const groups=[...new Set(parts.map(p=>p.stockId))];
  const stockId=groups.includes(active)?active:groups[0]??'srpp-3-black';
  const sheetSettings=settings[stockId]??defaultSettings(getStock(stockId));
  const group=results.find(g=>g.stockId===stockId);
  const previewSheets=group?group.nest.sheetsUsed:Math.max(sheetSettings.originalSheetCount??0,sheetSettings.markedSheetCount??0,parts.some(p=>p.stockId===stockId)?1:0);
  const sheetIndex=Math.min(sheetIndices[stockId]??0,Math.max(0,previewSheets-1));
  const canExport=!!group&&group.nest.placements.some(p=>p.sheetIndex===sheetIndex)&&!(group.errors[sheetIndex]?.length);
  function exportCurrentSheet() {
    if(!group)return;
    try {const file=exportSheet(group,sheetIndex,name);downloadFile(file.filename,file.dxf);}
    catch(e){setError(e instanceof Error?e.message:'Export failed.');}
  }
  async function nest() {
    if(!parts.length||busy)return;
    setBusy('nest');setError('');
    const control=new AbortController();controller.current=control;
    const snapshot=useJobStore.getState();
    try {const next=await (nestMode==='server'&&admin?runServerNest(snapshot.parts,snapshot.settings,control.signal):runNest(snapshot.parts,snapshot.settings,control.signal));useJobStore.getState().setResults(next,snapshot.revision);}
    catch(e){setError(e instanceof Error?e.message:'Nesting failed.');}
    finally {setBusy(null);controller.current=null;}
  }
  async function openFile(file?:File) {
    if(!file||busy)return;
    setBusy('import');
    try {if(file.size>MAX_PROJECT_BYTES)throw new Error('Project exceeds 20 MB.');const job=parseJob(await file.text());useJobStore.getState().loadJob(job);setError('');}
    catch(e){setError(e instanceof Error?e.message:'Project could not be opened.');}
    if(open.current)open.current.value='';
    setBusy(null);
  }
  return <TooltipProvider><div className="app-shell"
    onDragEnterCapture={e=>{if(e.dataTransfer.types.includes('Files')){dragDepth.current++;setDraggingFiles(true);}}}
    onDragLeaveCapture={()=>{dragDepth.current=Math.max(0,dragDepth.current-1);if(!dragDepth.current)setDraggingFiles(false);}}
    onDragOver={e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();}}
    onDrop={e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();}}
    onDropCapture={e=>{
      dragDepth.current=0;setDraggingFiles(false);
      const files=Array.from(e.dataTransfer.files);
      e.preventDefault();e.stopPropagation();
      if(busy||!files.length)return;
      if(files.some(file=>/\.json$/i.test(file.name))){
        if(files.length!==1){setError('Drop one project JSON by itself, or drop STEP/DXF files together.');return;}
        void openFile(files[0]);
      }else if(files.every(file=>/\.(step|stp|dxf)$/i.test(file.name))){
        setError('');void cadImport.current?.upload(files);
      }else setError('Drop STEP, STP or DXF parts, or a project JSON.');
    }}>
    {draggingFiles&&!busy&&<div className="project-drop-overlay" role="status"><FolderOpen size={32}/><strong>Drop STEP, DXF or project JSON</strong><span>Choose material and thickness after CAD import</span><small>A project JSON restores its saved nest and replaces the current job</small></div>}
    <header className="app-header combined-header">
      <a className="brand" href="/" aria-label="ITKAN Nest home"><img className="brand-logo" src="/brand/itkan-mark-black.png" width="40" height="40" alt=""/><span className="brand-lockup"><span className="brand-wordmark">ITKAN</span><span className="brand-light"> Nest</span></span></a>
      <div className="header-divider"/>
      <span className="workspace-breadcrumb">Workspace<ChevronRight size={13}/><span>Sheet nesting</span></span>
      <div className="job-name-wrap"><span className="job-name-icon"><FolderOpen size={18}/></span><input className="job-name" aria-label="Job name" value={name} maxLength={120} onChange={e=>setName(e.target.value)}/></div>
      <div className="job-actions">
        <input ref={open} type="file" accept=".json" className="sr-only" aria-label="Open saved job" disabled={!!busy} onChange={e=>void openFile(e.target.files?.[0])}/>
        <Hint label="Open a project JSON, or drop it anywhere on the workspace"><button className="text-button" disabled={!!busy} onClick={()=>open.current?.click()}><FolderOpen size={15}/><span>Open job</span></button></Hint>
        <Hint label={parts.length?'Download this job as an editable JSON project':'Add a part to save the job'}><span className="hint-wrap"><button className="text-button" disabled={!!busy||!parts.length||!name.trim()} onClick={()=>downloadFile(`${name.replace(/[^a-zA-Z0-9_-]/g,'-')}.nest.json`,JSON.stringify(currentJob()),'application/json')}><Save size={15}/><span>Save job</span></button></span></Hint>
        <Hint label="Start new job"><span className="hint-wrap"><button className="icon-button" aria-label="Start new job" disabled={!!busy||!parts.length} onClick={()=>setReset(true)}><RotateCcw size={15}/></button></span></Hint>
        <span className="toolbar-divider"/>
        <Hint label={canExport?'Export the selected sheet as DXF':'Nest the parts to export this sheet'}><span className="hint-wrap"><button className="secondary-button" disabled={!!busy||!canExport} onClick={exportCurrentSheet}><Download size={15}/>Export DXF</button></span></Hint>
        {busy==='nest'?<button className="primary-button" onClick={()=>controller.current?.abort()}><X size={16}/>Cancel nesting</button>:<button className="primary-button" onClick={()=>void nest()} disabled={!!busy||!parts.length}><Play size={15} fill="currentColor"/>Auto Nest</button>}
      </div>
      <div className="header-actions">
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger className="local-status compute-trigger" aria-label="Nesting computer"><span className="status-dot"/><span className="compute-label">{nestMode==='server'&&admin?'Vercel server':'Local workspace'}</span><ChevronDown size={13}/></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            <DropdownMenuLabel>Nesting computer</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={nestMode==='server'&&admin?'server':'local'} onValueChange={value=>setNestMode(value==='server'?'server':'local')}>
              <DropdownMenuRadioItem value="local" disabled={!!busy}><span className="flex flex-col gap-0.5"><strong className="font-semibold">Local workspace</strong><small className="text-[11px] text-muted-foreground">Calculate on this device</small></span></DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="server" disabled={!admin||!!busy}><span className="flex flex-col gap-0.5"><strong className="font-semibold">Vercel server</strong><small className="text-[11px] text-muted-foreground">{admin?'Calculate extracted contours online':adminAvailable?'Sign in as admin to enable':'Available to signed-in admins on the live site'}</small></span></DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator/>
            {!admin&&<DropdownMenuItem onSelect={()=>{setAuthError('');setSignInOpen(true);}}><LogIn size={14}/>Admin sign in</DropdownMenuItem>}
            {oauthAdmin&&<DropdownMenuItem onSelect={()=>{setAuthError('');setPasswordOpen(true);}}><KeyRound size={14}/>{adminAvailable?'Change password':'Set password'}</DropdownMenuItem>}
            {admin&&<DropdownMenuItem onSelect={()=>{void fetch('/api/auth/logout',{method:'POST'}).then(()=>{setAdmin(false);setOauthAdmin(false);setNestMode('local');});}}><LogOut size={14}/>Sign out</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
        <Hint label={theme==='dark'?'Sunrise to light mode':'Sunset to dark mode'}><button type="button" className="icon-button theme-toggle" aria-label={theme==='dark'?'Switch to light mode':'Switch to dark mode'} onClick={toggleTheme}><span className="theme-sky" aria-hidden="true"><Sun className="theme-sun" size={17}/><Moon className="theme-moon" size={17}/><span className="theme-horizon"/></span></button></Hint>
        <Hint label="How it works"><button className="icon-button" aria-label="How it works" onClick={()=>setHelp(true)}><CircleHelp size={18}/></button></Hint>
      </div>
    </header>
    {error&&<div className="global-error" role="alert"><span className="global-error-message"><CircleAlert size={15} aria-hidden="true"/>{error}</span><button aria-label="Dismiss error" className="icon-button" onClick={()=>setError('')}><X size={16}/></button></div>}
    <div className="workspace-grid"><aside className="parts-sidebar"><ImportPanel ref={cadImport} busy={!!busy} onActivity={isBusy=>setBusy(isBusy?'import':null)}/><PartList disabled={!!busy}/></aside><SheetPreview key={stockId} index={sheetIndex} onIndexChange={index=>setSheetIndices(s=>({...s,[stockId]:index}))} group={group} settings={sheetSettings} hasParts={parts.some(p=>p.stockId===stockId)} busy={busy==='nest'} onBlockedAreasChange={(index,blockedAreas)=>useJobStore.getState().markUsedAreas(stockId,index,blockedAreas)} onAddSheet={()=>useJobStore.getState().addMarkedSheet(stockId)} onRemoveSheet={index=>useJobStore.getState().removeMarkedSheet(stockId,index)}/><StockPanel stockId={stockId} onSelect={setActive} disabled={!!busy}/></div>
    <footer className="app-footer"><span>Built for the parts that build your robot.</span><span>{busy?<><LoaderCircle size={12} className="spin"/>{busy==='import'?'Reading CAD geometry':'Calculating layout'}</>:<><span className="status-dot"/>{nestMode==='server'&&admin?'Server nesting available; CAD stays on your device':'Geometry processed on your device'}</>}</span></footer>
    <Dialog open={signInOpen} onOpenChange={value=>{if(!value)closeDialogs();}}>
      <DialogContent className="admin-login max-w-[420px]" closeLabel="Close sign in">
        <DialogHeader><DialogTitle>Admin sign in</DialogTitle><DialogDescription>Sign in to run nesting on the Vercel server. You can keep using this device without an account.</DialogDescription></DialogHeader>
        <form onSubmit={e=>void signIn(e)}><label htmlFor="admin-identifier">Email or username</label><input id="admin-identifier" autoComplete="username" value={identifier} onChange={e=>setIdentifier(e.target.value)} required maxLength={254} autoFocus/><label htmlFor="admin-password">Password</label><input id="admin-password" type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} required/>{authError&&<p role="alert" className="admin-login-error">{authError}</p>}{import.meta.env.PROD&&!adminAvailable&&<p className="field-hint">No password has been set yet. Sign in with Vercel to set one.</p>}<button className="primary-button" type="submit" disabled={authBusy||!import.meta.env.PROD||!adminAvailable}>{authBusy?<><LoaderCircle size={15} className="spin"/>Signing in…</>:'Sign in'}</button></form>
        {oauthAvailable&&<a className="secondary-button admin-oauth-link" href="/api/auth/start">Sign in with Vercel</a>}
        {!import.meta.env.PROD&&<p className="field-hint">Admin sign-in is available on the deployed site.</p>}
      </DialogContent>
    </Dialog>
    <Dialog open={passwordOpen} onOpenChange={value=>{if(!value)closeDialogs();}}>
      <DialogContent className="admin-login max-w-[420px]" closeLabel="Close password setup">
        <DialogHeader><DialogTitle>{adminAvailable?'Change admin password':'Set admin password'}</DialogTitle><DialogDescription>Your Vercel sign-in verifies your admin account. The site stores only a salted password hash.</DialogDescription></DialogHeader>
        <form onSubmit={e=>void setAdminPassword(e)}><label htmlFor="new-admin-password">New password</label><input id="new-admin-password" type="password" autoComplete="new-password" minLength={10} maxLength={256} value={newPassword} onChange={e=>setNewPassword(e.target.value)} required autoFocus/><label htmlFor="confirm-admin-password">Confirm password</label><input id="confirm-admin-password" type="password" autoComplete="new-password" minLength={10} maxLength={256} value={confirmPassword} onChange={e=>setConfirmPassword(e.target.value)} required/>{authError&&<p role="alert" className="admin-login-error">{authError}</p>}<button className="primary-button" type="submit" disabled={authBusy}>{authBusy?<><LoaderCircle size={15} className="spin"/>Saving…</>:'Save password'}</button></form>
      </DialogContent>
    </Dialog>
    <Dialog open={help} onOpenChange={setHelp}>
      <DialogContent className="help-dialog" closeLabel="Close help">
        <DialogHeader><DialogTitle>From CAD to a nested sheet</DialogTitle><DialogDescription className="sr-only">How to import parts, nest them and export DXF sheets.</DialogDescription></DialogHeader>
        <ol className="help-steps"><li>Upload one flat part per STEP or DXF file, then choose its material, thickness and color.</li><li>Set quantities and sheet dimensions. Every dimension shows inches and millimeters.</li><li>Run Auto Nest once to see the original sheet count. Then select any sheet, mark its used areas, and re-nest to compare counts. Add another sheet with + Sheet.</li><li>Auto Nest creates separate sheets for each material, color and thickness.</li><li>Use the sheet controls in the preview to switch sheets, and the material group selector in Sheet setup to switch materials. Export a DXF for each sheet. Blue contours use outward offsets; red holes use inward offsets in your CAM software.</li></ol>
        <p className="field-hint">STEP supports uniform flat extrusions with through-holes. Bent parts, assemblies and disconnected profiles must be exported as separate flat parts. Nesting uses a contour grid with automatic free rotation.</p>
        <p className="field-hint">Save job downloads an editable JSON project to your device. Open job restores it. Export DXF downloads the selected sheet for your cutting software. No files or jobs are stored on a server.</p>
        <a href="/samples/bearing-plate.step" download className="text-button justify-self-start">Download sample STEP ↗</a>
      </DialogContent>
    </Dialog>
    <AlertDialog open={reset} onOpenChange={setReset}>
      <AlertDialogContent>
        <AlertDialogHeader><AlertDialogTitle>Start a new job?</AlertDialogTitle><AlertDialogDescription>This clears every part and layout. Save the current job first if you want to keep it.</AlertDialogDescription></AlertDialogHeader>
        <AlertDialogFooter><AlertDialogCancel className="secondary-button">Keep editing</AlertDialogCancel><AlertDialogAction className="primary-button" onClick={()=>{clear();setError('');}}>Start new job</AlertDialogAction></AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div></TooltipProvider>;
}
