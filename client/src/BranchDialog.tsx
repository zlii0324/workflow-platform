import {useEffect,useId,useRef,useState} from 'react'
import {ArrowRight,GitBranch,Unlink,X} from 'lucide-react'
import type {BranchCondition,Schema} from './model.ts'
import {fileOptions,secret,type InputRule} from './inputModel.ts'
import {RequiredMark} from './RequiredMark.tsx'
import {useSession} from './session.tsx'

const operators={default:'默认',always:'始终执行',empty:'为空',not_empty:'不为空',eq:'等于',ne:'不等于',regex:'匹配正则表达式'}
const types:Record<string,string>={object:'对象',array:'数组',string:'文本',boolean:'布尔',integer:'整数',number:'数字',null:'空值'}
type Operator=keyof typeof operators
const compares=(op:Operator)=>op==='eq'||op==='ne'||op==='regex'
const fieldName=(path:string)=>path.slice(1).replaceAll('/','.')

export function conditionLabel(rule?:BranchCondition,endRound=false){
  if(!rule)return operators.default
  if(rule.op==='always')return endRound?'始终结束本轮':operators.always
  const name=rule.path?fieldName(rule.path):'全部输出'
  if(rule.op==='regex')return name+' '+operators.regex+'「'+rule.value+'」'
  return name+' '+operators[rule.op]+(compares(rule.op)?' '+JSON.stringify(rule.value):'')
}

type Choice={path:string;rule:InputRule;label:string;comparable:boolean}
function fields(schema:InputRule,prefix='',sensitive=false):Choice[]{
  return Object.entries(schema.properties??{}).flatMap(([key,rule])=>{
    const path=prefix+'/'+key
    const hidden=sensitive||secret(schema)||secret(rule)
    const file=fileOptions(rule)
    const comparable=!hidden&&!file&&['string','number','integer','boolean'].includes(rule.type)
    const label=fieldName(path)+' · '+(hidden?'敏感字段':file?'文件':types[rule.type]??rule.type)
    const item={path,rule,label,comparable}
    return rule.type==='object'?[item,...fields(rule,path,hidden)]:[item]
  })
}

// Check the same syntax used for execution. No output values leave the canvas.
function usePatternCheck(pattern:string){
  const {call}=useSession()
  const [result,setResult]=useState<{pattern:string;error:string}>()
  const tooLong=pattern.length>2048||[...pattern].length>1024
  useEffect(()=>{
    if(!pattern||tooLong)return
    let current=true
    const timer=window.setTimeout(async()=>{
      try{
        await call<true>('validateRegex',{pattern})
        if(current)setResult({pattern,error:''})
      }catch(error){
        if(current)setResult({pattern,error:error instanceof Error?error.message:'正则表达式校验失败。'})
      }
    },200)
    return ()=>{current=false;window.clearTimeout(timer)}
  },[pattern,tooLong,call])
  if(!pattern)return '请输入正则表达式。'
  if(tooLong)return '正则表达式不能超过 1024 个字符。'
  return result?.pattern===pattern?result.error:'正在校验正则表达式…'
}

