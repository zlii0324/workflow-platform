import {key,loopGroupLabel,type Spec,type Binding,type WorkflowLoop} from './model.ts'
import type {ProgressStatus,RunEvent} from './session.tsx'

export function roundEventText(event:ProgressStatus,live=false){
  if(event.status==='loop_exit')return '命中退出条件'
  if(event.loop_exited===true){
    if(event.status==='skipped')return '已跳过（退出循环）'
    if(event.status==='success')return '已按条件退出循环'
  }
  if(event.round_ended===true){
    if(event.status==='skipped')return '已跳过（本轮已结束）'
    if(event.status==='loop_wait')return '命中本轮结束条件'+(event.no_output===true?'，本轮无产出':'')+(live?'，等待下一轮':'')
  }
  if(event.status==='skipped'&&event.condition_unmet===true)return '条件未满足，已跳过'
  if(event.no_output!==true)return
  if(event.status==='loop_wait')return live?'本轮无产出，等待下一轮':'本轮无产出'
  if(event.status==='skipped')return '已跳过（上游无产出）'
  if(event.status==='success')return '完成（本轮无产出）'
}

export function updateTrace(previous:Record<string,RunEvent>,event:RunEvent){
  const key=JSON.stringify(event.node_path)
  const fresh=event.no_output===true||event.round_ended===true||event.loop_exited===true||
    ['running','waiting','paused','skipped','loop_exit'].includes(event.status)||
    previous[key]?.iteration!==event.iteration
  const next={...previous,[key]:fresh?event:{...previous[key],...event,error_code:event.error_code}}
  // Skipped workflows emit no step events to replace the preceding round's previews.
  if(event.status==='skipped'&&event.node_path.length===1){
    for(const [id,child] of Object.entries(previous)){
      if(child.node_path.length>1&&child.node_path[0]===event.node_path[0])delete next[id]
    }
  }
  return next
}

function sources(group:Record<string,Binding>={}){
  return Object.values(group).flatMap(b=>b.source==='node'&&b.node?[b.node]:[])
}

// Keep this in sync with Runner._graph. The starting node gets manual inputs
// and bypasses its own conditions. Later conditions still need source values.
export function debugScope(spec:Spec,start:string){
  const nodes=spec.nodes??[]
  const active=new Set([start])
  const reads=nodes.map(node=>[
    ...sources(node.bindings),
    ...Object.entries(node.conditions??{}).flatMap(([id,rule])=>rule.op==='always'?[]:[id])
  ])
  const edges=nodes.map((node,i)=>[
    ...(node.depends_on??[]),...reads[i],
    ...(spec.kind==='workflow'&&i>0?[nodes[i-1].id]:[])
  ])
  let before
  do{
    before=active.size
    nodes.forEach((n,i)=>{if(edges[i].some(id=>active.has(id)))active.add(n.id)})
  }while(before!==active.size)
  const needed=new Set(sources(spec.outputs))
  for(const [index,n] of nodes.entries())if(active.has(n.id)&&n.id!==start){
    for(const id of reads[index])needed.add(id)
  }
  return {active,previous:nodes.filter(n=>!active.has(n.id)&&needed.has(n.id))}
}

type Schedule=WorkflowLoop & {nodes:NonNullable<Spec['nodes']>}

// Filtering comes first: continuing from a member never brings an upstream
// member back into the run, even though both share the same schedule.
export function loopSchedules(spec:Pick<Spec,'nodes'>,active?:ReadonlySet<string>){
  const schedules:Schedule[]=[],groups=new Map<string,Schedule>()
  for(const node of spec.nodes??[]){
    if(!node.loop||active&&!active.has(node.id))continue
    const {group,count,interval_seconds}=node.loop
    const previous=group===undefined?undefined:groups.get(group)
    if(previous)previous.nodes.push(node)
    else{
      const row:Schedule={count,interval_seconds,nodes:[node]}
      if(group!==undefined){
        row.group=group
        groups.set(group,row)
      }
      schedules.push(row)
    }
  }
  return schedules
}

export function loopScheduleName({group,nodes}:Schedule,names:Record<string,string>){
  const totals=new Map<string,number>()
  for(const node of nodes){
    const name=names[key(node)]??node.id
    totals.set(name,(totals.get(name)??0)+1)
  }
  const flows=[...totals].map(([name,count])=>count===1?name:name+'（'+count+' 个节点）').join('、')
  return group?loopGroupLabel(group)+' · '+flows:flows
}
