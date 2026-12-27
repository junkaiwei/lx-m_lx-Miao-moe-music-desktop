const fs = require('fs')
const path = require('path')
const { jp, formatTime } = require('./index')

const root = jp('../..')
const repo = 'https://github.com/junkaiwei/lx-m_lx-Miao-moe-music-desktop'
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
const versionPattern = /^\d+\.\d+\.\d+$/
const compare = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number)
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

module.exports = (newVerNum, date = formatTime()) => {
  const pkg = JSON.parse(read('package.json'))
  const version = JSON.parse(read('publish/version.json'))
  const newVersion = newVerNum || pkg.version
  if (!versionPattern.test(newVersion)) throw new Error('正式版本号必须是 x.y.z')
  if (compare(newVersion, pkg.version) < 0) throw new Error('正式版本号不能低于当前版本')
  const notes = read('publish/changeLog.md').trim()
  if (!notes) throw new Error('publish/changeLog.md 不能为空')

  const changes = read('CHANGELOG.md')
  const headings = [...changes.matchAll(/^## \[(\d+\.\d+\.\d+)\].*$/gm)]
  const previous = headings.find(h => compare(h[1], newVersion) < 0)
  const same = headings.find(h => h[1] === newVersion)
  const header = `## [${newVersion}](${repo}/releases/tag/v${newVersion}) - ${date}`
  // Retain historical entries older than this fork's release; do not import newer upstream version numbers.
  const intro = headings.length ? changes.slice(0, headings[0].index) : changes
  const history = previous ? changes.slice(previous.index).trimEnd() : ''
  const existingDate = same?.[0].match(/ - (\d{4}-\d{2}-\d{2})$/)?.[1]
  const logHeader = existingDate && headings[0]?.[1] === newVersion ? header.replace(/\d{4}-\d{2}-\d{2}$/, existingDate) : header
  const nextLog = [intro.trimEnd(), logHeader + '\n\n' + notes, history].filter(Boolean).join('\n\n') + '\n'

  const oldEntries = [{ version: version.version, desc: version.desc }, ...version.history]
  const seen = new Set()
  version.history = oldEntries.filter(entry => versionPattern.test(entry.version) && compare(entry.version, newVersion) < 0 && !seen.has(entry.version) && seen.add(entry.version))
  version.version = newVersion
  version.desc = notes.replace(/(?:^|\n)#{1,6} (.+)\n/g, '\n$1\n').trim()
  pkg.version = newVersion
  const files = {
    'package.json': JSON.stringify(pkg, null, 2) + '\n',
    'publish/version.json': JSON.stringify(version) + '\n',
    'CHANGELOG.md': nextLog,
  }
  for (const name of ['package-lock.json', 'build-config/win7/package-lock.json']) {
    const lock = JSON.parse(read(name))
    lock.version = lock.packages[''].version = newVersion
    files[name] = JSON.stringify(lock, null, 2) + '\n'
  }
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(root, name), content, 'utf8')
  console.log('版本及更新日志已更新：' + newVersion)
}
