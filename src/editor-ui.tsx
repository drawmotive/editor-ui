import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Loader, MantineProvider, MantineThemeProvider, mergeThemeOverrides } from '@mantine/core';
import type { EditorInstance, EditorPreferences, EditorSelectedObject, EditorSelectionSnapshot, EditorState } from '@drawmotive/editor';
import { callModel, projectSelection, selectionEdit, setModel, themeValue } from './selection-model.js';
import type { SelectionEdit, UiSelection } from './selection-model.js';
import { createEditorUiController, type EditorUiController } from './ui-controller.js';
import { DRAWING_TOOL_IDS, type DrawingToolId, type EditorRegionItem, type EditorUiOptions } from './ui-options.js';
import { CONTEXT_PANEL_IDS, contextTools, mapCanvasBounds, placeFloating, selectionSubjects } from './ui-model.js';
import { colorCss, colorVariable, LABELS, PanelButton, Separator, SHORTCUTS, ToolButton, ToolbarTooltipPosition, UiContext, uniform } from './controls.js';
import { CreationTooltip } from './creation-tooltip.js';
import { tooltipTheme } from './tooltip-theme.js';
import { phosphorTheme } from './mantine-icons.js';
import { EndpointIcon, Icon, PaletteIcon } from './icons.js';
import { AlignPanel, Colors, EndpointPanel, GroupPanel, MorePanel, RoutingPanel, StrokePanel, TitlePanel } from './panels.js';
import { useEditorHotkeys } from './use-editor-hotkeys.js';
import { SettingsPanel } from './settings.js';
import { NumberingPanel } from './numbering.js';
import { useGroupControls } from './groups.js';
import { QuickInsert } from './quick-insert.js';
import { createQuickInsertHistory, QUICK_INSERT_OBJECTS } from './quick-insert-model.js';

export interface EditorUiProps {
  editor: EditorInstance;
  options?: EditorUiOptions | false;
  controller?: EditorUiController;
  /** The container owning the native canvas. Portals remain inside this element. */
  container: HTMLElement;
  slots?: Readonly<Record<string,ReactNode>>;
  colorScheme?: 'light'|'dark';
  className?: string;
  style?: CSSProperties;
  onError?: (error: unknown) => void;
}
type SetNodeImage = (token: EditorSelectionSnapshot['token'], revision: EditorSelectionSnapshot['revision'],
  itemId: EditorSelectedObject['id'], data: Uint8Array | null) => Promise<EditorSelectionSnapshot>;

const idle:EditorState={revision:null,health:'healthy',editingEnabled:false,busy:true,canUndo:false,canRedo:false};

/** The SDK runtime accepts nonempty tool names, but its older declarations omit
 * native constraint shapes. Keep that compatibility widening at one boundary. */
function setDrawingTool(editor:EditorInstance,id:string) {
  const tool=DRAWING_TOOL_IDS.find(tool=>tool===id);
  if(tool===undefined||tool==='sketchyMode')throw new TypeError('Unknown drawing tool: '+id);
  const setTool=editor.setTool as (tool:Exclude<DrawingToolId,'sketchyMode'>)=>Promise<void>;
  return setTool.call(editor,tool);
}

/** Local UI observes immutable snapshots; every edit submits one native batch transaction. */
export function EditorUi(props:EditorUiProps) {
  // A sequential document replacement must release all previous UI effects and state.
  const lifetime=useRef({editor:props.editor,key:0});
  if(lifetime.current.editor!==props.editor)lifetime.current={editor:props.editor,key:lifetime.current.key+1};
  return <EditorUiOwner key={lifetime.current.key} {...props}/>;
}
function EditorUiOwner(props: EditorUiProps) {
  const [owned,setOwned]=useState<{editor:EditorInstance;options:EditorUiProps['options'];controller:EditorUiController}|null>(null);
  useEffect(()=>{
    if(props.controller)return;
    const controller=createEditorUiController(props.editor,props.options);
    setOwned({editor:props.editor,options:props.options,controller});
    return ()=>controller.dispose();
  },[props.editor,props.options,props.controller]);
  const controller=props.controller??(owned?.editor===props.editor&&owned.options===props.options?owned.controller:null);
  if(!controller)return null;
  if(controller.editor!==props.editor)throw new TypeError('UI controller belongs to a different editor');
  return <EditorUiSession {...props} controller={controller}/>;
}

