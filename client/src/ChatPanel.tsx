import {useEffect,useLayoutEffect,useRef,useState} from 'react'
import {Activity,ArrowDown,ArrowRight,ArrowUpRight,ArrowUpLeft,Check,Code2,Copy,CornerDownRight,
  GitBranch,Layers3,Mail,MessageCircle,MessageSquareDashed,MessagesSquare,PanelLeftClose,Pencil,Play,
  Search,ShieldCheck,SquarePen,Terminal,Trash2,Workflow,X} from 'lucide-react'
import {ChatText} from './ChatText.tsx'
import {chatName,type Chat,type Mode,type Turn} from './chatHistory.ts'
import type {useChats} from './useChats.ts'

export const actions={
  reply:['智能对话',MessagesSquare],opencode:['OpenCode CLI',Terminal],run:['运行助手',Play],
  assistant:['创建助手',Layers3],workflow:['创建流程',Workflow],step:['创建步骤',Code2],
  resident:['长期运行助手',Activity]
} as const
export type Task=(fn:()=>Promise<void>)=>void
type Book=ReturnType<typeof useChats>

export function ChatSidebar({book,active,name,locked,once,pick,fresh,collapse}:{
  book:Book;active?:string;name:string;locked:boolean;once:Task;pick:(chat:Chat)=>void;fresh:()=>void;collapse:()=>void
}){
  const [query,search]=useState(''),[rename,setRename]=useState(''),[title,setTitle]=useState('')
  const {chats,drafts,store}=book
  const keyword=query.trim().toLowerCase()
  const visible=chats.filter(c=>(c.turns.length||drafts[c.id]?.trim())&&(!keyword||
    chatName(c,drafts[c.id]).toLowerCase().includes(keyword)||c.turns.some(t=>
      t.text.toLowerCase().includes(keyword)||t.reply.toLowerCase().includes(keyword))))
  return <div className="chat-sidebar">
    <div className="chat-brand">
      <img src="./app-icon.png" alt="" width="28" height="28"/><h2 className="grow">平台 AI</h2>
      <button className="chat-icon" title="收起对话列表" aria-label="收起对话列表" onClick={collapse}><PanelLeftClose/></button>
    </div>
    <button className="new-chat primary" disabled={locked} onClick={()=>{search('');setRename('');fresh()}}>
      <SquarePen/>新对话
    </button>
    <div className="chat-search"><Search/><input type="search" aria-label="搜索对话" value={query} placeholder="搜索对话"
      onChange={e=>search(e.target.value)}/></div>
    <div className="chat-subhead">{keyword?'搜索结果':'最近对话'}</div>
    <div className="chat-list">
      {!visible.length&&<div className="chat-no-history"><MessageSquareDashed/>{keyword?'没有匹配的对话':'暂无对话记录'}</div>}
      {visible.map(c=>{
        const label=chatName(c,drafts[c.id])
        const Icon=c.mode==='opencode'?Terminal:MessageCircle
        if(c.id===rename)return <form key={c.id} onSubmit={e=>{
          e.preventDefault()
          if(!locked&&title.trim()){
            once(()=>book.update({...c,title:title.trim()}))
            setRename('')
          }
        }} onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();setRename('')}}}>
          <input autoFocus aria-label="对话标题" value={title} onChange={e=>setTitle(e.target.value)} maxLength={60}/>
          <button aria-label="保存标题" className="chat-icon" disabled={locked||!title.trim()}><Check/></button>
          <button aria-label="取消重命名" className="chat-icon" type="button" onClick={()=>setRename('')}><X/></button>
        </form>
        return <div className="chat-row" key={c.id} data-selected={active===c.id}>
          <button disabled={locked} className="chat-pick" title={label} aria-current={active===c.id?'true':undefined}
            onClick={()=>{setRename('');pick(c)}}><Icon/><span>{label}</span>
            {!c.turns.length&&<small>草稿</small>}</button>
          <div className="chat-row-actions">
            <button disabled={locked} className="chat-icon" title="重命名" aria-label={'重命名对话 '+label}
              onClick={()=>{setTitle(label);setRename(c.id)}}><Pencil/></button>
            <button disabled={locked} className="chat-icon" title="删除对话" aria-label={'删除对话 '+label}
              onClick={()=>once(()=>book.remove(c))}><Trash2/></button>
          </div>
        </div>
      })}
    </div>
    <div className="chat-local">
      <button role="switch" aria-label="本机保存" aria-checked={!!store?.enabled}
        disabled={locked||!store||!store.enabled&&!store.available} onClick={()=>once(book.toggle)}
        title={store?.enabled?'关闭后删除本机加密记录':store?.available?'开启后在本机加密保存完整对话':'本机系统加密不可用'}>
        <ShieldCheck/><span className="grow">本机保存</span><i/>
      </button>
      <small title={name}>{name} · {store?.enabled&&store.available?'加密保存':'仅本次登录'}</small>
    </div>
  </div>
}

