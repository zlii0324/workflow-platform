import {isLocal,key,type Kind,type Meta,type Ref,type Spec} from './model.ts'

export type Generated={generatedSteps?:Spec[];generatedWorkflows?:Spec[]}

// A draft can outlive a dependency replaced in another editor. Only update
// draft references. Definitions already in the library belong to the engine.
export function refreshDraftReferences<T extends Generated & {graph?:Ref[]}>(draft:T,library:Meta[]):T{
  const local=new Map(library.filter(isLocal).map(m=>[m.uuid,m.version]))
  let changed=false
  function refresh<N extends Ref>(node:N){
    const version=local.get(node.uuid)
    if(!version||version===node.version)return node
    changed=true
    return {...node,version}
  }
  const graph=draft.graph?.map(refresh)
  const generatedWorkflows=draft.generatedWorkflows?.map(flow=>({...flow,nodes:flow.nodes?.map(refresh)}))
  return changed?{...draft,graph,generatedWorkflows}:draft
}

// Resolve only the unsaved children reachable from the current, versioned graph.
// A saved workflow already owns its dependencies. Never supply replacement steps for it.
export function referencedGenerated(kind:Kind,nodes:Ref[]|undefined,source:Generated):Required<Generated>{
  const references=new Set(Array.isArray(nodes)?nodes.filter(Boolean).map(key):[])
  const generatedWorkflows=kind==='assistant'
    ?(source.generatedWorkflows??[]).filter(flow=>references.has(key(flow))):[]
  const stepKeys=kind==='workflow'?references:new Set(generatedWorkflows.flatMap(flow=>(flow.nodes??[]).map(key)))
  const generatedSteps=(source.generatedSteps??[]).filter(step=>stepKeys.has(key(step)))
  return {generatedWorkflows,generatedSteps}
}

export function generatedSummary({generatedWorkflows=[],generatedSteps=[]}:Generated,includeNames=false){
  const describe=(items:Spec[],type:string)=>items.length
    ?items.length+' 个新'+type+(includeNames?'（'+items.map(item=>item.name).join('、')+'）':''):''
  return [describe(generatedWorkflows,'流程'),describe(generatedSteps,'步骤')].filter(Boolean).join('、')
}