/** Native reports the drop transaction's lifetime. The optional overlay owns the display delay. */
function ObjectDropLayoutStatus({ editor, container }: Pick<EditorUiProps, 'editor' | 'container'>) {
  const [status, setStatus] = useState<string | null>(null);
  useLayoutEffect(() => {
    setStatus(null);
    if (editor.lifecycle !== 'ready') return;
    const eventName = 'drawmotive:object-drop-layout';
    const win = container.ownerDocument.defaultView!;
    let timer: number | undefined;

    function update(event: Event) {
      const tip: unknown = (event as CustomEvent).detail;
      if (tip !== null && typeof tip !== 'string') return;
      win.clearTimeout(timer);
      setStatus(null);
      if (tip !== null) timer = win.setTimeout(() => setStatus(tip), 500);
    }

    function detach() {
      win.clearTimeout(timer);
      container.removeEventListener(eventName, update);
    }
    container.addEventListener(eventName, update);
    const stop = editor.onEvent('disposing', () => { detach(); setStatus(null); });
    return () => { stop(); detach(); };
  }, [container, editor]);

  return status && <div className="dm-object-drop-layout" role="status" aria-label={status} data-testid="object-drop-layout">
    <Loader size={18} color="var(--dm-text)" aria-hidden/>
    {status}
  </div>;
}

