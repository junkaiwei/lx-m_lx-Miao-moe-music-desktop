import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import ts from 'typescript'
import { test } from 'node:test'
import { resolvePortableRoot } from '../src/main/utils/userDataLocation.ts'

const exe = path.resolve('D:/Apps/LX-M Music/LX-M Music.exe')
const root = path.dirname(exe)
const context = {
  platform: 'win32',
  isPackaged: true,
  exePath: exe,
  edition: 'installed',
  hasPortableDirectory: () => false,
}

test('green portable uses the program folder even without launcher variables', () => {
  assert.equal(resolvePortableRoot({ ...context, edition: 'portable' }), root)
})

test('single-file portable follows the outer launcher directory, not the temporary exe', () => {
  const launcher = path.resolve('D:/Apps/LX-M Music/LX-M Music-portable.exe')
  assert.equal(resolvePortableRoot({ ...context, edition: 'single-file', exePath: path.resolve('C:/Temp/nsis-random/LX-M Music.exe'), portableExecutableDir: path.dirname(launcher) }), path.dirname(launcher))
  assert.equal(resolvePortableRoot({ ...context, edition: 'single-file', exePath: path.resolve('C:/Temp/nsis-random/LX-M Music.exe'), portableExecutableFile: launcher }), path.dirname(launcher))
})

test('installed builds keep AppData unless the legacy portable switch exists', () => {
  assert.equal(resolvePortableRoot({ ...context, edition: 'installed', hasPortableDirectory: () => false }), null)
  assert.equal(resolvePortableRoot({ ...context, edition: 'installed', hasPortableDirectory: dir => dir.endsWith(`${path.sep}portable`) }), root)
})

test('development and non-Windows runs never select a portable data folder', () => {
  assert.equal(resolvePortableRoot({ ...context, isPackaged: false, edition: 'development' }), null)
  assert.equal(resolvePortableRoot({ ...context, platform: 'linux', edition: 'portable' }), null)
})

const migrationSource = fs.readFileSync(new URL('../src/main/app.ts', import.meta.url), 'utf8')
const extract = (from, to) => migrationSource.slice(migrationSource.indexOf(from), migrationSource.indexOf(to))
const migrationCode = ts.transpileModule(extract('const assertNotLinked =', 'const backupDatabase =') +
  extract('const safeMtime =', 'export const prepareUserData ='), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

for (const scenario of ['success', 'marker failure', 'vault swap failure']) {
  test('portable migration ' + scenario + ' preserves matching data and credential state', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lxm-portable-migration-test-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
    const source = path.join(directory, 'old')
    const target = path.join(directory, 'new')
    for (const dir of [source, target]) fs.mkdirSync(path.join(dir, 'LxDatas'), { recursive: true })
    for (const [dir, label] of [[source, 'source'], [target, 'target']]) {
      fs.writeFileSync(path.join(dir, 'LxDatas', 'config_v2.json'), label)
      fs.writeFileSync(path.join(dir, 'LxDatas', 'credentials.json'), label + ' credentials')
      fs.writeFileSync(path.join(dir, 'Local State'), label + ' vault')
    }
    if (scenario === 'marker failure') fs.mkdirSync(path.join(target, 'appdata-migration.json'))
    const messages = []
    const deps = {
      ...fs, path, process: { ...process, env: {}, pid: process.pid }, global: { lxDataPath: path.join(target, 'LxDatas') },
      app: { isPackaged: true, getPath: () => target },
      dialog: { showMessageBox: async options => { messages.push(options); return { response: 0 } } },
      databaseFiles: new Set(), legacyRootFiles: [], backupDatabase: async () => {},
      isPortableUserDataPath: true, portableAppDataCandidateDir: source,
      inspectLegacyAppDataDir: () => ({ userDataDir: source, lxDataDir: path.join(source, 'LxDatas'), modifiedMs: 100 }),
      shouldPromptAppDataMigration: () => true,
      renameSync: (from, to) => {
        if (scenario === 'vault swap failure' && from.includes('Local State.migrating-')) throw new Error('vault locked')
        return fs.renameSync(from, to)
      },
    }
    const migrate = new Function(...Object.keys(deps), migrationCode + '\nreturn migrateAppDataIfRequested')(...Object.values(deps))
    await migrate()
    const expected = scenario === 'success' ? 'source' : 'target'
    assert.equal(fs.readFileSync(path.join(target, 'LxDatas', 'config_v2.json'), 'utf8'), expected)
    assert.equal(fs.readFileSync(path.join(target, 'LxDatas', 'credentials.json'), 'utf8'), expected + ' credentials')
    assert.equal(fs.readFileSync(path.join(target, 'Local State'), 'utf8'), expected + ' vault')
    assert.equal(fs.readFileSync(path.join(source, 'LxDatas', 'config_v2.json'), 'utf8'), 'source')
    assert.equal(messages.at(-1).type, scenario === 'success' ? 'info' : 'error')
    if (scenario !== 'success') assert.match(messages.at(-1).detail, /已恢复原便携数据目录/)
    assert.equal(fs.readdirSync(target).some(name => /before-migration-|\.migrating-/.test(name)), false)
  })
}