const ideas=[
  [Mail,'邮件自动化','每 10 秒查一次邮件，有新邮件才分析'],
  [GitBranch,'条件分支','怎样按邮件主题匹配不同的流程？'],
  [Play,'运行助手','帮我找到并运行一个已有的助手']
] as const

function Welcome({cli,write}:{cli:boolean;write:(value:string)=>void}){
  return <div className="chat-welcome">
    <div className="chat-emblem" aria-hidden="true">
      <svg viewBox="0 0 240 76" fill="none">
        <path d="M5 46h32q8 0 15-7l10-10q5-5 12-5h22m49 25h25q7 0 14-7l12-12q5-5 13-5h25M32 58h16q7 0 13-6l9-9q5-5 13-5h9m56 0h15q7 0 13-6l8-8q6-6 14-6" stroke="currentColor" strokeWidth="1.5"/>
        <circle cx="31" cy="46" r="3" fill="#7690e7"/><circle cx="209" cy="25" r="3" fill="#7690e7"/>
        <path d="M74 50l2 6 6 2-6 2-2 6-2-6-6-2 6-2zM162 4l2 7 7 2-7 2-2 7-2-7-7-2 7-2z" fill="#637ddb"/>
      </svg>
      <span>{cli?<Terminal/>:<img src="./twin-flow.svg" alt=""/>}</span>
    </div>
    <h3>{cli?'交给 OpenCode 处理':'今天想完成什么？'}</h3>
    <p>{cli?'描述要处理的任务，执行前可核对项目和发送内容。':'说说你的需求，或从下面的任务开始。'}</p>
    {!cli&&<div className="chat-ideas">{ideas.map(([Icon,label,value])=>
      <button key={label} onClick={()=>write(value)}><Icon/><b>{label}<ArrowUpRight/></b><span>{value}</span></button>)}</div>}
  </div>
}

function CopyAnswer({text}:{text:string}){
  const [status,show]=useState('')
  useEffect(()=>{if(status){const timer=setTimeout(()=>show(''),1800);return()=>clearTimeout(timer)}},[status])
  return <button className="chat-icon" title="复制" aria-label="复制回复" onClick={async()=>{
    try{await navigator.clipboard.writeText(text);show('已复制')}catch{show('请手动复制')}
  }}>{status==='已复制'?<Check/>:<Copy/>}{status&&<small role="status">{status}</small>}</button>
}


