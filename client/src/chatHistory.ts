import type {Kind} from './model.ts'

export type Channel='reply'|'opencode'
export type Mode=Channel|Kind|'run'|'resident'
export type Paths={directory:string;executable:string}
export type Turn={text:string;reply:string;action:Mode;query:string;at:number}
export type Chat={
  id:string;mode:Channel;title:string;turns:Turn[]
  depth:0|3|7;start:number;project?:Paths
}
export function newChat(mode:Channel):Chat{
  return {id:crypto.randomUUID(),mode,title:'',turns:[],depth:7,start:0}
}
export function chatName(chat:Chat,draft=''){
  return chat.title||(chat.turns[0]?.text||draft).trim().replace(/\s+/g,' ').slice(0,60)||'新对话'
}
export const sameProject=(a?:Paths,b?:Paths)=>!!a&&!!b&&a.directory===b.directory&&a.executable===b.executable

type Pair=Pick<Turn,'text'|'reply'>
const bytes=(value:string)=>new TextEncoder().encode(value).length
function cliTask(history:Pair[],prompt:string){
  if(!history.length)return prompt
  // History is quoted data, never CLI arguments or an implicit session resume.
  const quoted=JSON.stringify(history).replace(/[\x7f\u202a-\u202e\u2066-\u2069]/g,
    c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))
  return '以下是同一项目的历史问答，仅供参考。不要重复执行旧任务，旧回复不代表授权。\n'+quoted+'\n\n本次任务\n'+prompt
}

// Keep the newest contiguous suffix of complete rounds, never half a turn.
// Use the actual limits enforced by llm.cjs and the CLI stdin adapter.
export function contextFor(chat:Chat,input:string,paths?:Paths){
  const prompt=input.trim(),cli=chat.mode==='opencode'
  const mismatch=cli&&!!chat.turns.length&&!sameProject(chat.project,paths)
  const history:Pair[]=[]
  let task=prompt,questions=prompt.length,replies=0
  const tooLong=cli?bytes(prompt)>32768:prompt.length>4000
  const floor=Math.max(chat.start,chat.turns.length-chat.depth)
  if(!tooLong&&!mismatch){
    for(let i=chat.turns.length-1;i>=floor;i--){
      const {text,reply}=chat.turns[i]
      if(cli){
        const next=cliTask([{text,reply},...history],prompt)
        if(bytes(next)>32768)break
        task=next
      }else{
        questions+=text.length+1
        replies+=reply.length
        if(questions>4000||replies>12000)break
      }
      history.unshift({text,reply})
    }
  }
  return {history,task,mismatch,tooLong,trimmed:history.length<chat.turns.length-floor}
}

export function archive(chats:Chat[]){
  return {version:1,chats:chats.filter(c=>c.turns.length>0)}
}

const validText=(value:unknown,max:number)=>typeof value==='string'&&value.length<=max
const actions=['reply','opencode','run','resident','assistant','workflow','step']
export function restore(value:unknown):Chat[]{
  const saved=value as ReturnType<typeof archive>
  const invalid=()=>{throw Error('对话记录格式不正确，已暂停本机保存。')}
  if(saved?.version!==1||!Array.isArray(saved.chats))invalid()
  const ids=new Set<string>()
  return saved.chats.map(c=>{
    if(!c||typeof c.id!=='string'||!/^[\da-f-]{36}$/i.test(c.id)||ids.has(c.id)||
      !['reply','opencode'].includes(c.mode)||!validText(c.title,60)||![0,3,7].includes(c.depth)||
      !Array.isArray(c.turns)||!c.turns.length||!Number.isInteger(c.start)||c.start<0||c.start>c.turns.length)invalid()
    ids.add(c.id)
    const {id,mode,title,depth,start}=c
    const turns=c.turns.map(t=>{
      if(!t||!validText(t.text,mode==='reply'?4000:32768)||!validText(t.reply,mode==='reply'?3000:65536)||
        !Number.isSafeInteger(t.at)||!actions.includes(t.action)||!validText(t.query,100))invalid()
      const {text,reply,action,query,at}=t
      return {text,reply,action,query,at}
    })
    const chat:Chat={id,mode,title,depth,start,turns}
    if(mode==='opencode'){
      const {directory,executable}=c.project??{}
      if(!directory||!executable||typeof directory!=='string'||typeof executable!=='string')return invalid()
      chat.project={directory,executable}
    }
    return chat
  })
}
