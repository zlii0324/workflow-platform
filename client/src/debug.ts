import type {Spec,Binding} from './model.ts'

function sources(group:Record<string,Binding>={}){
  return Object.values(group).flatMap(b=>b.source==='node'&&b.node?[b.node]:[])
}

// Keep this in sync with Runner._graph. The starting node gets manual inputs,
// so its own incoming bindings do not require any previous output.
export function previousNodes(spec:Spec,start:string){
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
  return nodes.filter(n=>!active.has(n.id)&&needed.has(n.id))
}