export function ChatFeed({chat,locked,text,pending,status,write,change}:{
  chat:Chat;locked:boolean;text:string;pending:boolean;status:string;write:(value:string)=>void
  change:(mode:Mode,suggestion:Turn)=>void
}){
  const area=useRef<HTMLDivElement>(null)
  const [above,mark]=useState(false)
  const {turns,start}=chat,cli=chat.mode==='opencode'
  function bottom(){
    if(area.current)area.current.scrollTop=area.current.scrollHeight
    mark(false)
  }
  useLayoutEffect(()=>bottom(),[chat.id,turns.length,pending])
  function answer(turn?:Turn){
    const then=turn&&new Date(turn.at)
    const next=turn&&turn.action!=='reply'&&turn===turns.at(-1)&&!pending?turn.action:null
    return <div className="chat-answer">
      <div className="chat-avatar">{cli?<Terminal/>:<img src="./twin-flow.svg" alt=""/>}</div>
      <div className="grow">
        <div className="answer-author">{cli?'OpenCode CLI':'平台 AI'}
          {then&&<time title={then.toLocaleString()}>{then.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})}</time>}
        </div>
        {turn?<><ChatText text={turn.reply}/>
          <div className="answer-actions">
            {next&&<button className="chat-route" disabled={locked||!!text.trim()} onClick={()=>change(next,turn)}>
              {actions[next][0]}<ArrowRight/></button>}
            <CopyAnswer text={turn.reply}/>
            <button className="chat-icon" disabled={locked} aria-label="复用提问" title="将原提问放入输入框" onClick={()=>write(turn.text)}><ArrowUpLeft/></button>
          </div></>:<div role="status" className="chat-thinking"><i/><i/><i/>{status}</div>}
      </div>
    </div>
  }
  return <div className="chat-feed">
    <div role="log" aria-label="本次对话" className="platform-thread" ref={area} onScroll={e=>{
      const el=e.currentTarget
      mark(el.scrollHeight-el.clientHeight-el.scrollTop>110)
    }}>
      {!turns.length&&!pending?<Welcome cli={cli} write={value=>{if(!locked)write(value)}}/>:
        <div className="chat-messages">
          {turns.map((turn,i)=><div key={i}>
            <div className="chat-question">{turn.text}</div>
            {answer(turn)}
            {start===i+1&&<div className="chat-reset">已重置上下文</div>}
          </div>)}
          {pending&&<div><div className="chat-question">{text.trim()}</div>{answer()}</div>}
        </div>}
    </div>
    {above&&<button className="jump-latest" title="回到最新消息" aria-label="回到最新消息" onClick={bottom}><ArrowDown/></button>}
  </div>
}

export function ContextMenu({chat,count,trimmed,update,locked}:{
  chat:Chat;count:number;trimmed:boolean;locked:boolean;update:(value:Chat)=>void
}){
  const [open,setOpen]=useState(false)
  const popup=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null)
  useEffect(()=>{
    if(!open)return
    const outside=(e:Event)=>{if(!popup.current?.contains(e.target as Node))setOpen(false)}
    const key=(e:KeyboardEvent)=>{
      if(e.key==='Escape'){e.preventDefault();setOpen(false);trigger.current?.focus()}
    }
    document.addEventListener('pointerdown',outside)
    document.addEventListener('focusin',outside)
    document.addEventListener('keydown',key)
    return ()=>{
      document.removeEventListener('pointerdown',outside)
      document.removeEventListener('focusin',outside)
      document.removeEventListener('keydown',key)
    }
  },[open])
  function apply(next:Chat){setOpen(false);update(next)}
  return <div className="chat-context" ref={popup}>
    <button ref={trigger} className="context-trigger" type="button" disabled={locked}
      aria-label="管理上下文" aria-expanded={open} onClick={()=>setOpen(!open)}>
      <Layers3/>上下文 · {chat.depth?(count?count+' 轮':'无历史'):'已关闭'}<span className="chevron"/>
    </button>
    {open&&<div className="context-popover">
      <b>对话上下文</b>
      <p>{count?'本次会带上最近 '+count+' 轮完整问答。':'本次只发送输入框内的内容。'}超出长度时保留较新的内容。</p>
      <div className="context-options">{([0,3,7] as const).map(depth=>
        <button key={depth} disabled={locked} aria-pressed={depth===chat.depth} onClick={()=>apply({...chat,depth})}>
          {depth?'最近 '+depth+' 轮':'仅本条'}
        </button>)}</div>
      {!!count&&<ol>{chat.turns.slice(-count).map((t,i)=><li key={i} title={t.text}><CornerDownRight/>{t.text}</li>)}</ol>}
      {trimmed&&<p>已根据本次内容长度减少携带的轮数。</p>}
      <button className="context-reset" disabled={locked||chat.start===chat.turns.length}
        onClick={()=>apply({...chat,start:chat.turns.length})}>重置上下文，保留聊天记录</button>
    </div>}
  </div>
}
