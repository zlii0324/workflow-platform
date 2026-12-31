import {forwardRef,useEffect,useId,useImperativeHandle,useLayoutEffect,useRef,useState,type PointerEvent} from 'react'
import {ArrowRight,Boxes,Check,CircleStop,Code2,CornerDownLeft,GitBranch,GitMerge,Grid2X2,Minus,Plus,Repeat2,Search,Trash2,Workflow,X} from 'lucide-react'
import {isLocal,key,loopGroupLabel,ref,type Spec,type Ref,type Meta,type Binding,type BranchCondition,type WorkflowLoop} from './model.ts'
import {fieldLabel,fileOptions} from './inputModel.ts'
import {accepts,compileGraph,loopScope,type Card} from './graph.ts'
import {afterRemoval,editableLoops,loopGroupError,nextGroupId,setLoopGroup,updateLoop} from './loopGroups.ts'
import type {Generated} from './generated.ts'
import {useSession} from './session.tsx'
import {confirmAction} from './confirm.ts'
import {ResizeHandle} from './ResizeHandle.tsx'
import {RequiredMark} from './RequiredMark.tsx'
import {BranchDialog,conditionLabel} from './BranchDialog.tsx'
import {CategoryFilter} from './CategoryFilter.tsx'
import {groupByCategory,matchesResource,categoryName} from './categories.ts'
import './canvas.css'

const W=184,H=90,GAP=74
const defaultLoopSeconds=10
const loopLabel=(loop:WorkflowLoop)=>loop.count===0?'持续循环':loop.count>0?loop.count+' 次':'待设置'
const boardWidth=(cards:Card[])=>Math.max(570,...cards.map(c=>c.x+W+142))
function useInitialZoom(cards:Card[],preferred:number){
  const root=useRef<HTMLDivElement>(null)
  const [fit,resize]=useState(preferred),[manual,setZoom]=useState<number>()
  const width=useRef(boardWidth(cards)).current
  useLayoutEffect(()=>{
    const area=root.current?.querySelector('.board-scroll')
    if(!area||manual!==undefined)return
    // Fit short chains at both desktop widths. Preserve legibility for longer
    // chains and never reset the user's zoom while editing or resizing.
    const measure=()=>resize(Math.min(preferred,Math.max(.75,Math.floor(100*area.clientWidth/width)/100)))
    measure()
    const observer=new ResizeObserver(measure)
    observer.observe(area)
    return ()=>observer.disconnect()
  },[manual,preferred,width])
  const zoom=manual??fit
  const anchor=useRef<{x:number;y:number;left:number;top:number}|undefined>(undefined)
  useLayoutEffect(()=>{
    const area=root.current!.querySelector<HTMLElement>('.board-scroll')!
    if(anchor.current){
      const {x,y,left,top}=anchor.current
      area.scrollTo(x*zoom-left,y*zoom-top)
      anchor.current=undefined
    }
    function wheel(e:WheelEvent){
      if(!(e.ctrlKey||e.metaKey)||!e.deltaY)return
      e.preventDefault()
      const next=Math.min(1.5,Math.max(.35,zoom-Math.sign(e.deltaY)*.1))
      if(next===zoom)return
      const rect=area.getBoundingClientRect()
      const left=e.clientX-rect.left,top=e.clientY-rect.top
      anchor.current={x:(area.scrollLeft+left)/zoom,y:(area.scrollTop+top)/zoom,left,top}
      setZoom(next)
    }
    area.addEventListener('wheel',wheel,{passive:false})
    return ()=>area.removeEventListener('wheel',wheel)
  },[zoom])
  return {root,zoom,setZoom}
}
const find=(cards:Card[],id:string)=>cards.find(c=>c.id===id)
const parents=(cards:Card[])=>new Set(cards.flatMap(n=>n.depends_on))
const terminals=(cards:Card[])=>{
  const hasChild=parents(cards)
  return cards.filter(n=>!hasChild.has(n.id))
}
function arrange(cards:Card[]){
  const depth=new Map<string,number>()
  for(let i=0;i<cards.length;i++){
    for(const c of cards)if(c.depends_on.every(id=>depth.has(id)))
      depth.set(c.id,Math.max(0,...c.depends_on.map(id=>depth.get(id)!+1)))
    if(depth.size===cards.length)break
  }
  const layers=cards.map(c=>depth.get(c.id)??0)
  const counts=layers.map(n=>layers.filter(x=>x===n).length)
  const tallest=Math.max(...counts,1)
  return cards.map((card,i)=>({...card,x:132+layers[i]*(W+GAP),
    y:48+(layers.slice(0,i).filter(n=>n===layers[i]).length+(tallest-counts[i])/2)*134}))
}
function fromSpec(spec?:Spec):Card[]{
  const cards=(spec?.nodes??[]).map((n,i,nodes)=>({...n,x:n.x??0,y:n.y??0,
    bindings:n.bindings??{},depends_on:spec?.kind==='workflow'&&i?[nodes[i-1].id]:n.depends_on??[]}))
  return cards.every(c=>Number.isFinite(c.x)&&Number.isFinite(c.y)&&c.x>=90&&c.y>=0)?cards:arrange(cards)
}
function reconnect(c:Card,ids:string[]):Card{
  const bindings=Object.fromEntries(Object.entries(c.bindings).filter(([,v])=>v.source!=='node'||ids.includes(v.node!)))
  const {conditions,...keep}=c
  const active=Object.entries(conditions??{}).filter(([id])=>ids.includes(id))
  return {...keep,depends_on:ids,bindings,...(active.length?{conditions:Object.fromEntries(active)}:{})}
}
const condition=(card:Card,id:string)=>card.conditions&&Object.hasOwn(card.conditions,id)?card.conditions[id]:undefined
const loopActions=['end_round','exit_loop'] as const
type LoopAction=(typeof loopActions)[number]
const targets={
  end_round:{name:'本轮结束',detail:'等待下一轮',Icon:CornerDownLeft,wire:'end-round',
    hint:'有数据的分支仍按连线条件执行，处理完再等待下一轮。'},
  exit_loop:{name:'退出循环',detail:'停止整个助手',Icon:CircleStop,wire:'exit-loop',
    hint:'任一退出条件满足时，整个助手停止循环。未设置时需手动停止。'}
}
function withoutEnd(card:Card,action:LoopAction){
  const {[action]:_,...rest}=card
  return rest
}
const badge={always:'始终',empty:'为空',not_empty:'非空',eq:'等于',ne:'不等',regex:'正则'}
function edge(x:number,y:number,tx:number,ty:number){
  const bend=Math.max(36,Math.abs(tx-x)*.43)
  return 'M'+x+' '+y+' C'+(x+bend)+' '+y+', '+(tx-bend)+' '+ty+', '+tx+' '+ty
}
type Point={x:number;y:number}
// Each target has its own lanes below the graph. Use separate vertical rails
// when a workflow can both skip a round and exit the entire assistant.
function returnRoutes(cards:Card[],scopes:Record<LoopAction,Set<string>>,bottom:number){
  let first=bottom+46
  return loopActions.filter(action=>scopes[action].size).map(action=>{
    const exits=cards.filter(c=>c[action]&&scopes[action].has(c.id)).sort((a,b)=>a.x-b.x||b.y-a.y)
    const last=first+Math.max(0,exits.length-1)*38
    const center=(first+last)/2
    const lines=exits.map((c,i)=>{
      const x=c.x+W,top=c.y+H/2,y=first+i*38
      const fraction=exits.length>1?i/(exits.length-1):.5
      const rail=x+(action==='exit_loop'?24:14)+fraction*7,port=center+(fraction-.5)*34
      const d='M'+x+' '+top+' Q'+rail+' '+top+' '+rail+' '+(top+16)+' V'+(y-10)+
        ' Q'+rail+' '+y+' '+(rail-10)+' '+y+' H183 C155 '+y+' 159 '+port+' 131 '+port
      return {id:c.id,d,y,rule:c[action]!}
    })
    first=last+70
    return {action,center,last,lines}
  })
}
type GroupDraft={id:string;ids:Set<string>;settings:WorkflowLoop}
type View={editLoops?:boolean;groupDraft?:GroupDraft;editGroup?:(id:string)=>void;cards:Card[];library:Meta[];zoom:number;selected?:string;source?:string;select:(c:Card)=>void;
  start?:(id:string)=>void;connect?:(id:string)=>void;disconnect?:(a:string,b:string)=>void;
  editCondition?:(a:string,b:string)=>void;editEnd?:(action:LoopAction,id:string)=>void;
  change?:(cards:Card[])=>void;drop?:(meta:Meta,p:Point)=>void}
