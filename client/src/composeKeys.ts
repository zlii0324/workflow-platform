// Handle a single keydown. IME confirmation and Shift+Enter stay in the editor.
export function sendKey(event:Pick<KeyboardEvent,'key'|'shiftKey'|'isComposing'|'repeat'|'keyCode'|'preventDefault'>,send:()=>void){
  if(event.key!=='Enter'||event.shiftKey||event.isComposing||event.keyCode===229)return
  event.preventDefault()
  if(!event.repeat)send()
}
