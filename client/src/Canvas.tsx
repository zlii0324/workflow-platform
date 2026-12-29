import {forwardRef,useEffect,useId,useImperativeHandle,useLayoutEffect,useRef,useState,type PointerEvent} from 'react'
import {ArrowRight,Boxes,Code2,GitBranch,GitMerge,Grid2X2,Minus,Plus,Search,Trash2,Workflow,X} from 'lucide-react'
import {isLocal,key,ref,type Spec,type Ref,type Meta,type Binding} from './model.ts'
import {fieldLabel,fileOptions} from './inputModel.ts'
import {accepts,compileGraph,type Card} from './graph.ts'
import type {Generated} from './generated.ts'
import {useSession} from './session.tsx'
import {confirmAction} from './confirm.ts'
import './canvas.css'

const W=184,H=90,GAP=74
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
  return {root,zoom:manual??fit,setZoom}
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
  return {...c,depends_on:ids,bindings}
}
function edge(x:number,y:number,tx:number,ty:number){
  const bend=Math.max(36,Math.abs(tx-x)*.43)
  return 'M'+x+' '+y+' C'+(x+bend)+' '+y+', '+(tx-bend)+' '+ty+', '+tx+' '+ty
}
type Point={x:number;y:number}
type View={cards:Card[];library:Meta[];zoom:number;selected?:string;source?:string;select:(c:Card)=>void;
  start?:(id:string)=>void;connect?:(id:string)=>void;disconnect?:(a:string,b:string)=>void;
  change?:(cards:Card[])=>void;drop?:(meta:Meta,p:Point)=>void}
function Board({cards,library,zoom,selected,source,select,start,connect,disconnect,change,drop}:View){
  const marker='arrow'+useId().replace(/[^a-zA-Z0-9]/g,'')
  const board=useRef<HTMLDivElement>(null)
  const [drag,move]=useState<{id:string;dx:number;dy:number}>()
  const [cursor,track]=useState<Point>()
  const w=boardWidth(cards),h=Math.max(210,...cards.map(c=>c.y+H+44))
  const center=Math.round((Math.min(...cards.map(c=>c.y))+Math.max(...cards.map(c=>c.y))+H)/2)
  const current=source?find(cards,source):undefined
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
  const lines=cards.flatMap(c=>(c.depends_on.length?c.depends_on:['']).map(id=>{
    const from=find(cards,id)
    return {a:id,b:c.id,d:edge(from?from.x+W:87,from?from.y+H/2:center,c.x,c.y+H/2)}
  }))
  for(const c of terminals(cards))lines.push({a:c.id,b:'',d:edge(c.x+W,c.y+H/2,w-95,center)})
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
          <div className="bookend end" style={{left:w-95,top:center-17}}>结束</div>
          <svg width={w} height={h} className="board-links">
            <defs><marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0 0L7 3.5L0 7Z" fill="#75849a"/></marker></defs>
            {lines.map(l=><g key={JSON.stringify([l.a,l.b])}>
              <path className={'wire '+(!l.a||!l.b?'implicit':'')} d={l.d} markerEnd={'url(#'+marker+')'}/>
              {disconnect&&l.a&&l.b&&<path className="cut-wire" d={l.d} onClick={()=>disconnect(l.a,l.b)}><title>点击断开 {l.a} → {l.b}</title></path>}
            </g>)}
            {current&&cursor&&<path className="wire drawing" d={edge(current.x+W,current.y+H/2,cursor.x,cursor.y)}/>}
          </svg>
        </>}
        {cards.map(c=>{
          const m=library.find(x=>key(x)===key(c)),Glyph=m?.kind==='step'?Code2:Workflow
          return <div key={c.id} style={{left:c.x,top:c.y,width:W,height:H}} className={'flow-card '+(selected===c.id?'chosen ':'')+(source===c.id?'linking':'')}>
            <button className="card-drag" disabled={!m&&!change} onPointerDown={e=>begin(e,c)}
              onClick={()=>select(c)} title={m?m.name+' · '+m.description:'此依赖未单独授权'}>
              <span><Glyph/> {c.id}<small>v{c.version}</small></span>
              <strong>{m?.name??'受限依赖'}</strong>
              <small>{c.depends_on.length>1?'汇合 · 等待 '+c.depends_on.length+' 个分支':c.depends_on.length?'上游 '+c.depends_on[0]:'从输入开始'}</small>
            </button>
            {connect&&<button className={'jack in '+(source?'target':'')} aria-label={c.id+' 输入口'} title="连接上游"
              onPointerUp={e=>{if(source&&e.pointerType==='mouse')connect(c.id)}}
              onClick={()=>{if(source)connect(c.id)}}/>}
            {start&&<button className="jack out" title="从这里连至下游输入口" aria-label={c.id+' 输出口'}
              onPointerDown={e=>{track(point(e));start(c.id)}}
              onClick={e=>{if(e.detail===0)start(c.id)}}/>}
          </div>
        })}
      </div>
    </div>
  </div>
}

