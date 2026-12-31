import {useEffect,useMemo,useRef,useState,type ReactNode} from 'react'
import {Check,Copy} from 'lucide-react'
import './chat-text.css'

function CodeBlock({language,source}:{language:string;source:string}){
  const code=useRef<HTMLElement>(null)
  const [status,show]=useState('')
  useEffect(()=>{
    if(!status)return
    const timer=window.setTimeout(()=>show(''),2400)
    return ()=>window.clearTimeout(timer)
  },[status])
  async function copy(){
    try{
      await navigator.clipboard.writeText(source)
      show('已复制')
    }catch{
      if(code.current)window.getSelection()?.selectAllChildren(code.current)
      show('请用快捷键复制')
    }
  }
  return <div className="chat-code">
    <div><span>{language||'代码'}</span>
      <button type="button" onClick={copy} aria-live="polite">
        {status==='已复制'?<Check/>:<Copy/>}{status||'复制代码'}
      </button>
    </div>
    <pre><code ref={code}>{source}</code></pre>
  </div>
}

// Model output is untrusted. Keep HTML, URLs and image syntax as inert text.
function inline(text:string){
  const parts:ReactNode[]=[]
  let start=0
  for(const match of text.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g)){
    parts.push(text.slice(start,match.index),match[1]!==undefined?
      <code key={match.index}>{match[1]}</code>:<strong key={match.index}>{match[2]}</strong>)
    start=match.index+match[0].length
  }
  return [...parts,text.slice(start)]
}

const cells=(s:string)=>s.trim().replace(/^\||\|$/g,'').split(/(?<!\\)\|/).map(c=>c.trim().replaceAll('\\|','|'))
const listItem=/^\s*([-*+]|\d{1,6}[.)])\s+(\S.*)$/
function blocks(text:string){
  const normalized=text.replace(/\r\n?/g,'\n')
  // Bound the DOM even if a long CLI response is entirely made of markup.
  if(normalized.split(/[\n`*|]/,4097).length>4096)return <p>{normalized}</p>
  const lines=normalized.split('\n')
  const result:ReactNode[]=[],paragraph:string[]=[]
  function flush(){
    if(paragraph.length)result.push(<p key={result.length}>{inline(paragraph.join('\n'))}</p>)
    paragraph.length=0
  }
  for(let i=0;i<lines.length;i++){
    const line=lines[i].trim(),fence=line.match(/^(`{3,}|~{3,})/)?.[0]
    const heading=line.match(/^(#{1,6})\s+(\S.*)$/),item=line.match(listItem)
    const divider=line.includes('|')&&lines[i+1]?.includes('|')?cells(lines[i+1]):[]
    const titles=divider.length>=2&&divider.length<=20&&divider.every(c=>/^:?-+:?$/.test(c))?cells(line):[]
    const table=titles.length>0&&titles.length===divider.length
    if(line&&!fence&&!heading&&!item&&!table){paragraph.push(lines[i]);continue}
    flush()
    const key=result.length
    if(fence){
      const language=line.slice(fence.length).trim().match(/^[\w+#.-]{1,32}(?=\s|$)/)?.[0]??''
      const start=++i
      while(i<lines.length&&lines[i].trim()!==fence)i++
      result.push(<CodeBlock key={key} language={language} source={lines.slice(start,i).join('\n')}/>)
    }else if(heading){
      result.push(<h4 key={key}>{inline(heading[2])}</h4>)
    }else if(item){
      const ordered=item[1].length>1
      const entries=[<li key={i}>{inline(item[2])}</li>]
      while(i+1<lines.length){
        const next=lines[i+1].match(listItem)
        if(!next||(next[1].length>1)!==ordered)break
        i++
        entries.push(<li key={i}>{inline(next[2])}</li>)
      }
      result.push(ordered?<ol key={key} start={parseInt(item[1],10)}>{entries}</ol>:<ul key={key}>{entries}</ul>)
    }else if(table){
      const rows:string[][]=[]
      i++
      while(lines[i+1]?.includes('|')){
        const row=cells(lines[i+1])
        if(row.length!==titles.length)break
        rows.push(row)
        i++
      }
      result.push(<div className="chat-table" key={key}><table>
        <thead><tr>{titles.map((title,n)=><th scope="col" key={n}>{inline(title)}</th>)}</tr></thead>
        <tbody>{rows.map((row,n)=><tr key={n}>{row.map((cell,k)=><td key={k}>{inline(cell)}</td>)}</tr>)}</tbody>
      </table></div>)
    }
  }
  flush()
  return result
}

export function ChatText({text}:{text:string}){
  const content=useMemo(()=>blocks(text),[text])
  return <div className="chat-text">{content}</div>
}