function Board({editLoops,groupDraft,editGroup,cards,library,zoom,selected,source,select,start,connect,disconnect,editCondition,editEnd,change,drop}:View){
  const marker='arrow'+useId().replace(/[^a-zA-Z0-9]/g,'')
  const board=useRef<HTMLDivElement>(null)
  const [drag,move]=useState<{id:string;dx:number;dy:number}>()
  const [cursor,track]=useState<Point>()
  const w=boardWidth(cards),bottom=Math.max(0,...cards.map(c=>c.y+H))
  const center=Math.round((Math.min(...cards.map(c=>c.y))+Math.max(...cards.map(c=>c.y))+H)/2)
  const current=source?find(cards,source):undefined
  const {repeated,followers,continuous}=loopScope(cards)
  const scopes={end_round:repeated,exit_loop:continuous}
  const looping=cards.some(c=>c.loop)
  const routes=returnRoutes(cards,scopes,bottom)
  const h=Math.max(210,(routes.at(-1)?.last??bottom)+44)
  const groups=groupKeys(cards)
  function point(e:{clientX:number;clientY:number}){
    const r=board.current!.getBoundingClientRect()
    return {x:Math.round((e.clientX-r.left)/zoom),y:Math.round((e.clientY-r.top)/zoom)}
  }
  function begin(e:PointerEvent<HTMLButtonElement>,c:Card){
    if(!change||e.button!==0)return
    const p=point(e)
    e.currentTarget.setPointerCapture(e.pointerId)
    move({id:c.id,dx:p.x-c.x,dy:p.y-c.y})
    start?.('')
    select(c)
  }
  function pointer(e:PointerEvent){
    if(!drag&&!source)return
    const p=point(e)
    if(source)track(p)
    if(drag)change?.(cards.map(c=>c.id!==drag.id?c:{...c,x:Math.max(110,p.x-drag.dx),y:Math.max(15,p.y-drag.dy)}))
  }
  const lines:{a:string;b:string;d:string;point?:Point;rule?:BranchCondition}[]=cards.flatMap(c=>(c.depends_on.length?c.depends_on:['']).map(id=>{
    const from=find(cards,id)
    return {a:id,b:c.id,d:edge(from?from.x+W:87,from?from.y+H/2:center,c.x,c.y+H/2),
      point:from?{x:(from.x+W+c.x)/2,y:(from.y+H+c.y)/2}:undefined,rule:condition(c,id)}
  }))
  if(!looping)for(const c of terminals(cards))lines.push({a:c.id,b:'',d:edge(c.x+W,c.y+H/2,w-95,center)})
  return <div className="board-scroll" onDragOver={e=>{if(drop)e.preventDefault()}} onDrop={e=>{
    e.preventDefault()
    const m=library.find(it=>key(it)===e.dataTransfer.getData('text/plain'))
    if(m)drop?.(m,point(e))
  }}>
    {!cards.length&&<div className="board-blank"><Boxes/><b>把左侧资源拖到这里</b><span>也可以点击资源添加节点</span></div>}
    <div style={{width:w*zoom,height:h*zoom}}>
      <div className="board-space" ref={board} style={{width:w,height:h,transform:'scale('+zoom+')'}}
        onPointerMove={pointer} onPointerUp={()=>move(undefined)} onPointerCancel={()=>{move(undefined);start?.('')}}
        onPointerDown={e=>{if(e.target===e.currentTarget)start?.('')}}>
        {!!cards.length&&<>
          <div className="bookend" style={{left:15,top:center-17}}>开始</div>
          {!looping&&<div className="bookend end" style={{left:w-95,top:center-17}}>结束</div>}
          {routes.map(({action,center,lines})=>{
            const {name,detail,Icon}=targets[action]
            const scope=scopes[action]
            const origin=source||(selected&&scope.has(selected)?selected:cards.find(c=>scope.has(c.id))?.id)
            const label=<><b><Icon/>{name}</b><small>{detail}</small></>
            return <div key={action} data-action={action} className="round-target" style={{top:center-28}}>
              {editEnd?<button type="button" className={'round-end'+(source&&scope.has(source)?' target':'')}
                disabled={!origin||!scope.has(origin)} aria-label={name} title={'连接循环内的流程，设置'+name+'条件'}
                onPointerUp={e=>{if(source&&e.pointerType==='mouse')editEnd(action,source)}}
                onClick={()=>{if(origin)editEnd(action,origin)}}>
                {label}
              </button>:<div className="round-end">{label}</div>}
              {!lines.length&&<span>{action==='exit_loop'?'未设置，需手动停止':editEnd?'连接输出口设置条件':'未设置本轮结束条件'}</span>}
            </div>
          })}
          <svg width={w} height={h} className="board-links">
            <defs>
              <marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0 0L7 3.5L0 7Z"/></marker>
              {routes.map(({action})=><marker key={action} id={marker+action} data-action={action} className="round-arrow"
                markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0L6 3L0 6Z"/></marker>)}
            </defs>
            {lines.map(l=><g key={JSON.stringify([l.a,l.b])}>
              <path className={'wire '+(!l.a||!l.b?'implicit':repeated.has(l.a)?'per-round':'')} d={l.d} markerEnd={'url(#'+marker+')'}/>
              {disconnect&&l.a&&l.b&&<path className={editCondition?'edit-wire':'cut-wire'} d={l.d}
                onClick={()=>(editCondition??disconnect)(l.a,l.b)}>
                <title>{editCondition?'设置连线条件':'点击断开'} {l.a} → {l.b}</title></path>}
            </g>)}
            {routes.map(({action,lines})=><g key={action} data-action={action}>
              {lines.map(({id,d})=><g key={id}>
                <path className={'wire '+targets[action].wire} d={d} markerEnd={'url(#'+marker+action+')'}/>
                {editEnd&&<path className="edit-wire" d={d} onClick={()=>editEnd(action,id)}><title>{id} → {targets[action].name}</title></path>}
              </g>)}
            </g>)}
            {current&&cursor&&<path className="wire drawing" d={edge(current.x+W,current.y+H/2,cursor.x,cursor.y)}/>}
          </svg>
          {!groupDraft&&lines.map(({a,b,point,rule})=>{
            if(!point||(!editCondition&&!rule))return null
            const title=a+' → '+b+' · '+conditionLabel(rule)
            const props={className:'branch-marker'+(rule?' configured':''),style:{left:point.x,top:point.y}}
            const id=JSON.stringify([a,b])
            return editCondition?<button {...props} key={id} type="button" title={'设置连线条件 '+title}
              aria-label={'设置连线条件 '+a+' → '+b} onClick={()=>editCondition(a,b)}>
              {rule?badge[rule.op]:<GitBranch/>}
            </button>:<span {...props} key={id} title={title}>{badge[rule!.op]}</span>
          })}
          {routes.map(({action,lines})=>lines.map(({id,y,rule})=>{
            const label=id+' · '+conditionLabel(rule,true),name=targets[action].name
            const props={className:'round-marker','data-action':action,style:{top:y},title:label+' → '+name}
            return editEnd?<button {...props} type="button" key={id} aria-label={'设置'+name+'条件 '+id}
              onClick={()=>editEnd(action,id)}>{label}</button>:<span {...props} key={id}>{label}</span>
          }))}
        </>}
        {cards.map(c=>{
          const m=library.find(x=>key(x)===key(c))??library.find(x=>isLocal(x)&&x.uuid===c.uuid)
          const Glyph=m?.kind==='step'?Code2:Workflow
          const inherited=followers.has(c.id)
          const group=c.loop?.group
          const picked=groupDraft?.ids.has(c.id)
          const unavailable=!!(groupDraft&&group&&group!==groupDraft.id)
          const label=group?loopGroupLabel(group):c.loop?loopLabel(c.loop):'每轮执行'
          return <div key={c.id} style={{left:c.x,top:c.y,width:W,height:H}} data-group={group}
            className={['flow-card',group&&!groupDraft&&groupColor(groups,group),groupDraft&&'pickable',picked&&'picked',
              selected===c.id&&!groupDraft&&'chosen',source===c.id&&'linking'].filter(Boolean).join(' ')}>
            <button className="card-drag" aria-pressed={picked} disabled={unavailable||(!m&&!change&&!groupDraft)} onPointerDown={e=>begin(e,c)}
              onClick={()=>select(c)} title={m?m.name+' · '+m.description:'此依赖未单独授权'}>
              <span><Glyph/> {c.id}{groupDraft?
                unavailable?<small>{label}</small>:<i className="group-check">{picked&&<Check/>}</i>:
                !editLoops&&(c.loop||inherited)&&<small className="loop-tag" title={label}><Repeat2/>{label}</small>}</span>
              <strong>{m?.name??'受限依赖'}</strong>
              <small>{group&&c.loop&&loopLabel(c.loop)+' · '}{c.loop?'间隔 '+(c.loop.interval_seconds>0?c.loop.interval_seconds+' 秒':'待设置'):c.depends_on.length>1?'汇合 · 等待 '+c.depends_on.length+' 个分支':c.depends_on.length?'上游 '+c.depends_on[0]:'从输入开始'}</small>
            </button>
            {editLoops&&change&&<LoopButton name={m?.name??c.id} loop={c.loop} inherited={inherited}
              onOpen={()=>{start?.('');select(c)}}
              editGroup={editGroup} onChange={loop=>change(updateLoop(cards,c,loop))}/>}
            {connect&&<button className={'jack in '+(source?'target':'')} aria-label={c.id+' 输入口'} title="连接上游"
              onPointerUp={e=>{if(source&&e.pointerType==='mouse')connect(c.id)}}
              onClick={()=>{if(source)connect(c.id)}}/>}
            {start&&<button className="jack out" title={repeated.has(c.id)?'连至下游输入口、「本轮结束」或「退出循环」':'从这里连至下游输入口'} aria-label={c.id+' 输出口'}
              onPointerDown={e=>{track(point(e));start(c.id)}}
              onClick={e=>{if(e.detail===0)start(c.id)}}/>}
          </div>
        })}
      </div>
    </div>
  </div>
}

function Zoom({zoom,set}:{zoom:number;set:(n:number)=>void}){
  return <div className="board-zoom" title="按住 Ctrl 或 ⌘，滚动鼠标滚轮缩放画布"><button title="缩小" onClick={()=>set(Math.max(.35,zoom-.1))}><Minus/></button>
    <button title="恢复 100%" onClick={()=>set(1)}>{Math.round(zoom*100)}%</button>
    <button title="放大" onClick={()=>set(Math.min(1.5,zoom+.1))}><Plus/></button></div>
}
const groupKeys=(cards:Card[])=>[...new Set(cards.flatMap(c=>c.loop?.group?[c.loop.group]:[]))]
const groupColor=(groups:string[],id:string)=>'group-color-'+(groups.indexOf(id)%3)
function GroupBar({cards,library,edit}:{cards:Card[];library:Meta[];edit?:(id:string)=>void}){
  const groups=groupKeys(cards)
  if(!groups.length)return null
  return <div className="loop-groups">
    {groups.map(group=>{
      const members=cards.filter(c=>c.loop?.group===group)
      const loop=members[0].loop!
      const title=members.map(c=>library.find(m=>key(m)===key(c))?.name??c.id).join('、')
      const info=<><Repeat2/><b>{loopGroupLabel(group)}</b> · {members.length} 个流程 · {loopLabel(loop)} · 间隔 {loop.interval_seconds} 秒</>
      return edit?<button type="button" key={group} className={groupColor(groups,group)} title={'编辑成员和间隔 · '+title}
        onClick={()=>edit(group)}>{info}</button>:
        <span key={group} className={groupColor(groups,group)} title={title}>{info}</span>
    })}
  </div>
}
type LoopProps={loop?:WorkflowLoop;inherited:boolean;onChange:(loop?:WorkflowLoop)=>void}
function LoopButton({name,loop,inherited,onOpen,onChange,editGroup}:LoopProps & {name:string;onOpen:()=>void;editGroup?:(id:string)=>void}){
  const id=useId()
  const panel=useRef<HTMLDivElement>(null)
  // A native popover stays above the scrolling, zoomed board and dismisses on Escape.
  return <>
    <button type="button" popoverTarget={id} className={'loop-trigger'+(loop||inherited?' loop-tag':'')}
      title={loop?.group?loopGroupLabel(loop.group)+' · 调整整组间隔和成员':loop?'调整循环间隔':inherited?'跟随上游循环，每轮执行一次':'开启持续循环，默认间隔 '+defaultLoopSeconds+' 秒'}
      onClick={()=>{
        if(panel.current?.matches(':popover-open'))return
        onOpen()
        if(!loop&&!inherited)onChange({count:0,interval_seconds:defaultLoopSeconds})
      }}>
      <Repeat2/>{loop?.group?loopGroupLabel(loop.group):loop?loopLabel(loop):inherited?'每轮执行':'添加循环'}
    </button>
    <div ref={panel} id={id} popover="auto" className="loop-popover" role="group" aria-label={name+'的循环设置'}>
      <header><b className="grow" title={name}>{loop?.group?loopGroupLabel(loop.group):name}</b>
        {loop?.group&&editGroup&&<button type="button" onClick={()=>{panel.current?.hidePopover();editGroup(loop.group!)}}>编辑成员</button>}
        <button type="button" aria-label="关闭循环设置" popoverTarget={id} popoverTargetAction="hide"><X/></button>
      </header>
      <LoopSettings loop={loop} inherited={inherited} onChange={next=>{
        onChange(next)
        if(!next)panel.current?.hidePopover()
      }} quick/>
    </div>
  </>
}
function LoopSettings({loop,inherited,onChange,quick,groupPick}:LoopProps & {quick?:boolean;groupPick?:boolean}){
  return <div className="loop-settings">
    {groupPick?<b><Repeat2 size={16}/>整组持续循环</b>:<label><Repeat2 size={16}/>{loop?.group?'整组执行':'流程执行'}
      <select value={loop?'continuous':'once'} onChange={e=>onChange(e.target.value==='once'?undefined:{count:0,interval_seconds:defaultLoopSeconds})}>
        <option value="once">{loop?.group?'关闭整组循环':inherited?'跟随上游':quick?'关闭循环':'执行一次'}</option>
        <option value="continuous">持续循环</option>
      </select>
    </label>}
    {inherited&&<p>{!loop?'按连线条件处理本轮结果，无需另设循环。默认跳过没有数据的分支。':
      '此处持续循环会阻止上游进入下一轮。如需逐轮处理，请选择「跟随上游」。'}</p>}
    {loop&&<>
      <label><span>间隔（秒）<RequiredMark/></span>
        <input type="number" min={1} max={86400} required value={loop.interval_seconds===-1?'':loop.interval_seconds}
          onChange={e=>onChange({...loop,interval_seconds:e.target.valueAsNumber||-1})}/>
      </label>
      {quick&&<div className="loop-presets" role="group" aria-label="常用间隔">
        {[5,defaultLoopSeconds,30,60].map(seconds=><button type="button" key={seconds}
          aria-pressed={loop.interval_seconds===seconds} onClick={()=>onChange({...loop,interval_seconds:seconds})}>
          {seconds} 秒
        </button>)}
      </div>}
      {!groupPick&&<p>{loop.group?'修改对整组生效。':''}每轮结束后按间隔继续，直到手动停止或满足退出条件。草稿调试只试跑一轮。</p>}
    </>}
  </div>
}
export function GraphPreview({spec,library,onOpen}:{spec:Spec;library:Meta[];onOpen:(r:Ref)=>void}){
  const cards=fromSpec(spec)
  const {root,zoom,setZoom}=useInitialZoom(cards,cards.length>1?.9:1)
  const branches=cards.flatMap(c=>c.depends_on.filter(id=>condition(c,id)).map(id=>
    <span key={JSON.stringify([id,c.id])}><b>{id} → {c.id}</b> · {conditionLabel(condition(c,id))}</span>))
  for(const c of cards)for(const action of loopActions)if(c[action])branches.push(
    <span className="round-label" data-action={action} key={action+c.id}>
      <b>{c.id} → {targets[action].name}</b> · {conditionLabel(c[action],true)}</span>)
  return <div ref={root} className="graph-shell preview">
    <div className="board-tools"><b className="grow">{spec.kind==='assistant'?'助手编排':'步骤流程'} · {cards.length} 个节点</b><Zoom zoom={zoom} set={setZoom}/></div>
    <GroupBar cards={cards} library={library}/>
    {spec.kind==='assistant'&&!!branches.length&&<div className="branch-summary"><b>连线条件</b>{branches}</div>}
    <Board cards={cards} library={library} zoom={zoom} select={c=>onOpen(c)}/>
    <ResizeHandle panel="preview"/>
    {cards.some(c=>c.loop?.count===0)&&<p className="board-hint">每轮结束后按间隔继续。{cards.some(c=>c.exit_loop)?
      '任一退出条件满足时，整个助手停止循环。也可在「长期运行助手」中手动停止。':
      '未设置退出条件，请在「长期运行助手」中手动停止。'}</p>}
    {isLocal(library.find(m=>key(m)===key(spec)))&&cards.some(c=>
      library.some(m=>m.uuid===c.uuid&&m.version!==c.version))&&<p className="board-hint bad">
      部分依赖的参数定义已变化。当前编排仍使用原依赖，可在编辑时选中对应节点更新。
    </p>}
  </div>
}

type Props=Generated & {kind:'workflow'|'assistant';library:Meta[];base?:Spec;initialDraft?:unknown;onDraft:(cards:Card[])=>void}
export const Canvas=forwardRef<{compile:()=>Promise<object>},Props>(function Canvas({kind,library:saved,base,initialDraft,onDraft,generatedSteps=[],generatedWorkflows=[]},handle){
  const {call}=useSession()
  const assistant=kind==='assistant'
  const generated=assistant?generatedWorkflows:generatedSteps
  const proposals=new Map(generated.map(spec=>[key(spec),spec]))
  const library:Meta[]=[...generated.map(spec=>({...spec,origin:'generated' as const})),...saved]
  const [cards,set]=useState<Card[]>(()=>editableLoops(Array.isArray(initialDraft)?initialDraft:fromSpec(base)))
  const [selected,choose]=useState(''),[source,start]=useState(''),[search,query]=useState(''),[warning,warn]=useState('')
  const {root,zoom,setZoom}=useInitialZoom(cards,.9)
  const [parallel,mode]=useState(false)
  const [groupDraft,setGroupDraft]=useState<GroupDraft>()
  const [branchFrom,setBranchFrom]=useState('')
  const [action,setAction]=useState<LoopAction>()
  const [loaded,store]=useState<Record<string,Spec>>({})
  const requests=useRef(new Map<string,Promise<Spec>>())
  const allowed=library.filter(x=>isLocal(x)&&(!x.status||x.status==='ready')&&x.kind===(assistant?'workflow':'step'))
  const [category,setCategory]=useState('')
  const groups=groupByCategory(allowed)
  const selectedCategory=groups.some(([name])=>name===category)?category:''
  const filtered=allowed.filter(m=>(!selectedCategory||categoryName(m.category)===selectedCategory)&&matchesResource(m,search))
  const selection=find(cards,selected)
  const {repeated,followers,continuous}=loopScope(cards)
  const scopes={end_round:repeated,exit_loop:continuous}
  const invalidEnds=cards.filter(c=>loopActions.some(a=>c[a]&&!scopes[a].has(c.id)))
  const upstream=branchFrom&&find(cards,branchFrom)
  const current=selection&&loaded[key(selection)]
  const replacement=selection&&allowed.find(m=>m.uuid===selection.uuid&&m.version!==selection.version)
  function read(c:Ref){
    const k=key(c)
    if(!requests.current.has(k)){
      const proposed=proposals.get(k)
      requests.current.set(k,(proposed?Promise.resolve(proposed):call<Spec>('get',ref(c))).then(spec=>{
        store(old=>({...old,[k]:spec}))
        return spec
      }).catch(e=>{requests.current.delete(k);throw e}))
    }
    return requests.current.get(k)!
  }
  useEffect(()=>{
    if(!selection)return
    for(const c of cards.filter(c=>c===selection||selection.depends_on.includes(c.id)))
      void read(c).catch(e=>warn(String(e)))
  },[selected,selection?.depends_on.join(','),selection&&key(selection),branchFrom,action])
  useImperativeHandle(handle,()=>({async compile(){
    if(groupDraft)throw Error('请先应用或取消画布上的组合循环。')
    const parts:Spec[]=[]
    for(const card of cards)parts.push(await read(card))
    return compileGraph(kind,cards,parts)
  }}))
  function change(next:Card[]){
    warn('');set(next);onDraft(next)
  }
  function editGroup(id?:string){
    const members=id?cards.filter(c=>c.loop?.group===id):selection&&!selection.loop?.group?[selection]:[]
    const settings=members[0]?.loop??{count:0,interval_seconds:defaultLoopSeconds}
    setGroupDraft({id:id??nextGroupId(cards),ids:new Set(members.map(c=>c.id)),settings})
    start('');warn('')
  }
  function toggleMember(card:Card){
    if(!groupDraft)return
    const ids=new Set(groupDraft.ids)
    const settings=ids.size===0&&card.loop?card.loop:groupDraft.settings
    if(!ids.delete(card.id))ids.add(card.id)
    setGroupDraft({...groupDraft,ids,settings})
  }
  const available=groupDraft?cards.filter(c=>!c.loop?.group||c.loop.group===groupDraft.id):[]
  const grouped=groupDraft&&setLoopGroup(cards,groupDraft.id,groupDraft.ids,groupDraft.settings)
  const groupIssue=groupDraft&&grouped&&(groupDraft.ids.size<2?'请至少选择两个流程。':
    groupDraft.settings.interval_seconds<1||groupDraft.settings.interval_seconds>86400||!Number.isInteger(groupDraft.settings.interval_seconds)?'循环间隔应为 1–86400 的整数秒。':
    loopGroupError(grouped))
  function add(meta:Meta,p?:Point){
    if(!allowed.some(x=>key(x)===key(meta)))return
    if(cards.length>=(assistant?30:100)){warn('已达到节点数量上限。');return}
    let i=1
    while(find(cards,'n'+i))i++
    const id='n'+i
    const ends=terminals(cards)
    const prev=assistant&&parallel?[]:ends.map(c=>c.id)
    const node:Card={...ref(meta),id,bindings:{},depends_on:prev,
      x:p?Math.max(110,p.x-W/2):prev.length?Math.max(...ends.map(c=>c.x))+W+GAP:132,
      y:p?Math.max(15,p.y-H/2):prev.length?ends[0].y:cards.length?Math.max(...cards.map(c=>c.y))+134:48}
    choose(id);start('');change([...cards,node])
    if(!p)requestAnimationFrame(()=>{
      const el=root.current?.querySelector('.board-scroll')
      if(el){el.scrollLeft=Math.max(0,(node.x+W+110)*zoom-el.clientWidth);el.scrollTop=Math.max(0,(node.y+H+60)*zoom-el.clientHeight)}
    })
  }
  function connect(id:string){
    start('')
    if(!source||id===source)return
    const dest=find(cards,id)
    if(!dest||dest.depends_on.includes(source))return
    if(!assistant&&(dest.depends_on.length||parents(cards).has(source))){
      warn('流程仅支持串行。请先点击原连线断开，再连接新节点。');return
    }
    const seen=new Set([source])
    for(const n of seen)for(const prev of find(cards,n)?.depends_on??[])seen.add(prev)
    if(seen.has(id)){warn('这条连线会形成循环。');return}
    const next=cards.map(c=>c===dest?{...c,depends_on:[...c.depends_on,source]}:c)
    const issue=loopGroupError(next)
    if(issue){warn(issue);return}
    change(next);choose(id)
  }
  function editCondition(from:string,to:string){
    start('');warn('');choose(to);setBranchFrom(from)
  }
  function editEnd(action:LoopAction,id:string){
    if(!scopes[action].has(id))return
    start('');warn('');choose(id);setAction(action)
  }
  function applyEnd(action:LoopAction,rule?:BranchCondition){
    change(cards.map(c=>c!==selection?c:rule?{...c,[action]:rule}:withoutEnd(c,action)))
    setAction(undefined)
  }
  function applyCondition(rule?:BranchCondition){
    const {conditions,...card}=selection!
    const next=rule?{...conditions,[branchFrom]:rule}:{...conditions}
    if(!rule)delete next[branchFrom]
    change(cards.map(c=>c!==selection?c:Object.keys(next).length?{...card,conditions:next}:card))
    setBranchFrom('')
  }
  async function disconnect(a:string,b:string){
    if(!await confirmAction('断开连线 '+a+' → '+b+'？','此连线的'+(assistant?'条件和':'')+'上游映射将被移除，保存前请核对输入。','断开连线'))return
    setBranchFrom('')
    change(cards.map(c=>c.id===b?reconnect(c,c.depends_on.filter(d=>d!==a)):c));start('');choose(b)
  }
  async function remove(c:Card){
    const name=library.find(x=>key(x)===key(c))?.name??c.id
    const last=proposals.has(key(c))&&!cards.some(other=>other!==c&&key(other)===key(c))
    const note=last?'这是该草稿资源的最后一次引用。移除后，未被其他节点使用的新'+(assistant?'流程和步骤':'步骤')+'也会从草稿中删除。':''
    if(!await confirmAction('移除「'+name+'」节点？','该节点及引用它的映射'+(assistant?'和连线条件':'')+'将从本机草稿移除，已入库的资源保持不变。'+note,'移除节点'))return
    change(afterRemoval(cards.filter(x=>x!==c).map(x=>{
      if(!x.depends_on.includes(c.id))return x
      const next=x.depends_on.filter(n=>n!==c.id)
      return reconnect(x,assistant?next:[...next,...c.depends_on])
    }),c.loop?.group))
    start('');choose('')
  }
  async function pattern(isParallel:boolean){
    if(cards.length>1&&!await confirmAction('重新编排全部节点？','将按添加顺序重排所有连线，并移除失效的上游映射和连线条件。','确认重排'))return
    const next=cards.map((c,i)=>reconnect(c,isParallel||i===0?[]:[cards[i-1].id]))
    const issue=loopGroupError(next)
    if(issue){warn(issue);return}
    change(arrange(next))
    mode(isParallel);start('')
  }
  function patch(diff:Partial<Card>){
    change(cards.map(c=>c.id===selected?{...c,...diff}:c))
  }
  function bind(field:string,b?:Binding){
    const bindings={...selection!.bindings}
    if(b)bindings[field]=b
    else delete bindings[field]
    patch({bindings})
  }
  const joins=cards.filter(n=>n.depends_on.length>1).length
  return <div className="graph-shell" ref={root}>
    <div className="board-tools">
      {groupDraft?<>
        <b>{loopGroupLabel(groupDraft.id)}</b>
        <span className="grow">已选 {groupDraft.ids.size} 个流程</span>
        <button onClick={()=>setGroupDraft({...groupDraft,ids:new Set(groupDraft.ids.size===available.length?[]:available.map(c=>c.id))})}>
          {groupDraft.ids.size===available.length?'取消全选':'全选'}</button>
        <button onClick={()=>setGroupDraft(undefined)}>取消</button>
        <button className="primary" disabled={!!groupIssue} onClick={()=>{
          if(grouped&&!groupIssue){change(grouped);choose('');setGroupDraft(undefined)}
        }}><Check/>应用循环</button>
      </>:<>
        <b>{assistant?'助手画布':'流程画布'}</b>
        <span className="grow">{cards.length} 个节点{assistant?' · '+joins+' 处汇合':' · 串行'}</span>
        {assistant&&<><button className="group-start" onClick={()=>editGroup()} disabled={cards.filter(c=>!c.loop?.group).length<2}
            title="选择两个或更多流程，统一设置循环间隔"><Repeat2/>组合循环</button>
          <button title="重连所有节点" onClick={()=>pattern(false)}><ArrowRight/>全部串行</button>
          <button title="断开所有依赖并从入口并行运行" onClick={()=>pattern(true)}><GitBranch/>全部并行</button></>}
        <button onClick={()=>change(arrange(cards))}><Grid2X2/>自动布局</button>
      </>}
      <Zoom zoom={zoom} set={setZoom}/>
    </div>
    {!groupDraft&&<GroupBar cards={cards} library={library} edit={editGroup}/>}
    <div className="board-body">
      {groupDraft?<div className="palette group-picker">
        <h3>点击画布选择流程</h3>
        <LoopSettings groupPick loop={groupDraft.settings} inherited={false}
          onChange={settings=>{if(settings)setGroupDraft({...groupDraft,settings})}}/>
        <p>{cards.some(c=>groupDraft.ids.has(c.id)&&c.loop&&!c.loop.group)?'选中的单独循环将改用整组设置。':'组内按连线条件执行，组外下游等待全组完成。'}整组持续运行，直到手动停止或满足退出条件。</p>
      </div>:<div className="palette">
        <h3>{assistant?'流程':'步骤'}库</h3>
        <div className="search"><Search size={16}/><input aria-label="搜索本机资源" value={search} onChange={e=>query(e.target.value)} placeholder="查找本机资源"/></div>
        {groups.length>1&&<CategoryFilter groups={groups} value={selectedCategory} onChange={setCategory}/>}
        {assistant&&<select aria-label="新增节点方式" value={parallel?'branch':'after'} onChange={e=>mode(e.target.value==='branch')}>
          <option value="after">接在末尾 / 汇合</option><option value="branch">新建并行分支</option></select>}
        {filtered.map(m=>
          <button key={key(m)} draggable onDragStart={e=>e.dataTransfer.setData('text/plain',key(m))}
            onClick={e=>{if(e.detail<=1)add(m)}} title={[categoryName(m.category),m.name,m.description].filter(Boolean).join(' · ')}><span className="grow">{m.name}{proposals.has(key(m))&&<small>待保存</small>}</span><Plus/></button>)}
        {!allowed.length&&<p>暂时没有本机{assistant?'流程':'步骤'}。可选择上方「{base?'AI 修订':'AI 编排'}」自动生成所需{assistant?'流程和步骤':'步骤'}。</p>}
        {!!allowed.length&&!filtered.length&&<><p>没有匹配的资源。</p><button onClick={()=>query('')}>清空搜索</button></>}
      </div>}
      <ResizeHandle panel="palette"/>
      <Board editLoops={assistant} cards={grouped??cards} library={library} selected={selected} zoom={zoom}
        groupDraft={groupDraft} select={groupDraft?toggleMember:c=>choose(c.id)} editGroup={editGroup}
        editCondition={assistant&&!groupDraft?editCondition:undefined}
        editEnd={assistant&&!groupDraft?editEnd:undefined}
        {...(!groupDraft&&{change,start,source,connect,disconnect,drop:add})}/>
    </div>
    <ResizeHandle panel="canvas"/>
    {groupDraft?<div className={'board-hint '+(groupIssue&&groupDraft.ids.size>=2?'bad':'')} role="status">
      {groupIssue||'下游全部完成后，整组等待 '+groupDraft.settings.interval_seconds+' 秒。点击「应用循环」保存到画布。'}
    </div>:<div className={'board-hint '+(warning?'bad':'')} role="status">
      {warning|| (source?'从 '+source+' 连线中。点击目标节点左侧圆点'+(repeated.has(source)?'、「本轮结束」或「退出循环」':'')+'，点击空白处取消。':
        repeated.size?'从输出口连至「本轮结束」，有数据的分支仍按条件执行。连至「退出循环」可设置整个助手的退出条件。':
        '拖动卡片调整位置，从右侧圆点连至下游左侧圆点。'+(assistant?'点击连线设置条件或断开。点击「添加循环」设置间隔。':'点击连线可断开。'))}
    </div>}
    {!groupDraft&&!!invalidEnds.length&&<div className="notice invalid-round" role="alert">
      <span className="grow">{invalidEnds.map(c=>c.id).join('、')} 已不在对应循环中。请恢复循环或移除失效条件。</span>
      <button type="button" onClick={()=>change(cards.map(c=>loopActions.reduce((next,a)=>
        c[a]&&!scopes[a].has(c.id)?withoutEnd(next,a):next,c)))}>移除失效条件</button>
    </div>}
    {!groupDraft&&selection&&<div className="inspector">
      <header><b className="grow">{selected} · {current?.name??'读取中…'}</b>
        <label title="选择「逐步确认关键操作」时单独询问"><input type="checkbox" checked={!!selection.confirm_required} onChange={e=>patch({confirm_required:e.target.checked})}/>标记为关键节点</label>
        <button onClick={()=>remove(selection)}><Trash2/>移除</button><button aria-label="收起节点详情" onClick={()=>choose('')}><X/></button>
      </header>
      {replacement&&<div className="notice">
        该节点的参数定义已变化，当前编排仍使用原依赖。更新后请核对输入和下游映射。
        <button onClick={()=>patch({version:replacement.version,bindings:{}})}>使用最新定义</button>
      </div>}
      {assistant&&<LoopSettings loop={selection.loop} inherited={followers.has(selection.id)}
        onChange={loop=>change(updateLoop(cards,selection,loop))}/>}
      {assistant&&loopActions.map(a=>{
        if(!scopes[a].has(selected)&&!selection[a])return null
        const {name,Icon,hint}=targets[a]
        const setLabel='设置'+name+'条件',removeLabel='移除'+name+'条件'
        return <div key={a} className="upstream round-controls" data-action={a}>
          <Icon size={16}/>{name}
          <div className="branch-controls">
            <button type="button" aria-label={setLabel} title={setLabel} disabled={!scopes[a].has(selected)}
              onClick={()=>editEnd(a,selected)}><span>{selection[a]?conditionLabel(selection[a],true):setLabel}</span></button>
            {selection[a]&&<button type="button" aria-label={removeLabel} title={removeLabel} onClick={()=>applyEnd(a)}><X/></button>}
          </div>
          <span>{hint}</span>
        </div>
      })}
      {selection.depends_on.length>0&&<div className="upstream"><GitMerge size={16}/>
        {assistant?'上游条件'+(selection.depends_on.length>1?' · 全部满足后继续':''):'上游'}
        {selection.depends_on.map(id=><div key={id} className="branch-controls">
          {assistant&&<button type="button" title="编辑连线条件" onClick={()=>editCondition(id,selected)}>
            <GitBranch/><span>{id} · {conditionLabel(condition(selection,id))}</span>
          </button>}
          <button title="断开此连线" aria-label={'断开连线 '+id+' → '+selected} onClick={()=>disconnect(id,selected)}>{!assistant&&id}<X/></button>
        </div>)}</div>}
      {current&&<div className="mapping">
        <div><h4>输入映射</h4>
          {Object.entries(current.input_schema.properties??{}).map(([name,p])=>{
            const binding=selection.bindings[name]
            const inputs=selection.depends_on.flatMap(id=>{
              const parent=find(cards,id)
              return Object.entries(parent&&loaded[key(parent)]?.output_schema.properties||{}).map(([field,out])=>({
                id,field,type:fieldLabel(out),compatible:accepts(out,p)
              }))
            })
            const mode=binding?.source==='node'?JSON.stringify([binding.node,binding.path?.slice(1)]):binding?.source??'auto'
            const suggested=inputs.filter(x=>x.compatible&&x.field===name)
            const complex=['array','object'].includes(p.type)
            return <div className="binding" key={name}>
              <label title={p.description}>{name} · {fieldLabel(p)}
                <select value={mode} onChange={e=>{
                  const value=e.target.value
                  if(value==='auto')bind(name)
                  else if(value==='input')bind(name,{source:'input',path:'/'+name})
                  else if(value==='constant')bind(name,{source:'constant',value:p.default??(p.type==='boolean'?false:complex?(p.type==='array'?[]:{}):p.type==='null'?null:p.type==='string'?'':0)})
                  else {const [node,field]=JSON.parse(value);bind(name,{source:'node',node,path:'/'+field})}
                }}>
                  <option value="auto">自动 · {suggested.length?suggested[0].id+'.'+name:'入口或手动映射'}</option>
                  <option value="input">入口参数</option>
                  {!fileOptions(p)&&!(p as {'x-sensitive'?:boolean})['x-sensitive']&&<option value="constant">固定值</option>}
                  {inputs.map(x=><option key={JSON.stringify([x.id,x.field])} value={JSON.stringify([x.id,x.field])} disabled={!x.compatible}>{x.id}.{x.field} · {x.type}</option>)}
                </select>
              </label>
              {binding?.source==='input'&&<input aria-label={name+' 入口参数名'} value={binding.path?.slice(1)??''}
                onChange={e=>bind(name,{source:'input',path:'/'+e.target.value})}/>}
              {binding?.source==='constant'&&<input aria-label={name+' 固定值'} placeholder={p.type==='string'?'文本':'JSON 值'}
                value={typeof binding.value==='string'?binding.value:JSON.stringify(binding.value)}
                onChange={e=>{let value:unknown=e.target.value;if(p.type!=='string')try{value=JSON.parse(e.target.value)}catch{}
                  bind(name,{source:'constant',value})}}/>}
            </div>
          })}
          {!Object.keys(current.input_schema.properties??{}).length&&<p>无需输入</p>}
        </div>
        <div><h4>节点输出</h4>
          {Object.entries(current.output_schema.properties??{}).map(([k,p])=><p key={k}><code>{k}</code> {fieldLabel(p)} · {p.description}</p>)}
          {!continuous.size&&terminals(cards).includes(selection)&&<p>此节点将返回最终结果。并行分支的同名字段由节点 ID 区分。</p>}
        </div>
      </div>}
    </div>}
    {selection&&upstream&&<BranchDialog
      from={upstream.id+' · '+(loaded[key(upstream)]?.name??'上游流程')} to={selected+' · '+(current?.name??'下游流程')}
      schema={loaded[key(upstream)]?.output_schema} loadError={warning} join={selection.depends_on.length>1}
      initial={condition(selection,upstream.id)} hasRoundEnd={!!upstream.end_round} apply={applyCondition} close={()=>setBranchFrom('')}
      disconnect={()=>disconnect(upstream.id,selected)}/>}
    {selection&&action&&<BranchDialog key={selected}
      from={selected+' · '+(current?.name??'当前流程')} to={targets[action].name} schema={current?.output_schema}
      loadError={warning} join={false} initial={selection[action]}
      round={{action,id:selected,select:id=>editEnd(action,id),options:cards.filter(c=>scopes[action].has(c.id)).map(c=>({
        id:c.id,name:library.find(m=>key(m)===key(c))?.name??'流程'
      }))}}
      apply={rule=>applyEnd(action,rule)} close={()=>setAction(undefined)} disconnect={()=>applyEnd(action)}/>}
  </div>
})
