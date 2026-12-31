// A second deliberate action is required. Keep the safe option focused, including
// when opened from a form or from another modal dialog.
let pending = false
export function confirmAction(title:string, detail:string, accept='确认继续',danger=false):Promise<boolean>{
  if(pending)return Promise.resolve(false)
  pending=true
  const trigger=document.activeElement
  return new Promise(resolve=>{
    const dialog=document.createElement('dialog')
    dialog.className='action-confirm'
    dialog.setAttribute('role','alertdialog')
    dialog.setAttribute('aria-labelledby','confirm-title')
    dialog.setAttribute('aria-describedby','confirm-detail')
    const heading=document.createElement('h2')
    heading.id='confirm-title'
    heading.textContent=title
    const info=document.createElement('p')
    info.id='confirm-detail'
    info.textContent=detail
    const footer=document.createElement('footer')
    const cancel=document.createElement('button'), ok=document.createElement('button')
    cancel.textContent='取消'
    ok.textContent=accept
    ok.className=danger?'primary danger-confirm':'primary'
    ok.disabled=true
    const guard=window.setTimeout(()=>{ok.disabled=false},300)
    cancel.autofocus=true
    footer.append(cancel,ok)
    dialog.append(heading,info,footer)
    document.body.append(dialog)
    cancel.onclick=()=>dialog.close()
    ok.onclick=event=>{if(event.detail<2)dialog.close('yes')}
    dialog.onclose=()=>{
      window.clearTimeout(guard)
      pending=false
      dialog.remove()
      if(trigger instanceof HTMLElement&&trigger.isConnected)trigger.focus()
      resolve(dialog.returnValue==='yes')
    }
    dialog.showModal()
  })
}
