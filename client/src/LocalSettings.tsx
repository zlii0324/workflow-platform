import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {FolderOpen,Settings2,X} from 'lucide-react'
import {confirmAction} from './confirm.ts'

type Settings={invalid:string[];values:Record<string,string>;locked:string[];defaults:Record<string,string>}
type Props={disabled?:boolean;onApplied?:()=>void}
const labels:Record<string,string>={
  WF_URL:'登录服务地址',WF_PUBLIC_KEY:'服务签名公钥',WF_OUTPUT_DIR:'脚本输出目录',
  WF_WHEELHOUSE:'本机 Wheel 目录',WF_PIP_INDEX_URL:'内网 pip 镜像',WF_PIP_CERT:'内部 CA 证书',WF_DEPENDENCY_TIMEOUT:'依赖准备超时（秒）',
  WF_LLM_TIMEOUT_SECONDS:'模型生成超时（秒）'
}
const paths=['WF_OUTPUT_DIR','WF_WHEELHOUSE','WF_PIP_CERT']
async function invoke<T>(action:string,fields:object={}){
  const result=await window.workflow?.request<T>({action,...fields})
  if(!result)throw Error('请从桌面应用打开本机配置。')
  if(!result.ok)throw Error(result.error)
  return result.data
}
export function LocalSettingsButton({disabled,onApplied}:Props){
  const [open,show]=useState(false)
  return <>
    <button type="button" title="本机配置" className="config-trigger" onClick={()=>show(true)} disabled={disabled}><Settings2/>本机配置</button>
    {open&&createPortal(<LocalSettingsDialog close={()=>show(false)} onApplied={onApplied}/>,document.body)}
  </>
}