function EditorUiSession({editor,controller,container,slots={},colorScheme,className='',style,onError}:EditorUiProps & {controller:EditorUiController}) {
  const [ui,setUi]=useState(controller.ui),[state,setState]=useState<EditorState>(idle),[selection,setSelection]=useState<UiSelection|null>(null);
  const [preferences,setPreferences]=useState<EditorPreferences>({}),[panel,setPanel]=useState<string|null>(null),[error,setError]=useState<unknown>(null);
  const [pending,setPending]=useState<ReadonlySet<string>>(new Set()),[closed,setClosed]=useState(editor.lifecycle!=='ready');
  const [propertyEditToken,setPropertyEditToken]=useState<EditorSelectionSnapshot['token']|null>(null);
  const [quickInsert,setQuickInsert]=useState(false);
  const [insertHistory]=useState(()=>createQuickInsertHistory(()=>container.ownerDocument.defaultView!.localStorage));
  // Chrome uses Mantine typography; only an explicit host override may replace it.
  const fontFamily=style?.fontFamily;
  const alive=useRef(false),pendingRef=useRef(new Set<string>()),overlay=useRef<HTMLDivElement>(null),toolbar=useRef<HTMLFieldSetElement>(null);
  const selectionRef=useRef<EditorSelectionSnapshot|null>(null);
  const imagePicker=useRef<HTMLInputElement>(null);
  const uploadImage=useRef<((file: File)=>void)|null>(null);
  const stateRef=useRef<EditorState>(idle);
  const [position,setPosition]=useState({left:0,top:0});
  const errorCallback=useRef(onError);errorCallback.current=onError;
  const report=useCallback((reason:unknown)=>{if(!alive.current)return;setError(reason);try{errorCallback.current?.(reason);}catch{/* Host errors must not reject an event callback. */}},[]);
  useEffect(()=>{
    if(closed)return;
    alive.current=true;let cancelled=false,selectionEvents=0,preferenceEvents=0;
    const stops=[editor.onStateChanged(next=>{stateRef.current=next;setState(next);}),controller.onChanged(setUi),editor.onEvent('selectionChanged',next=>{
      const previous=selectionRef.current;selectionEvents++;selectionRef.current=next;setSelection(projectSelection(next));
      if(previous&&(previous.token.session!==next.token.session||previous.token.version!==next.token.version))setPanel(current=>current==='settings'||current==='drawingProperties'?current:null);
    }),editor.onPreferencesChanged(next=>{preferenceEvents++;setPreferences(next);}),editor.onDisposed(()=>setClosed(true))];
    // Each effect owns its responses. StrictMode can start a new effect while an
    // earlier get is still pending; replayed/new events also supersede initial reads.
    const reject=(reason:unknown)=>{if(!cancelled)report(reason);};
    void editor.getSelection().then(next=>{if(!cancelled&&selectionEvents===0){selectionRef.current=next;setSelection(projectSelection(next));}},reject);
    void editor.getPreferences().then(next=>{if(!cancelled&&preferenceEvents===0)setPreferences(next);},reject);
    return ()=>{cancelled=true;alive.current=false;stops.forEach(stop=>stop());};
  },[editor,controller,closed,report]);

  const run=useCallback(async(action:()=>Promise<unknown>,key='document'):Promise<boolean>=>{
    if(!alive.current||pendingRef.current.has(key))return false;
    pendingRef.current.add(key);setPending(new Set(pendingRef.current));setError(null);
    try {await action();return true;}
    catch(reason){
      report(reason);
      return false;
    } finally {pendingRef.current.delete(key);if(alive.current)setPending(new Set(pendingRef.current));}
  },[report]);
  const edit=useCallback<SelectionEdit>((description,changes,target)=>selection?run(async()=>{
    setPropertyEditToken(selection.token);
    try {await editor.editScene(selectionEdit(selection,description,changes,target));}
    finally {if(alive.current)setPropertyEditToken(null);}
  }):Promise.resolve(false),[editor,selection,run]);
  const activateTool=useCallback(async(tool:Exclude<DrawingToolId,'sketchyMode'>)=>{
    await setDrawingTool(editor,tool);
    if(alive.current)insertHistory.record(tool);
  },[editor,insertHistory]);
  const editingBlocked=!state.editingEnabled||state.health!=='healthy'||state.busy||pending.has('document');
  const groups=useGroupControls({editor,container,overlay,selection,revision:state.revision,
    enabled:!closed&&ui.enabled&&state.editingEnabled&&state.health==='healthy',busy:editingBlocked,setPanel,run});
  useEditorHotkeys({editor,container,ui,state:()=>stateRef.current,selection:()=>selectionRef.current,run,report,activateTool,
    groups:groups.available?groups:undefined,
    openQuickInsert:()=>{setPanel(null);setQuickInsert(true);}});
  const changePreferences=async(value:EditorPreferences)=>{await run(()=>editor.setPreferences(value),'preferences');};
  const subjects=selection?selectionSubjects(selection.items):[], item=subjects[0];
  const contextIds=contextTools(subjects,ui.contextToolbar,groups.primary).filter(id=>id!=='editText'||editor.textEditing!=='disabled');
  useEffect(()=>{
    if(closed||!ui.enabled||!state.editingEnabled||state.health!=='healthy'||state.busy)setQuickInsert(false);
  },[closed,ui.enabled,state.editingEnabled,state.health,state.busy]);
  // Property commits publish busy too. Keep this selection's panel tree mounted
  // so focus and nested controls survive; native gestures still hide the toolbar.
  const propertyEditPending=propertyEditToken!==null&&propertyEditToken.session===selection?.token.session&&propertyEditToken.version===selection?.token.version;
  const contextVisible=!state.busy||propertyEditPending;

  useLayoutEffect(()=>{
    if(closed||!overlay.current)return;
    const root=overlay.current,canvas=container.querySelector('canvas'),win=container.ownerDocument.defaultView!;
    function measure(){
      if(!root||!canvas||!toolbar.current||!selection?.anchor)return;
      const mapped=mapCanvasBounds(selection.anchor,canvas.getBoundingClientRect(),{width:canvas.clientWidth,height:canvas.clientHeight},root.getBoundingClientRect(),{width:root.clientWidth,height:root.clientHeight});
      const next=placeFloating(mapped,{width:toolbar.current.offsetWidth,height:toolbar.current.offsetHeight},{width:root.clientWidth,height:root.clientHeight});
      setPosition(old=>old.left===next.left&&old.top===next.top?old:next);
    }
    measure();const observer=new win.ResizeObserver(measure);observer.observe(root);if(canvas)observer.observe(canvas);if(toolbar.current)observer.observe(toolbar.current);
    win.addEventListener('scroll',measure,true);return()=>{observer.disconnect();win.removeEventListener('scroll',measure,true);};
  // Busy and enabled transitions can mount a new toolbar without changing the
  // retained selection. Measure and observe that DOM node after it is mounted.
  },[container,selection,closed,ui.enabled,state.busy,contextIds.join(',')]);

  if(closed||!ui.enabled)return null;
  const scheme=colorScheme??(preferences.darkTheme?'dark':'light');
  // The native selection resolves semantic colors from the document and host
  // appearance together; the UI must not carry a second drawing palette.
  const colors=selection?.items[0]?.resolved.themeColors;
  const paletteStyle=Object.fromEntries(colors&&typeof colors==='object'&&!Array.isArray(colors)
    ?Object.entries(colors).filter(([,value])=>typeof value==='string').map(([role,value])=>[colorVariable(role),value]):[]);
  const context={editor,ui,state:{...state,busy:state.busy||pending.has('document')},selection,panel,setPanel,run,edit};
  function builtin(id:string) {
    if(!ui.buttons[id as keyof typeof ui.buttons])return null;
    if(id==='selectObjects')return groups.available?<ToolButton key={id} icon={id} disabled={editingBlocked} onClick={()=>void groups.selectObjects()}/>:null;
    const disabled=(id==='undo'?!state.canUndo||editingBlocked:id==='redo'?!state.canRedo||editingBlocked:
      DRAWING_TOOL_IDS.some(tool=>tool===id)?editingBlocked:false);
    // Keep older host configurations working through the same Settings surface.
    if(id==='settings'||id==='drawingProperties')return <PanelButton key={id} id={id} label="Settings" button={<ToolButton icon="settings"/>}> <SettingsPanel preferences={preferences} onChange={changePreferences}/></PanelButton>;
    if(id==='help')return <PanelButton key={id} id="help" button={<ToolButton icon={id}/>}> <div className="dm-help"><strong>Keyboard shortcuts</strong>{Object.entries(SHORTCUTS).filter(([name])=>groups.supported||!['group','ungroup','renameGroup','deleteGroup'].includes(name)).map(([name,key])=><div key={name}>{LABELS[name]}<kbd>{key}</kbd></div>)}</div></PanelButton>;
    const invoke=()=>{
      if(id==='undo'||id==='redo')return editor[id]();
      if(id==='sketchyMode')return editor.setSketchyMode(!state.sketchyMode);
      if(id==='zoomIn'||id==='zoomOut'||id==='resetZoom')return editor.zoom(id==='zoomIn'?'in':id==='zoomOut'?'out':'reset');
      return activateTool(id as Exclude<DrawingToolId,'sketchyMode'>);
    };
    return <ToolButton key={id} icon={id} shortcut={SHORTCUTS[id]} disabled={disabled} selected={id==='sketchyMode'?state.sketchyMode:state.tool===id}
      onClick={()=>void run(invoke,['zoomIn','zoomOut','resetZoom'].includes(id)?'viewport':'document')}>
      {id==='resetZoom'?<span className="dm-zoom">{Math.round((state.zoom??1)*100)}%</span>:undefined}
    </ToolButton>;
  }
  function regionItem(id:EditorRegionItem) {
    if(id.startsWith('slot.'))return slots[id.slice(5)]==null?null:<span key={id} className="dm-slot">{slots[id.slice(5)]}</span>;
    if(!id.startsWith('host.'))return builtin(id);
    const action=ui.actions.find(action=>action.id===id);
    if(!action?.visible)return null;
    return <ToolButton key={id} aria-label={action.label} disabled={!action.enabled||pending.has(id)} className="dm-host-action" onClick={()=>void run(()=>controller.invokeAction(id),id)}>
      {action.icon&&<Icon name={action.icon}/>}<span>{pending.has(id)?action.label+'…':action.label}</span>
    </ToolButton>;
  }
  // The UI can also be hosted with SDK versions that do not expose this command.
  const setNodeImage=(editor as EditorInstance & {setNodeImage?: SetNodeImage}).setNodeImage;
  const hasNodeImage=selection?.items.length===1 ? item?.resolved.nodeImage : undefined;
  const nodeImageActions=selection&&typeof hasNodeImage==='boolean'&&typeof setNodeImage==='function' ? {
    hasImage:hasNodeImage,
    choose(){
      const input=imagePicker.current;
      if(!input)return;
      // A file can arrive after selection or document changes. Native revalidates the original target.
      const {token,revision}=selection, {id}=item;
      uploadImage.current=file=>void run(async()=>{
        // Bound browser allocation before handing bytes to the SDK's image input limit.
        if(file.size>16*1024*1024)throw new RangeError('The image input exceeds the supported size.');
        const bytes=new Uint8Array(await file.arrayBuffer());
        if(alive.current&&editor.lifecycle==='ready')await setNodeImage.call(editor,token,revision,id,bytes);
      });
      input.value='';
      input.click();
      setPanel(null);
    },
    remove(){
      void run(async()=>{
        await setNodeImage.call(editor,selection.token,selection.revision,item.id,null);
        if(alive.current)setPanel(null);
      });
    },
  } : undefined;
  async function copy(){if(selection)await editor.copyToClipboard(selection.token);}
  function contextButton(id:string){
    if(id==='group')return <ToolButton icon={id} shortcut={SHORTCUTS[id]} data-testid="context-toolbar-group" aria-description={groups.primary+' eligible objects'}
      onClick={()=>void groups.create()}><Icon name={id}/><span>Group ({groups.primary})</span></ToolButton>;
    if(id==='groupTheme')return <GroupPanel key={id} inline/>;
    const p=selection!.properties;
    const testId='context-toolbar-'+({strokeFillColor:'fill-color',strokeColor:'stroke-color',strokeStyle:'stroke-style',lineStartStyle:'line-start-style',lineEndStyle:'line-end-style',lineRouting:'line-connector-type',moreOptions:'more-options',groupTitleStyle:'group-title-style'}[id]??id.replace(/([a-z])([A-Z])/g,'$1-$2').toLowerCase());
    const selected=id==='bold'?uniform(p.bold):id==='italic'?uniform(p.italic):id==='cornerRadius'?(uniform(p.cornerRadius)??0)>0:id.startsWith('textSize')?uniform(p.textSize)===id.slice(8):undefined;
    const renameGroup=id==='editText'&&groups.available&&item?.kind==='Group';
    const direct=()=>{
      if(renameGroup)return groups.rename(item.id);
      if(id==='editText')return run(()=>editor.beginTextEditing(item?.id));
      if(id.startsWith('textSize'))return edit('Set text size',item=>[setModel(item,['fontStyle','size'],themeValue(item,'fontSizes',id.slice(8)))]);
      if(id==='bold')return edit('Toggle bold',item=>[setModel(item,['fontStyle','weight'],uniform(p.bold)===true?400:700)]);
      if(id==='italic')return edit('Toggle italic',item=>[setModel(item,['fontStyle','slant'],uniform(p.italic)===true?'Upright':'Italic')]);
      if(id==='cornerRadius')return edit('Toggle corner radius',item=>[callModel(item,'toggleCornerRadius')]);
      return edit('Swap endpoints',item=>[setModel(item,['startStyle'],item.model.endStyle),setModel(item,['endStyle'],item.model.startStyle)]);
    };
    const content=id==='strokeFillColor'?<span className="dm-stroke-fill" data-transparent={uniform(p.fillColor)?.role==='Transparent'?'':undefined}>
      <PaletteIcon fill={colorCss(uniform(p.fillColor)?.role,uniform(p.fillColor)?.argb)} style={{color:colorCss(uniform(p.fillColor)?.role==='Transparent'?'SecondaryStroke':uniform(p.fillColor)?.role)}}/>
      <PaletteIcon style={{color:colorCss(uniform(p.strokeColor)?.role,uniform(p.strokeColor)?.argb)}}/>
    </span>:id==='lineStartStyle'||id==='lineEndStyle'?<EndpointIcon value={uniform(id==='lineStartStyle'?p.lineStartStyle:p.lineEndStyle)??0} start={id==='lineStartStyle'}/>:undefined;
    const isPanel=CONTEXT_PANEL_IDS.includes(id);
    const button=<ToolButton icon={id} aria-label={renameGroup?LABELS.renameGroup:undefined} data-testid={testId} selected={selected} shortcut={SHORTCUTS[id]} disabled={id==='swapLineEndpoints'&&p.lineStartStyle.state==='Uniform'&&p.lineEndStyle.state==='Uniform'&&uniform(p.lineStartStyle)===uniform(p.lineEndStyle)}
      onClick={isPanel?undefined:()=>void direct()}>{content}</ToolButton>;
    if(!isPanel)return <span key={id}>{button}</span>;
    const panels:Record<string,ReactNode>={strokeFillColor:<Colors fill/>,strokeColor:<Colors/>,strokeStyle:<StrokePanel/>,textAlign:<AlignPanel/>,lineStartStyle:<EndpointPanel start/>,lineEndStyle:<EndpointPanel start={false}/>,lineRouting:<RoutingPanel/>,groupTheme:<GroupPanel/>,groupTitleStyle:<TitlePanel/>,numbering:<NumberingPanel item={item}/>,moreOptions:<MorePanel copy={copy} nodeImage={nodeImageActions} groupActions={groups.menu}
      ungroup={groups.available&&selection?.items.length===1&&item?.kind==='Group'?groups.ungroup:undefined}/>};
    const panelPosition=id==='moreOptions'&&position.top<(overlay.current?.clientHeight??0)/2?'bottom-start':'top-start';
    return <PanelButton key={id} id={id} button={button} position={panelPosition}>{panels[id]}</PanelButton>;
  }
  // Reset inherited host overrides before this provider creates scoped CSS variables.
  return <div ref={overlay} className={'dm-editor-ui '+className} style={{fontFamily,...paletteStyle,...style}} data-mantine-color-scheme={scheme}>
    <MantineThemeProvider inherit={false}>
    <MantineProvider forceColorScheme={scheme} theme={mergeThemeOverrides(phosphorTheme,tooltipTheme(scheme==='dark'),fontFamily?{fontFamily,headings:{fontFamily}}:{})} cssVariablesSelector=".dm-editor-ui" getRootElement={()=>overlay.current??undefined}>
      <UiContext.Provider value={context}>
        <ObjectDropLayoutStatus editor={editor} container={container}/>
        {typeof setNodeImage==='function'&&<input ref={imagePicker} type="file" accept="image/*" hidden onChange={event=>{
          const upload=uploadImage.current,file=event.currentTarget.files?.[0];
          uploadImage.current=null;
          if(file)upload?.(file);
        }}/>}
        {Object.entries(ui.regions).map(([id,region])=>{const children=region.items.map(regionItem).filter(Boolean);return region.visible&&children.length>0?<ToolbarTooltipPosition.Provider key={id} value={id.startsWith('top')?'bottom':'top'}><div className={'dm-toolbar dm-corner dm-'+id} role="toolbar" aria-label={id+' toolbar'} data-region={id}>{children}</div></ToolbarTooltipPosition.Provider>:null;})}
        {ui.drawingToolbar.visible&&ui.drawingToolbar.tools.some(id=>ui.buttons[id])&&<ToolbarTooltipPosition.Provider value={({left:'right',right:'left',top:'bottom',bottom:'top'} as const)[ui.drawingToolbar.position]}><fieldset className={'dm-toolbar dm-drawing dm-'+ui.drawingToolbar.position} disabled={editingBlocked} aria-label="Drawing tools" data-testid="drawing-toolbar">{ui.drawingToolbar.tools.map(builtin)}</fieldset></ToolbarTooltipPosition.Provider>}
        <CreationTooltip container={container}/>
        {quickInsert&&<QuickInsert container={container} usage={insertHistory.read()} disabled={editingBlocked}
          objects={QUICK_INSERT_OBJECTS.filter(item=>ui.buttons[item.id]).map(item=>({...item,shortcut:SHORTCUTS[item.id]}))}
          onClose={()=>setQuickInsert(false)} onSelect={async tool=>{
            if(editingBlocked||!ui.buttons[tool])return;
            if(await run(()=>activateTool(tool)))setQuickInsert(false);
          }}/>}
        {selection&&selection.anchor&&contextIds.length>0&&contextVisible&&<fieldset ref={toolbar} className="dm-toolbar dm-context" disabled={editingBlocked} style={position} aria-label="Selection tools" data-testid="context-toolbar" data-item-id={item?.id}>
          {contextIds.map((id,index)=>{
            if(id.startsWith('textSize')&&contextIds[index-1]?.startsWith('textSize'))return null;
            const sizes=id.startsWith('textSize')?contextIds.slice(index).filter((value,i,array)=>array.slice(0,i+1).every(entry=>entry.startsWith('textSize'))):null;
            return <span className="dm-context-entry" key={id}>{index>0&&(sizes||['bold','textAlign','strokeColor','strokeFillColor','group','moreOptions'].includes(id))&&<Separator/>}
              {sizes?<span className="dm-button-group">{sizes.map(contextButton)}</span>:contextButton(id)}</span>;
          })}
        </fieldset>}
        {groups.chrome}
        {error!=null&&<div className="dm-error" role="alert"><span>{(error as {message?:string})?.message??String(error)}</span><ToolButton aria-label="Dismiss error" icon="close" onClick={()=>setError(null)}/></div>}
      </UiContext.Provider>
    </MantineProvider>
    </MantineThemeProvider>
  </div>;
}
