import test from 'node:test'
import assert from 'node:assert/strict'
import {archive,chatName,contextFor,newChat,restore} from '../src/chatHistory.ts'

const turn=(i,text='问题 '+i,reply='答复 '+i)=>({text,reply,at:i,action:'reply',query:''})
const chat={...newChat('reply'),turns:Array.from({length:12},(_,i)=>turn(i))}
const project={executable:'/usr/bin/opencode',directory:'/project'}
const cli={...newChat('opencode'),project,turns:[turn(0)]}

test('上下文只引用当前对话的完整问答对，超过窗口时自动滑动，不影响早期记录',()=>{
  const before=structuredClone(chat)
  const questions=options=>contextFor({...chat,...options},' 追问 ').history.map(pair=>pair.text)
  assert.deepEqual(questions({}),chat.turns.slice(-7).map(t=>t.text))
  assert.deepEqual(questions({depth:3}),['问题 9','问题 10','问题 11'])
  assert.deepEqual(questions({depth:0}),[])
  assert.deepEqual(questions({start:11}),['问题 11'])
  assert.deepEqual(questions({start:12}),[])
  assert.deepEqual(chat,before)
  const result=contextFor(chat,' 现在 ')
  assert.deepEqual(result.history.at(-1),{text:'问题 11',reply:'答复 11'})
  assert.equal(result.task,'现在')
  assert.deepEqual(contextFor(newChat('reply'),'现在').history,[])
})

test('按真实请求长度裁剪，优先本次问题，既不截断内容也不跳过中间轮次',()=>{
  const turns=[turn(0),turn(1,'大'.repeat(3999)),turn(2)]
  const next=contextFor({...chat,turns},'好')
  assert.equal(next.trimmed,true)
  assert.deepEqual(next.history,[{text:'问题 2',reply:'答复 2'}])
  assert.equal(contextFor(chat,'大'.repeat(4000)).tooLong,false)
  assert.equal(contextFor(chat,'大'.repeat(4001)).tooLong,true)
  const many=chat.turns.map(t=>({...t,reply:'x'.repeat(3000)}))
  assert.equal(contextFor({...chat,turns:many},'好').history.length,4)
})

test('CLI 将旧消息标明为参考资料，路径改变、重置或关闭上下文时都不会夹带记录',()=>{
  const current=contextFor(cli,' 第二步 ',project)
  assert.match(current.task,/仅供参考/)
  assert.match(current.task,/答复 0/)
  assert.match(current.task,/本次任务\n第二步$/)
  assert(!current.task.includes(project.directory))
  for(const other of [undefined,{...project,directory:'/other'},{...project,executable:'/other/cli'}]){
    const out=contextFor(cli,'下一步',other)
    assert.equal(out.mismatch,true)
    assert.equal(out.task,'下一步')
    assert.deepEqual(out.history,[])
  }
  assert.equal(contextFor({...cli,start:1},'单独处理',project).task,'单独处理')
  assert.equal(contextFor({...cli,depth:0},'单独处理',project).task,'单独处理')
  assert.equal(contextFor(newChat('opencode'),'第一条',project).task,'第一条')
})

test('CLI 按 UTF-8 字节和引号转义后的实际长度判断 32 KiB 上限',()=>{
  const large={...cli,turns:[turn(0,'中文','文'.repeat(11000))]}
  assert.equal(contextFor(large,'新任务',project).task,'新任务')
  assert.equal(contextFor(cli,'中'.repeat(11000),project).tooLong,true)
  assert.equal(contextFor(cli,'x'.repeat(32768),project).tooLong,false)
  const quoted={...cli,turns:[turn(0,'之前','"'.repeat(16400))]}
  assert.deepEqual(contextFor(quoted,'下一步',project).history,[])
})

test('本机记录只存有答复的对话，保留标题和模式，拒绝异常记录',()=>{
  const empty=newChat('reply'),named={...chat,title:'邮件处理',depth:3,start:5}
  const data=archive([empty,named,cli])
  assert.deepEqual(restore(data),[named,cli])
  assert.equal(chatName(empty,'草稿\n任务'),'草稿 任务')
  assert.equal(chatName(named),'邮件处理')
  for(const malformed of [null,{}, {...data,version:2},{...data,chats:[named,named]},
    ...[{depth:9},{start:50},{mode:'unknown'},{turns:[]},{turns:[{...turn(0),action:'danger'}]},
      {mode:'opencode',project:undefined}].map(change=>({...data,chats:[{...named,...change}]}))]){
    assert.throws(()=>restore(malformed))
  }
})