function check(name:string,text:string){
  if(!text)return ''
  if(name==='WF_PUBLIC_KEY'&&!/^[0-9a-f]{64}$/i.test(text))return '请填写 64 位十六进制公钥，或留空使用登录服务返回的公钥。'
  if(name==='WF_DEPENDENCY_TIMEOUT'&&(!/^\d+$/.test(text)||+text<1||+text>3600))return '请填写 1 至 3600 之间的整数。'
  if(name==='WF_LLM_TIMEOUT_SECONDS'&&(!/^\d+$/.test(text)||+text<60||+text>3600))return '请填写 60 至 3600 之间的整数秒数，或留空使用默认值。'
  if(name==='WF_URL'||name==='WF_PIP_INDEX_URL'){
    try{
      const url=new URL(text)
      if(!/^https?:\/\//i.test(text)||/[\s\\?#]/.test(text)||url.username||url.password)return '请填写不含凭据、查询或片段的完整地址。'
      if(name==='WF_URL'&&url.protocol!=='https:'&&!['localhost','127.0.0.1','[::1]'].includes(url.hostname))return '远程登录服务必须使用 HTTPS。'
    }catch{return '请填写包含协议的完整地址。'}
  }
  return ''
}
function LocalSettingsDialog({close,onApplied}:{close:()=>void;onApplied?:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null)
  const [saved,setSaved]=useState<Settings>(),[form,set]=useState<Record<string,string>>({})
  const [busy,wait]=useState('read'),[error,fail]=useState('')
  const [invalid,mark]=useState<Record<string,string>>({}),[touched,touch]=useState<string[]>([])
  const changes=Object.fromEntries(Object.entries(form).filter(([k,v])=>saved?.values[k]!==v.trim()||(touched.includes(k)&&saved?.invalid.includes(k))))
  const dirty=Object.keys(changes).length>0
  const admin=Object.hasOwn(form,'WF_OUTPUT_DIR')
  async function read(){
    wait('read');fail('')
    try{
      const data=await invoke<Settings>('localSettings')
      setSaved(data);set(data.values)
    }catch(e){fail(String(e))}
    finally{wait('')}
  }
  useEffect(()=>{dialog.current?.showModal();void read()},[])
  async function leave(){
    if(!busy&&(!dirty||await confirmAction('放弃本机配置修改？','未保存的设置将丢失。','放弃修改')))close()
  }
  function change(k:string,v:string){
    if(!touched.includes(k))touch(old=>[...old,k])
    set(old=>({...old,[k]:v}))
    mark(old=>({...old,[k]:check(k,v.trim())}));fail('')
  }
  async function pick(field:string){
    wait(field);fail('')
    try{
      const next=await invoke<string|null>('localSettingsPick',{field})
      if(next)change(field,next)
    }catch(e){fail(String(e))}
    finally{wait('')}
  }
  async function apply(){
    if(busy||!dirty)return
    const errors=Object.fromEntries(Object.entries(changes).map(([k,v])=>[k,check(k,v.trim())]))
    mark(errors)
    const first=Object.keys(errors).find(k=>errors[k])
    if(first){dialog.current?.querySelector<HTMLInputElement>('#'+first)?.focus();return}
    wait('save');fail('')
    try{
      const result=await invoke<{cancelled?:boolean;reconnect?:boolean}>('localSettingsSave',{changes})
      if(result.cancelled)return
      if(result.reconnect){window.location.reload();return}
      close();onApplied?.()
    }catch(e){
      fail(String(e))
      const field=Object.keys(changes).find(k=>String(e).includes(k))
      if(field)requestAnimationFrame(()=>dialog.current?.querySelector<HTMLInputElement>('#'+field)?.focus())
    }finally{wait('')}
  }
  function field(k:string){
    const locked=saved?.locked.includes(k)
    const timeout=k==='WF_LLM_TIMEOUT_SECONDS'
    return <div className="config-field" key={k}>
      <label htmlFor={k}>{labels[k]} <small>{k}{locked?' · 环境变量锁定':''}</small></label>
      <div><input id={k} title={form[k]||saved?.defaults[k]} autoComplete="off" spellCheck={false} maxLength={2048} disabled={locked}
        inputMode={timeout||k==='WF_DEPENDENCY_TIMEOUT'?'numeric':undefined}
        value={form[k]??''} onChange={e=>change(k,e.target.value)} aria-invalid={!!invalid[k]} aria-describedby={invalid[k]?k+'-error':timeout?k+'-help':undefined}
        placeholder={saved?.defaults[k]??(k==='WF_DEPENDENCY_TIMEOUT'?'120':'可留空')}/>
        {saved?.invalid.includes(k)&&!touched.includes(k)&&!locked&&<button onClick={()=>change(k,'')}>清空</button>}
        {paths.includes(k)&&<button type="button" aria-label={'选择'+labels[k]} disabled={locked} onClick={()=>pick(k)}><FolderOpen/>{busy===k?'选择中…':'选择'}</button>}</div>
      {saved?.invalid.includes(k)&&!touched.includes(k)&&<p role="alert">现有值格式不安全，已隐藏。{locked?'请联系管理员更新环境变量。':'请重新填写或明确清空。'}</p>}
      {invalid[k]&&<p id={k+'-error'} role="alert">{invalid[k]}</p>}
    </div>
  }
  return <dialog ref={dialog} className="device-settings" aria-label="本机配置" onCancel={e=>{e.preventDefault();void leave()}}>
    <header><h2 className="grow">本机配置</h2><button aria-label="关闭本机配置" disabled={!!busy} onClick={leave}><X/></button></header>
    {busy==='read'&&<div className="skeleton" role="status">正在读取本机配置…</div>}
    {saved&&<fieldset aria-busy={!!busy} disabled={!!busy}>
      <h3>服务连接</h3>
      <p>地址留空时使用 {saved.defaults.WF_URL}。公钥留空时信任登录服务返回的公钥。</p>
      {field('WF_URL')}{field('WF_PUBLIC_KEY')}
      {admin&&<>
        <h3>本机文件与依赖</h3>
        <p>默认输出到当前账号工作区的 outputs 目录。运行时仍可另存到其他位置。</p>
        <div className="config-pair">{field('WF_OUTPUT_DIR')}{field('WF_WHEELHOUSE')}</div>
        {field('WF_PIP_INDEX_URL')}
        <p>只填写公司批准的 Simple 索引地址。未设置时不会自动使用公网源。</p>
        <div className="config-pair">{field('WF_PIP_CERT')}{field('WF_DEPENDENCY_TIMEOUT')}</div>
        <h3>AI 请求</h3>
        {field('WF_LLM_TIMEOUT_SECONDS')}
        <p id="WF_LLM_TIMEOUT_SECONDS-help">可填 60 至 3600 秒，留空默认 {saved.defaults.WF_LLM_TIMEOUT_SECONDS} 秒。下次生成或修订时生效。登录到期会中止请求。测试连接限时 15 秒。</p>
      </>}
    </fieldset>}
    {error&&<div role="alert" className="error">CONFIG · {error}</div>}
    <footer>
      <small className="grow">{dirty?('有 '+Object.keys(changes).length+' 项修改'):'修改服务地址或公钥后需重新登录'}</small>
      <button disabled={!!busy} onClick={leave}>取消</button>
      {saved?<button className="primary" disabled={!!busy||!dirty} onClick={apply}>{busy==='save'?'应用中…':'保存并应用'}</button>:
        <button disabled={!!busy} onClick={read}>重试</button>}
    </footer>
  </dialog>
}
