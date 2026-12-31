import {useRef,useState} from 'react'
import {useSession} from './session.tsx'
import {confirmAction} from './confirm.ts'
import {archive,chatName,newChat,restore,type Channel,type Chat} from './chatHistory.ts'

type Store={enabled:boolean;available:boolean;history?:object}
export const errorText=(e:unknown)=>e instanceof Error?e.message:'请求失败，请重试。'

// The session provider remounts on account changes. Keep drafts and unsent
// messages here only. A committed turn is the unit of encrypted persistence.
export function useChats(){
  const {call}=useSession()
  const [chats,setChats]=useState(()=>[newChat('reply'),newChat('opencode')])
  const [active,setActive]=useState({reply:chats[0].id,opencode:chats[1].id})
  const [drafts,setDrafts]=useState<Record<string,string>>({})
  const [store,setStore]=useState<Store>()
  const [warning,warn]=useState('')
  const loaded=useRef(false)
  function write(id:string,text:string){setDrafts(prev=>({...prev,[id]:text}))}
  function current(mode:Channel){return chats.find(c=>c.id===active[mode])!}
  function select(c:Chat){setActive(prev=>({...prev,[c.mode]:c.id}))}
  function fresh(mode:Channel,prompt=''){
    const c=newChat(mode)
    setChats(prev=>[c,...prev.filter(item=>item.mode!==mode||item.turns.length||drafts[item.id])])
    select(c)
    if(prompt)write(c.id,prompt)
  }
  async function load(){
    if(loaded.current)return
    loaded.current=true
    try{
      const {enabled,available,history}=await call<Store>('chatLoad')
      if(enabled&&available){
        const saved=restore(history)
        setChats(prev=>[...prev,...saved])
      }
      if(enabled&&!available)warn('系统加密不可用，本机记录已暂停读取和保存。')
      setStore({enabled,available})
    }catch(e){
      // Do not overwrite an unreadable archive.
      setStore({available:false,enabled:true})
      warn(errorText(e))
    }
  }
  async function toggle(){
    if(!store)return
    if(store.enabled){
      if(!await confirmAction('关闭本机保存？','将删除本账号在这台电脑上保存的对话。当前窗口内的对话仍可使用，退出登录后清空。OpenCode 自身记录不受影响。','关闭并删除',true))return
      await call('chatClear')
      setStore(await call<Store>('chatLoad'))
    }else{
      if(!await confirmAction('在本机加密保存对话？','已有和后续的完整问答、对话标题、上下文设置及 OpenCode 项目路径会加密保存在这台电脑上，仅本账号登录后可见。草稿不保存。请勿在对话中填写密码或密钥。','开启保存'))return
      await call('chatSave',{history:archive(chats)})
      setStore({enabled:true,available:true})
    }
    warn('')
  }
  async function commit(next:Chat[]){
    setChats(next)
    if(!store?.enabled||!store.available)return
    try{
      await call('chatSave',{history:archive(next)})
      warn('')
    }catch(e){warn('本次更改尚未保存。'+errorText(e))}
  }
  async function update(c:Chat,recent=false){
    await commit(recent?[c,...chats.filter(x=>x.id!==c.id)]:chats.map(x=>x.id===c.id?c:x))
  }
  async function remove(c:Chat){
    if(!await confirmAction('删除对话？','将删除「'+chatName(c,drafts[c.id])+'」的全部消息和草稿。已执行的操作和 OpenCode 自身记录不受影响。','删除对话',true))return
    const next=chats.filter(x=>x.id!==c.id)
    if(active[c.mode]===c.id){
      const blank=newChat(c.mode)
      next.unshift(blank)
      select(blank)
    }
    setDrafts(prev=>{const copy={...prev};delete copy[c.id];return copy})
    await commit(next)
  }
  return {chats,active,current,select,fresh,update,remove,write,drafts,load,store,toggle,warning}
}
