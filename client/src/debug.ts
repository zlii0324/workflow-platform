import {key,loopGroupLabel,type Spec,type Binding,type WorkflowLoop} from './model.ts'

function sources(group:Record<string,Binding>={}){
  return Object.values(group).flatMap(b=>b.source==='node'&&b.node?[b.node]:[])
}

// Keep this in sync with Runner._graph. The starting node gets manual inputs,
// so its own incoming bindings do not require any previous output.
export function debugScope(spec:Spec,start:string){
  const nodes=spec.nodes??[]
  const active=new Set([start])
  const edges=nodes.map((node,i)=>[
    ...(node.depends_on??[]),...sources(node.bindings),
    ...(spec.kind==='workflow'&&i>0?[nodes[i-1].id]:[])
  ])
  let before
  do{
    before=active.size
    nodes.forEach((n,i)=>{if(edges[i].some(id=>active.has(id)))active.add(n.id)})
  }while(before!==active.size)
  const needed=new Set(sources(spec.outputs))
  for(const n of nodes)if(active.has(n.id)&&n.id!==start){
    for(const id of sources(n.bindings))needed.add(id)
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
