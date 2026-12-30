import {useLayoutEffect,useRef} from 'react'
import './resize.css'

const panels={
  library:{label:'调整资源列表宽度',min:228,max:()=>Math.min(420,window.innerWidth-680)},
  palette:{label:'调整画布左栏宽度',min:144,max:(pane:HTMLElement)=>Math.min(420,pane.parentElement!.clientWidth-340)},
  canvas:{label:'调整画布高度',min:200,max:()=>window.innerHeight-100},
  preview:{label:'调整预览画布高度',min:140,max:()=>window.innerHeight-100}
}

// Place immediately after the pane. Sizes are view state only. They never
// enter the graph, change node coordinates, or trigger a draft autosave.
export function ResizeHandle({panel}:{panel:keyof typeof panels}){
  const handle=useRef<HTMLDivElement>(null)
  const horizontal=panel==='canvas'||panel==='preview'
  const {label,min,max}=panels[panel]
  useLayoutEffect(()=>{
    const bar=handle.current!
    const pane=bar.previousElementSibling as HTMLElement
    const dimension=horizontal?'height':'width'
    const position=(event:PointerEvent)=>horizontal?event.clientY:event.clientX
    const size=()=>Math.round(pane.getBoundingClientRect()[dimension])
    const limit=()=>Math.max(min,max(pane))
    let drag:{id:number;origin:number;start:number}|undefined
    let requested:number|undefined

    function sync(){
      const upper=limit()
      if(requested!==undefined){
        pane.style[dimension]=Math.min(upper,Math.max(min,requested))+'px'
        if(panel==='preview')pane.style.maxHeight='none'
      }
      const actual=size()
      bar.setAttribute('aria-valuemax',String(upper))
      bar.setAttribute('aria-valuenow',String(actual))
      bar.setAttribute('aria-valuetext',actual+' 像素')
    }
    function resize(value:number){
      requested=Math.min(limit(),Math.max(min,Math.round(value)))
      sync()
    }
    function reset(){
      requested=undefined
      pane.style[dimension]=''
      if(panel==='preview')pane.style.maxHeight=''
      sync()
    }
    function start(event:PointerEvent){
      if(event.button!==0||drag)return
      bar.setPointerCapture(event.pointerId)
      drag={id:event.pointerId,origin:position(event),start:size()}
      bar.classList.add('dragging')
    }
    function move(event:PointerEvent){
      if(drag?.id===event.pointerId)resize(drag.start+position(event)-drag.origin)
    }
    function stop(){
      drag=undefined
      bar.classList.remove('dragging')
    }
    function keyboard(event:KeyboardEvent){
      if(event.key==='Enter')reset()
      else if(event.key===(horizontal?'ArrowUp':'ArrowLeft'))resize(size()-16)
      else if(event.key===(horizontal?'ArrowDown':'ArrowRight'))resize(size()+16)
      else return
      event.preventDefault()
    }

    const observer=new ResizeObserver(sync)
    observer.observe(pane)
    if(panel==='palette')observer.observe(pane.parentElement!)
    sync()
    const events=new AbortController()
    const options={signal:events.signal}
    window.addEventListener('resize',sync,options)
    bar.addEventListener('pointerdown',start,options)
    bar.addEventListener('pointermove',move,options)
    bar.addEventListener('lostpointercapture',stop,options)
    bar.addEventListener('dblclick',reset,options)
    bar.addEventListener('keydown',keyboard,options)
    return ()=>{observer.disconnect();events.abort()}
  },[panel,horizontal,min,max])
  return <div ref={handle} className={'resize-handle resize-'+panel} role="separator" tabIndex={0}
    aria-label={label} aria-orientation={horizontal?'horizontal':'vertical'} aria-valuemin={min}
    title={label+' · 拖动调整，双击或按 Enter 恢复默认'}/>
}
