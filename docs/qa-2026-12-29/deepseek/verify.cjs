// Offline audit of recorded data. Does not execute or import any model output.
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFileSync} = require('node:fs')
const {join} = require('node:path')
const sha = value => createHash('sha256').update(value, 'utf8').digest('hex')

for (const name of ['excel', 'assistant']) {
  const read = file => JSON.parse(readFileSync(join(__dirname, name, file + '.json'), 'utf8'))
  const request = read('request'), reply = read('reply'), record = read('integrity')
  const saved = read('export'), launches = read('workers')
  assert.equal(request.endpoint, 'https://api.deepseek.com/chat/completions')
  assert.equal(sha(JSON.stringify(request.body)), request.sha256)
  assert.equal(sha(reply.content), reply.sha256)
  assert.equal(request.body.model, reply.model)
  assert.equal(reply.model, 'deepseek-flash')
  assert.equal(record.calls, 1)
  assert.equal(record.approvedRequestMatches, true)
  assert.deepEqual(request.body.messages.map(m => m.role), ['system', 'user'])
  const task = JSON.parse(request.body.messages[1].content)
  assert.equal(task.instructions.length, 1)
  assert.equal(task.candidates.length, name === 'excel' ? 1 : 0)
  if (name === 'assistant') assert.deepEqual(task.stepCandidates, [])

  const byId = new Map(saved.map(item => [item.uuid, item]))
  const visited = new Set(), hashes = new Map()
  function compare(raw, item) {
    assert.equal(raw.name, item.name)
    visited.add(item.uuid)
    if (item.kind === 'step') {
      for (const field of ['code','input_schema','output_schema','capabilities','dependencies','platforms']) {
        assert.deepEqual(item[field], raw[field], item.name + ' ' + field)
      }
      assert.equal(item.confirm_required, true)
      hashes.set(item.name, sha(raw.code))
      return
    }
    assert.equal(raw.nodes.length, item.nodes.length)
    raw.nodes.forEach((source, i) => {
      const node = item.nodes[i], child = byId.get(node.uuid)
      assert.equal(child.version, node.version)
      assert.deepEqual(node.depends_on, source.depends_on.map(n => item.nodes[n - 1].id))
      const definition = source.workflow ?? source.step
      compare(definition, child)
      const mapped = {}
      for (const [port, link] of Object.entries(source.bindings)) {
        // The protocol indexes fields in the order returned by DeepSeek,
        // before canonical storage sorts the property names.
        const field = Object.keys(definition.input_schema.properties)[+port.slice(1) - 1]
        const upstream = raw.nodes[link.node - 1].step
        const output = Object.keys(upstream.output_schema.properties)[+link.field.slice(1) - 1]
        mapped[field] = {source:'node', node:item.nodes[link.node - 1].id, path:'/' + output}
      }
      const actual = Object.entries(node.bindings).filter(([,v]) => v.source === 'node')
      assert.deepEqual(Object.fromEntries(actual), mapped)
      for (const [key, binding] of Object.entries(node.bindings)) {
        if (binding.source !== 'node') assert.deepEqual(binding, {source:'input',path:'/' + key})
      }
    })
  }
  const kind = name === 'excel' ? 'workflow' : 'assistant'
  compare(JSON.parse(reply.content), saved.find(s => s.kind === kind))
  assert.equal(visited.size, saved.length)
  assert.equal(hashes.size, name === 'excel' ? 3 : 2)
  assert.deepEqual(new Map(record.stepHashes.map(s => [s.name, s.sha256])), hashes)
  assert.deepEqual(new Set(launches.map(s => s.name)), new Set(hashes.keys()))
  assert.equal(launches.length, 12)
  for (const step of launches) assert.equal(step.sha256, hashes.get(step.name))
  console.log(name, 'OK', hashes.size, 'steps,', launches.length, 'worker launches')
}
