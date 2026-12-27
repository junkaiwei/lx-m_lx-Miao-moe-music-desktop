const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const files = [
  'package.json', 'package-lock.json', 'build-config/win7/package-lock.json',
  'CHANGELOG.md', 'publish/version.json', 'publish/changeLog.md',
  'publish/index.js', 'publish/utils/updateChangeLog.js', 'publish/utils/index.js',
]
const fixture = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lxm-publish-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const name of files) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.copyFileSync(path.join(__dirname, '..', name), path.join(dir, name))
  }
  const read = name => fs.readFileSync(path.join(dir, name), 'utf8')
  return {
    run: version => spawnSync(process.execPath, ['publish', version], { cwd: dir, encoding: 'utf8' }),
    read,
    write: (name, value) => fs.writeFileSync(path.join(dir, name), value),
    snapshot: () => files.map(read),
    json: name => JSON.parse(read(name)),
  }
}

test('same-version log refresh is idempotent', t => {
  const f = fixture(t)
  const version = f.json('package.json').version
  const before = f.snapshot()
  assert.equal(f.run(version).status, 0)
  assert.deepEqual(f.snapshot(), before)
})

test('next version updates notes, history and both lockfiles', t => {
  const f = fixture(t)
  const old = f.json('package.json').version
  const next = old.replace(/\d+$/, n => String(+n + 1))
  f.write('publish/changeLog.md', '### 修复\n- 测试发布说明\n')
  assert.equal(f.run(next).status, 0)
  assert.equal(f.json('package.json').version, next)
  for (const name of ['package-lock.json', 'build-config/win7/package-lock.json']) {
    assert.equal(f.json(name).version, next)
    assert.equal(f.json(name).packages[''].version, next)
  }
  const info = f.json('publish/version.json')
  assert.equal(info.version, next)
  assert.equal(info.desc, '修复\n- 测试发布说明')
  assert.equal(info.history[0].version, old)
  assert.equal(f.read('CHANGELOG.md').split('## [' + next + ']').length, 2)
  const snapshot = f.snapshot()
  assert.equal(f.run(next).status, 0)
  assert.deepEqual(f.snapshot(), snapshot)
})

test('invalid, older or empty releases leave metadata untouched', t => {
  const f = fixture(t)
  for (const invalid of ['v2.12.0', '0.0.0']) {
    const before = f.snapshot()
    assert.notEqual(f.run(invalid).status, 0)
    assert.deepEqual(f.snapshot(), before)
  }
  f.write('publish/changeLog.md', '\n')
  const before = f.snapshot()
  assert.notEqual(f.run(f.json('package.json').version).status, 0)
  assert.deepEqual(f.snapshot(), before)
})