function Zoom({zoom,set}:{zoom:number;set:(n:number)=>void}){
  return <div className="board-zoom"><button title="缩小" onClick={()=>set(Math.max(.35,zoom-.1))}><Minus/></button>
    <button title="恢复 100%" onClick={()=>set(1)}>{Math.round(zoom*100)}%</button>
    <button title="放大" onClick={()=>set(Math.min(1.5,zoom+.1))}><Plus/></button></div>
}
export function GraphPreview({spec,library,onOpen}:{spec:Spec;library:Meta[];onOpen:(r:Ref)=>void}){
  const cards=fromSpec(spec)
  const {root,zoom,setZoom}=useInitialZoom(cards,cards.length>1?.9:1)
  return <div ref={root} className="graph-shell preview">
    <div className="board-tools"><b className="grow">{spec.kind==='assistant'?'助手编排':'步骤流程'} · {cards.length} 个节点</b><Zoom zoom={zoom} set={setZoom}/></div>
    <Board cards={cards} library={library} zoom={zoom} select={c=>onOpen(c)}/>
  </div>
}

type Props=Generated & {kind:'workflow'|'assistant';library:Meta[];base?:Spec;initialDraft?:unknown;onDraft:(cards:Card[])=>void}
export const Canvas=forwardRef<{compile:()=>Promise<object>},Props>(function Canvas({kind,library:saved,base,initialDraft,onDraft,generatedSteps=[],generatedWorkflows=[]},handle){
  const {call}=useSession()
  const assistant=kind==='assistant'
  const generated=assistant?generatedWorkflows:generatedSteps
  const proposals=new Map(generated.map(spec=>[key(spec),spec]))
  const library:Meta[]=[...generated.map(spec=>({...spec,origin:'generated' as const})),...saved]
  const [cards,set]=useState<Card[]>(()=>Array.isArray(initialDraft)?initialDraft:fromSpec(base))
  const [selected,choose]=useState(''),[source,start]=useState(''),[search,query]=useState(''),[warning,warn]=useState('')
  const {root,zoom,setZoom}=useInitialZoom(cards,.9)
  const [parallel,mode]=useState(false)
  const [loaded,store]=useState<Record<string,Spec>>({})
  const requests=useRef(new Map<string,Promise<Spec>>())
  const allowed=library.filter(x=>isLocal(x)&&(!x.status||x.status==='ready')&&x.kind===(assistant?'workflow':'step'))
  const filtered=allowed.filter(m=>[m.name,m.description,m.category,...m.tags??[]].join(' ').toLowerCase().includes(search.trim().toLowerCase()))
  const selection=find(cards,selected)
  const current=selection&&loaded[key(selection)]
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
  },[selected,selection?.depends_on.join(','),selection&&key(selection)])
  useImperativeHandle(handle,()=>({async compile(){
    const parts:Spec[]=[]
    for(const card of cards)parts.push(await read(card))
    return compileGraph(kind,cards,parts)
  }}))
  function change(next:Card[]){
    warn('');set(next);onDraft(next)
  }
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
    change(cards.map(c=>c===dest?{...c,depends_on:[...c.depends_on,source]}:c));choose(id)
  }
  async function disconnect(a:string,b:string){
    if(!await confirmAction('断开连线 '+a+' → '+b+'？','依赖此连线的上游映射将被移除，保存前请核对输入。','断开连线'))return
    change(cards.map(c=>c.id===b?reconnect(c,c.depends_on.filter(d=>d!==a)):c));start('');choose(b)
  }
  async function remove(c:Card){
    const name=library.find(x=>key(x)===key(c))?.name??c.id
    const last=proposals.has(key(c))&&!cards.some(other=>other!==c&&key(other)===key(c))
    const note=last?'这是该草稿资源的最后一次引用。移除后，未被其他节点使用的新'+(assistant?'流程和步骤':'步骤')+'也会从草稿中删除。':''
    if(!await confirmAction('移除「'+name+'」节点？','该节点及引用它的映射将从本机草稿移除，已入库的资源保持不变。'+note,'移除节点'))return
    change(cards.filter(x=>x!==c).map(x=>{
      if(!x.depends_on.includes(c.id))return x
      const next=x.depends_on.filter(n=>n!==c.id)
      return reconnect(x,assistant?next:[...next,...c.depends_on])
    }))
    start('');choose('')
  }
  async function pattern(isParallel:boolean){
    if(cards.length>1&&!await confirmAction('重新编排全部节点？','将按添加顺序重排所有连线，并移除失效的上游映射。','确认重排'))return
    change(arrange(cards.map((c,i)=>reconnect(c,isParallel||i===0?[]:[cards[i-1].id]))))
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
      <b>{assistant?'助手画布':'流程画布'}</b>
      <span className="grow">{cards.length} 个节点{assistant?' · '+joins+' 处汇合':' · 串行'}</span>
      {assistant&&<><button title="重连所有节点" onClick={()=>pattern(false)}><ArrowRight/>全部串行</button>
        <button title="断开所有依赖并从入口并行运行" onClick={()=>pattern(true)}><GitBranch/>全部并行</button></>}
      <button onClick={()=>change(arrange(cards))}><Grid2X2/>自动布局</button>
      <Zoom zoom={zoom} set={setZoom}/>
    </div>
    <div className="board-body">
      <div className="palette">
        <h3>{assistant?'流程':'步骤'}库</h3>
        <div className="search"><Search size={16}/><input aria-label="搜索本机资源" value={search} onChange={e=>query(e.target.value)} placeholder="查找本机资源"/></div>
        {assistant&&<select aria-label="新增节点方式" value={parallel?'branch':'after'} onChange={e=>mode(e.target.value==='branch')}>
          <option value="after">接在末尾 / 汇合</option><option value="branch">新建并行分支</option></select>}
        {filtered.map(m=>
          <button key={key(m)} draggable onDragStart={e=>e.dataTransfer.setData('text/plain',key(m))}
            onClick={e=>{if(e.detail<=1)add(m)}} title={m.name+' · '+m.description}><span className="grow">{m.name}<small>v{m.version}{proposals.has(key(m))?' · 待保存':''}</small></span><Plus/></button>)}
        {!allowed.length&&<p>暂时没有本机{assistant?'流程':'步骤'}。可选择上方「{base?'AI 修订':'AI 编排'}」自动生成所需{assistant?'流程和步骤':'步骤'}。</p>}
        {!!allowed.length&&!filtered.length&&<><p>没有匹配的资源。</p><button onClick={()=>query('')}>清空搜索</button></>}
      </div>
      <Board cards={cards} library={library} selected={selected} select={c=>choose(c.id)} zoom={zoom} change={change}
        start={start} source={source} connect={connect} disconnect={disconnect} drop={add}/>
    </div>
    <div className={'board-hint '+(warning?'bad':'')} role="status">
      {warning|| (source?'从 '+source+' 连线中。点击目标节点左侧圆点，或点击空白处取消。':'拖动卡片调整位置，从右侧圆点连至下游左侧圆点。点击连线可断开。')}
    </div>
    {selection&&<div className="inspector">
      <header><b>{selected} · {current?.name??'读取中…'}</b><select className="node-version" aria-label="锁定版本" value={selection.version} onChange={async e=>{
          const version=e.target.value
          if(await confirmAction('切换至 v'+version+'？','将重新匹配当前节点输入，保存时会检查下游映射。','切换版本'))
            patch({version,bindings:{}})
        }}>{allowed.filter(m=>m.uuid===selection.uuid).map(m=><option key={key(m)} value={m.version}>v{m.version}</option>)}</select><div className="grow"/>
        <label><input type="checkbox" checked={!!selection.confirm_required} onChange={e=>patch({confirm_required:e.target.checked})}/>节点额外确认</label>
        <button onClick={()=>remove(selection)}><Trash2/>移除</button><button aria-label="收起节点详情" onClick={()=>choose('')}><X/></button>
      </header>
      {selection.depends_on.length>0&&<div className="upstream"><GitMerge size={16}/>{selection.depends_on.length>1?'等待全部成功后继续':'上游'}
        {selection.depends_on.map(id=><button key={id} title="断开此连线" onClick={()=>disconnect(id,selected)}>{id}<X/></button>)}</div>}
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
          {terminals(cards).includes(selection)&&<p>此节点将返回最终结果。并行分支的同名字段由节点 ID 区分。</p>}
        </div>
      </div>}
    </div>}
  </div>
})
