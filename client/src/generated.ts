import {key,type Kind,type Ref,type Spec} from './model.ts'

export type Generated={generatedSteps?:Spec[];generatedWorkflows?:Spec[]}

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
