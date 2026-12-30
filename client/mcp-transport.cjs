// OpenCode owns a stdio child. Only that local relay needs the short-lived
// loopback address and bearer. Never reuse the desktop or provider credential.
const http=require('node:http')
const fs=require('node:fs')
const path=require('node:path')
const {randomBytes,timingSafeEqual}=require('node:crypto')
const {once}=require('node:events')

const versions=['2025-11-25','2025-06-18','2025-03-26','2024-11-05']
const maxRequest=4*1024*1024,maxResponse=8*1024*1024
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)
const validId=id=>typeof id==='string'||Number.isSafeInteger(id)
const rpcError=(id,code,message)=>({jsonrpc:'2.0',id,error:{code,message}})
const toolResult=(value,isError=false)=>({
  content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value,isError
})

function writePrivate(descriptor,lease){
  // The parent is a private directory in the desktop data directory.
  fs.mkdirSync(path.dirname(descriptor),{recursive:true,mode:0o700})
  const temporary=descriptor+'.'+randomBytes(12).toString('hex')+'.tmp'
  try{
    fs.writeFileSync(temporary,lease,{mode:0o600,flag:'wx'})
    fs.renameSync(temporary,descriptor)
  }finally{
    try{fs.unlinkSync(temporary)}catch{}
  }
}

async function startMcp({descriptor,tools,call}){
  if(!path.isAbsolute(descriptor))throw Error('MCP 会话文件需要绝对路径。')
  const token=randomBytes(32).toString('hex'),auth=Buffer.from('Bearer '+token)
  const sessions=new Map()
  let closed=false,port,lease

  function endSession(key){
    const session=sessions.get(key)
    sessions.delete(key)
    if(session)for(const active of session.pending.values())active.abort()
  }
  async function invoke(session,id,params){
    const controller=new AbortController()
    session.pending.set(id,controller)
    const timeout=setTimeout(()=>controller.abort(),3600000)
    timeout.unref()
    try{
      const stopped=new Promise((_,reject)=>controller.signal.addEventListener('abort',()=>
        reject(Object.assign(Error('已取消或等待超时，请先核对本机执行记录。'),{code:'CANCELLED'})),{once:true}))
      const value=await Promise.race([stopped,call(params.name,params.arguments??{},controller.signal)])
      if(!isObject(value))throw Error('工具未返回有效对象。')
      return toolResult(value)
    }catch(error){
      const code=typeof error?.code==='string'?error.code:'TOOL_ERROR'
      return toolResult({code,message:error?.message||'工具调用失败。'},true)
    }finally{
      clearTimeout(timeout)
      session.pending.delete(id)
    }
  }

  async function handle(req,res){
    res.setHeader('Cache-Control','no-store')
    function send(status,body){
      if(res.destroyed||res.writableEnded)return
      res.statusCode=status
      if(body===undefined)return res.end()
      res.setHeader('Content-Type','application/json; charset=utf-8')
      let wire=JSON.stringify(body)
      if(Buffer.byteLength(wire)>maxResponse||wire.includes(token)){
        const id=String(body.id).includes(token)?null:body.id
        wire=JSON.stringify(rpcError(id,-32603,'结果过大或包含连接凭据，请在桌面端检查操作状态。'))
      }
      res.end(wire)
    }
    const headers=req.headers
    if(closed||headers.origin!==undefined||headers.host!=='127.0.0.1:'+port)return send(403)
    if(req.url!=='/mcp')return send(404)
    const provided=Buffer.from(headers.authorization||'')
    if(provided.length!==auth.length||!timingSafeEqual(provided,auth))return send(401)
    const key=headers['mcp-session-id'],session=sessions.get(key)
    if(key!==undefined&&!session)return send(404)
    const version=headers['mcp-protocol-version']
    if(version!==undefined&&(!versions.includes(version)||session&&session.version!==version))return send(400)
    if(req.method==='DELETE'&&session){
      endSession(key)
      return send(204)
    }
    if(req.method!=='POST'){
      res.setHeader('Allow','POST, DELETE')
      return send(405)
    }
    if(headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')return send(415)
    if(Number(headers['content-length'])>maxRequest)return send(413)
    const chunks=[]
    let size=0
    for await(const chunk of req){
      size+=chunk.length
      if(size>maxRequest)return send(413)
      chunks.push(chunk)
    }
    if(closed||res.destroyed||session&&sessions.get(key)!==session)return send(404)
    let message
    try{message=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))}
    catch{return send(400,rpcError(null,-32700,'无效的 JSON 消息。'))}
    if(!isObject(message)||message.jsonrpc!=='2.0'||typeof message.method!=='string'||
        ('id' in message&&!validId(message.id)))return send(400,rpcError(null,-32600,'无效的 JSON-RPC 请求。'))
    const {method,id,params={}}=message
    const result=value=>send(200,{jsonrpc:'2.0',id,result:value})
    const fail=(code,text)=>send(200,rpcError(id,code,text))
    if(id===undefined){
      if(!session)return send(400)
      if(method==='notifications/cancelled')session.pending.get(params?.requestId)?.abort()
      return send(202)
    }
    if(!isObject(params))return fail(-32602,'参数必须为对象。')
    if(method==='initialize'){
      if(session||typeof params.protocolVersion!=='string')return fail(-32602,'初始化请求缺少版本或已初始化。')
      if(sessions.size>=32)return send(503)
      const protocolVersion=versions.includes(params.protocolVersion)?params.protocolVersion:versions[0]
      const sessionId=randomBytes(24).toString('hex')
      sessions.set(sessionId,{version:protocolVersion,pending:new Map()})
      res.setHeader('Mcp-Session-Id',sessionId)
      return result({protocolVersion,capabilities:{tools:{listChanged:false}},
        serverInfo:{name:'workflowstudio',version:'1.0.0'}})
    }
    if(method==='ping')return result({})
    if(!session)return fail(-32002,'请先初始化 MCP 连接。')
    if(method==='tools/list')return result({tools})
    if(method!=='tools/call')return fail(-32601,'不支持此 MCP 方法。')
    if(!tools.some(tool=>tool.name===params.name)||
       ('arguments' in params&&!isObject(params.arguments))||params.task!==undefined)
      return fail(-32602,'工具名称或参数无效。')
    if(session.pending.has(id))return fail(-32600,'请求编号正在使用。')
    if(session.pending.size>=8)return fail(-32000,'当前请求过多，请等待其他操作完成。')
    const pending=invoke(session,id,params)
    const active=session.pending.get(id)
    res.once('close',()=>{if(!res.writableEnded)active?.abort()})
    result(await pending)
  }

  const server=http.createServer({headersTimeout:8000,requestTimeout:20000,maxHeaderSize:16384},(req,res)=>{
    handle(req,res).catch(()=>{if(!res.destroyed){res.statusCode=500;res.end()}})
  })
  server.maxConnections=64
  function close(){
    if(closed)return
    closed=true
    for(const key of sessions.keys())endSession(key)
    server.close()
    server.closeAllConnections()
    // A delayed close from an older workspace must not unlink a new lease.
    try{if(lease&&fs.readFileSync(descriptor,'utf8')===lease)fs.unlinkSync(descriptor)}catch{}
  }
  try{
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    port=server.address().port
    lease=JSON.stringify({port,token})
    writePrivate(descriptor,lease)
    server.on('error',close)
    return {close}
  }catch(error){close();throw error}
}

module.exports={startMcp,writePrivate}
