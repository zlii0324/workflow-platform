// Opt-in local history. Only the main process knows the active workspace
// directory and has access to Electron's OS-backed encryption.
const fs=require('node:fs')
const path=require('node:path')
const {randomUUID}=require('node:crypto')

const limit=4*1024*1024
const isRecord=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
  [null,Object.prototype].includes(Object.getPrototypeOf(value))

function createChatStore(dir,safeStorage){
  const file=path.join(dir,'ai-chat.bin')
  // OS key stores are shared across accounts. Bind the encrypted payload to
  // the server and account so copying the file cannot restore another chat.
  const prefix='workflow-chat/1/'+path.basename(path.dirname(dir))+'/'+path.basename(dir)+'\n'
  let checked=false
  function available(){
    try{
      if(!safeStorage?.isEncryptionAvailable())return false
      const backend=process.platform==='linux'&&safeStorage.getSelectedStorageBackend?.()
      return backend!=='basic_text'&&backend!=='unknown'
    }catch{return false}
  }
  function load(){
    const ready=available()
    checked=false
    try{
      const info=fs.lstatSync(file,{throwIfNoEntry:false})
      if(!info){
        checked=true
        return {available:ready,enabled:false}
      }
      if(!ready)return {available:false,enabled:true}
      if(!info.isFile()||!info.size||info.size>limit*3)throw Error()
      const record=safeStorage.decryptString(fs.readFileSync(file))
      if(!record.startsWith(prefix))throw Error()
      const json=record.slice(prefix.length)
      if(Buffer.byteLength(json)>limit)throw Error()
      const history=JSON.parse(json)
      if(!isRecord(history))throw Error()
      checked=true
      return {available:true,enabled:true,history}
    }catch{throw Error('无法读取本机对话记录。请检查系统密钥或清除已保存的记录。')}
  }
  function save(history){
    if(!available())throw Error('系统加密不可用，无法保存本机对话记录。')
    // Do not silently replace an unreadable file after a key change.
    if(!checked)load()
    let json
    try{
      if(!isRecord(history))throw Error()
      json=JSON.stringify(history)
    }catch{throw Error('对话记录格式无效。')}
    if(Buffer.byteLength(json)>limit)throw Error('本机对话记录超过 4 MiB，请删除部分会话后重试。')
    const tmp=file+'.'+randomUUID()+'.tmp'
    try{
      const data=safeStorage.encryptString(prefix+json)
      if(!Buffer.isBuffer(data)||!data.length)throw Error()
      fs.mkdirSync(dir,{recursive:true,mode:0o700})
      fs.writeFileSync(tmp,data,{flag:'wx',mode:0o600})
      fs.renameSync(tmp,file)
      return true
    }catch{
      try{fs.unlinkSync(tmp)}catch{}
      throw Error('无法保存本机对话记录，请检查系统加密和工作区权限。')
    }
  }
  function clear(){
    try{fs.rmSync(file,{force:true})}
    catch{throw Error('无法清除本机对话记录，请检查工作区权限。')}
    checked=true
    return true
  }
  return {load,save,clear}
}

module.exports={createChatStore}
