import assert from 'node:assert/strict'
import test from 'node:test'
import {categoryName,categoryOptions,groupByCategory,matchesResource} from '../src/categories.ts'

test('空工作区没有预设分类，未分类和旧占位值不会进入建议列表',()=>{
  assert.deepEqual(categoryOptions([]),[])
  const items=[{}, {category:'general'}, {category:' '}]
  assert.deepEqual(categoryOptions(items),[])
  assert.equal(new Map(groupByCategory(items)).get('').length,3)
  assert(!matchesResource(items[1],'general'))
})

test('独立新增的空分类跨库可选，分类数量只统计当前库',()=>{
  const saved=['日报','季度复盘','general',' ']
  const items=[{category:'日报'},{category:'收件箱'},{}]
  assert.deepEqual(new Set(categoryOptions(items,saved)),new Set(['日报','季度复盘','收件箱']))
  const groups=new Map(groupByCategory(items,saved))
  assert.deepEqual(groups.get('季度复盘'),[])
  assert.deepEqual(groups.get('日报'),[items[0]])
  assert.deepEqual(groups.get(''),[items[2]])
  assert(!groups.has('general'))
})

test('分类按用户填写的名称保存，保留大小写和内部空格，不重命名或合并别名',()=>{
  const names=['通用','GENERAL','Outlook','outlook','与 Outlook 交互','钉钉','DingTalk','财务   对账']
  for(const name of names)assert.equal(categoryName('  '+name+'  '),name)
  assert.deepEqual(new Set(categoryOptions(names.map(category=>({category})))),new Set(names))
})

test('三个库可以复用同名分类，分组保留资源原顺序和搜索字段',()=>{
  const make=(name,category,kind)=>({name,category,kind,description:'日报',tags:['OA']})
  const items=[make('收取邮件','收件管理','step'),make('报销','财务','workflow'),
    make('整理邮件',' 收件管理 ','assistant'),make('旧资源',undefined,'step')]
  assert.deepEqual(new Set(categoryOptions(items)),new Set(['收件管理','财务']))
  const groups=new Map(groupByCategory(items))
  assert.equal(groups.size,3)
  assert.deepEqual(groups.get('收件管理'),[items[0],items[2]])
  assert.deepEqual(items.filter(it=>matchesResource(it,'收件管理')),groups.get('收件管理'))
  assert.deepEqual(items.filter(it=>matchesResource(it,'通用')),[])
  assert(items.every(it=>matchesResource(it,'oa')))
})