type Props={
  from:string;to:string;schema?:Schema;initial?:BranchCondition;join:boolean;loadError?:string;hasRoundEnd?:boolean
  round?:{action:'end_round'|'exit_loop';id:string;options:{id:string;name:string}[];select:(id:string)=>void}
  apply:(rule?:BranchCondition)=>void;close:()=>void;disconnect:()=>void
}
export function BranchDialog({from,to,schema,initial,join,round,hasRoundEnd,loadError,apply,close,disconnect}:Props){
  const dialog=useRef<HTMLDialogElement>(null)
  const suggestions=useId()
  const [op,setOp]=useState<Operator>(initial?.op??(round?'empty':'default'))
  const [path,setPath]=useState(initial?.path??'')
  const [raw,setRaw]=useState(initial?.op==='regex'?'':String(initial?.value??''))
  const [pattern,setPattern]=useState(initial?.op==='regex'?String(initial.value??''):'')
  const regex=op==='regex'
  const patternIssue=usePatternCheck(regex?pattern:'')
  useEffect(()=>{dialog.current?.showModal()},[])

  const compare=compares(op)
  const needsField=op!=='always'&&op!=='default'
  const options=schema?fields(schema):[]
  const canCompare=options.some(item=>item.comparable)
  const textFields=options.filter(item=>item.comparable&&item.rule.type==='string')
  const choices=regex?textFields:options.filter(item=>!compare||item.comparable)
  const field=choices.find(item=>item.path===path)?.rule
  const numeric=field?.type==='number'||field?.type==='integer'
  const value=numeric?Number(raw):field?.type==='boolean'?raw==='true':raw
  let issue=''
  if(needsField&&!schema)issue=loadError||'正在读取上游输出字段…'
  else if(regex&&!textFields.length)issue='没有可用的普通文本字段，请选择其他条件。'
  else if(compare&&!canCompare)issue='没有可比较的输出字段，请选择其他条件。'
  else if(needsField&&path&&!field)issue='该字段不可用，请重新选择判断对象。'
  else if(compare&&!field)issue='请选择用于比较的输出字段。'
  else if(regex)issue=patternIssue
  else if(compare&&numeric&&(!raw||!Number.isFinite(value)))issue='请填写有效的数字。'
  else if(compare&&numeric&&(field?.type==='integer'||Number.isInteger(value))&&!Number.isSafeInteger(value))issue='请填写安全范围内的整数。'
  else if(compare&&field?.type==='string'&&Array.from(raw).length>1024)issue='比较值不能超过 1024 个字符。'

  function choosePath(next:string){
    setPath(next)
    setRaw(options.find(item=>item.path===next)?.rule.type==='boolean'?'false':'')
  }
  function submit(){
    if(issue)return
    if(op==='default')apply()
    else if(op==='always')apply({op})
    else if(op==='regex')apply({op,path,value:pattern})
    else if(compare)apply({op,path,value})
    else apply(path?{op,path}:{op})
  }
  const exiting=round?.action==='exit_loop'
  const title=round?to+'条件':'连线条件'
  return <dialog className="branch-dialog" ref={dialog} aria-label={title} onCancel={close}>
    <header><h3 className="grow"><GitBranch/>{title}</h3>
      <button type="button" aria-label={'关闭'+title} onClick={close}><X/></button>
    </header>
    <div className={'branch-route'+(round?' round-route':'')} data-action={round?.action}>
      {round&&round.options.length>1?<select aria-label="判断流程" value={round.id} onChange={e=>round.select(e.target.value)}>
        {round.options.map(({id,name})=><option key={id} value={id}>{id} · {name}</option>)}
      </select>:<b>{from}</b>}<ArrowRight/><b>{to}</b>
    </div>
    <form onSubmit={e=>{e.preventDefault();submit()}}>
      <label>执行条件<RequiredMark/>
        <select required value={op} onChange={e=>{
          const next=e.target.value as Operator
          setOp(next)
          if(next==='regex'){
            if(!textFields.some(item=>item.path===path))choosePath(textFields.length===1?textFields[0].path:'')
          }else if(compares(next)&&!options.some(item=>item.path===path&&item.comparable))choosePath('')
        }}>
          {Object.entries(operators).filter(([key])=>!round||key!=='default'&&(!exiting||key!=='always')).map(([key,name])=>
            <option key={key} value={key} disabled={!!schema&&(key==='regex'?!textFields.length:!canCompare&&compares(key as Operator))}>
              {round&&key==='always'?'始终结束本轮':name}
            </option>)}
        </select>
      </label>
      {needsField&&<label>判断对象{compare&&<RequiredMark/>}
        <select required={compare} value={path} disabled={!schema} onChange={e=>choosePath(e.target.value)}>
          <option value="" disabled={compare}>{compare?'选择上游输出字段':'全部输出'}</option>
          {path&&!field&&<option disabled value={path}>{fieldName(path)} · 不可用</option>}
          {choices.map(item=><option key={item.path} value={item.path}>{item.label}</option>)}
        </select>
      </label>}
      {regex&&field&&<label>正则表达式<RequiredMark/>
        <input className="branch-pattern" type="text" required autoComplete="off" spellCheck={false}
          placeholder="例如 发票|报销" value={pattern} onChange={e=>setPattern(e.target.value)}
          aria-describedby="pattern-help" />
      </label>}
      {!regex&&compare&&field&&<label>比较值{field.type!=='string'&&<RequiredMark/>}
        {field.type==='boolean'?<select required value={String(value)} onChange={e=>setRaw(e.target.value)}>
          <option value="true">是（true）</option><option value="false">否（false）</option>
        </select>:<>
          <input type={numeric?'number':'text'} required={numeric} step={numeric?'any':undefined}
            placeholder={numeric?'填写'+types[field.type]:'留空表示空字符串'}
            value={raw} onChange={e=>setRaw(e.target.value)} list={field.enum?suggestions:undefined}/>
          {field.enum&&<datalist id={suggestions}>
            {field.enum.map((item,i)=><option key={i} value={String(item)}/>)}
          </datalist>}
        </>}
      </label>}
      {round&&<p>{exiting?
        '任一退出条件满足时，整个助手不再启动新流程或下一轮。已启动的并行流程会执行完毕。退出循环优先于本轮结束。':
        '命中后，有数据的分支仍按连线条件执行。某条连线传递的字段全为空时，即使选了「始终执行」也会跳过该分支。下游处理完再按间隔继续下一轮。'}</p>}
      {(!round||op!=='always')&&<p id={regex?'pattern-help':undefined}>{op==='default'?'上游成功后继续。循环时，若传给下游的字段都为空，则跳过该分支。没有字段映射时检查全部输出。':
        op==='always'?'上游成功后允许传递空值。下游仍需满足输入要求。':
        regex?<>使用 RE2 语法，匹配任意片段即可。整段匹配可写 <code>^(发票|报销)$</code>。无需在两侧加斜杠。</>:
        compare?'比较值按所选字段的类型保存。敏感字段和文件只能判断是否为空。':
        (round?'':'仅当判断对象满足条件时才执行下游。')+'空数组、空文本和空对象都算空，0 和 false 算有值。'}
        {hasRoundEnd&&op!=='default'&&'若上游命中「本轮结束」且这条连线传递的字段全为空，仍会跳过该分支。'}
        {join&&'汇合时，所有上游连线的条件都要满足。'}</p>}
      {issue&&<p role="status">{issue}</p>}
      <footer>
        {(!round||initial)&&<button className="disconnect" type="button" onClick={disconnect}>
          <Unlink/>{round?'移除'+title:'断开连线'}</button>}
        <button type="button" onClick={close}>取消</button>
        <button type="submit" className="primary" disabled={!!issue}>应用条件</button>
      </footer>
    </form>
  </dialog>
}
