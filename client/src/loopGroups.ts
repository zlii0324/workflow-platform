import type {Card} from './graph.ts'
import {loopGroupLabel,type WorkflowLoop} from './model.ts'

type Node=Pick<Card,'id'|'depends_on'|'loop'>

// Never change a saved version in place. Opening an old counted loop in the
// editor gives it the same schedule as a newly added continuous loop.
export function editableLoops<T extends {loop?:WorkflowLoop}>(nodes:T[]):T[]{
  return nodes.map(n=>n.loop&&n.loop.count!==0?{...n,loop:{...n.loop,count:0}}:n)
}

// A group is a single scheduling unit, even when its members are on
// independent branches. Bindings and node IDs always stay on the cards.
function units(cards:Node[]){
  const byId=new Map(cards.map(c=>[c.id,c.loop?.group?'g:'+c.loop.group:'n:'+c.id]))
  const list=new Map<string,{members:Node[];parents:Set<string>}>()
  for(const c of cards){
    const key=byId.get(c.id)!
    const unit=list.get(key)??{members:[] as Node[],parents:new Set<string>()}
    unit.members.push(c)
    for(const parent of c.depends_on){
      const upstream=byId.get(parent)
      if(upstream&&upstream!==key)unit.parents.add(upstream)
    }
    list.set(key,unit)
  }
  return list
}

export function loopScope(cards:Node[]){
  const list=units(cards)
  const active=new Set<string>(),inherited=new Set<string>(),continuous=new Set<string>()
  for(const [key,{members}] of list){
    const count=members[0].loop?.count??1
    if(count===0||count>1)active.add(key)
    if(count===0)continuous.add(key)
  }
  // Old graphs may contain count-limited loops. Only descendants of a
  // continuous loop can request that the entire background assistant exit.
  for(const scope of [active,continuous])for(const parent of scope)for(const [key,unit] of list){
    if(unit.parents.has(parent)){inherited.add(key);scope.add(key)}
  }
  const ids=(keys:Set<string>)=>new Set([...keys].flatMap(k=>list.get(k)!.members.map(m=>m.id)))
  return {repeated:ids(active),followers:ids(inherited),continuous:ids(continuous)}
}

export function loopGroupError(cards:Node[]){
  for(const {loop} of cards){
    if(loop&&'group' in loop&&(typeof loop.group!=='string'||!/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(loop.group)))
      return '循环组标识应以英文字母开头，仅包含字母、数字、下划线或短横线，最长 32 个字符。'
  }
  if(!cards.some(c=>c.loop?.group))return ''
  const pending=units(cards)
  for(const {members} of pending.values()){
    const loop=members[0].loop
    if(!loop?.group)continue
    const name=loopGroupLabel(loop.group)
    if(members.length<2)return name+' 至少需要两个流程。'
    if(members.some(c=>c.loop?.count!==loop.count||c.loop.interval_seconds!==loop.interval_seconds))
      return name+' 的流程必须使用相同的循环次数和间隔。'
  }
  // A -> B -> C cannot group A with C alone, since that would make
  // the group wait for B and B wait for the group.
  while(pending.size){
    const before=pending.size
    for(const [key,unit] of pending){
      if(![...unit.parents].some(id=>pending.has(id)))pending.delete(key)
    }
    if(pending.size===before)return '循环组与组外流程相互依赖。请把中间流程一起选入，或调整连线。'
  }
  return ''
}

export function nextGroupId(cards:Node[]){
  let i=1
  while(cards.some(c=>c.loop?.group==='g'+i))i++
  return 'g'+i
}

// Editing the schedule on any member must update the whole group atomically.
export function updateLoop(cards:Card[],card:Card,next?:WorkflowLoop){
  const group=card.loop?.group
  return cards.map(c=>{
    if(group?c.loop?.group!==group:c.id!==card.id)return c
    const {loop,...rest}=c
    return next?{...rest,loop:group?{...next,group}:next}:rest
  })
}

export function setLoopGroup(cards:Card[],group:string,ids:Set<string>,settings:WorkflowLoop){
  return cards.map(c=>{
    if(ids.has(c.id)){
      if(c.loop?.group&&c.loop.group!==group)throw Error('该流程已加入其他循环组。')
      return {...c,loop:{...settings,group}}
    }
    if(c.loop?.group!==group)return c
    const {loop,...rest}=c
    return rest
  })
}

// Deleting a card from a pair leaves a normal, editable single workflow loop.
export function afterRemoval(cards:Card[],group?:string){
  if(!group||cards.filter(c=>c.loop?.group===group).length!==1)return cards
  return cards.map(c=>{
    if(c.loop?.group!==group)return c
    const {count,interval_seconds}=c.loop
    return {...c,loop:{count,interval_seconds}}
  })
}
