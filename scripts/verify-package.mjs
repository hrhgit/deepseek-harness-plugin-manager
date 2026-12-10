import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

const inputPath = resolve(process.argv[2] ?? '')
const flavor = process.argv[3]
if (process.argv[2] === undefined) throw new Error('usage: node scripts/verify-package.mjs <package.tgz|dist-dir> <manager|marketplace>')
if (flavor !== 'manager' && flavor !== 'marketplace') throw new Error('package flavor must be manager or marketplace')
const packageNames = {
  manager: 'dsh-plugin-manager',
  marketplace: '@ruihuahe/dsh-plugin-marketplace',
}

async function resolveArchive(target) {
  const info = await stat(target)
  if (!info.isDirectory()) return target
  const manifest = JSON.parse(await readFile(resolve('package.json'), 'utf8'))
  const packedName = `${manifest.name.replace(/^@/, '').replace('/', '-')}-${manifest.version}.tgz`
  return join(target, packedName)
}

function hasPatchName(yamlText, expectedName) {
  for (const line of yamlText.split(/\r?\n/)) {
    const match = /^\s*(?:-\s*)?name:\s*(?:'([^']+)'|"([^"]+)"|([^\s#]+))\s*(?:#.*)?$/.exec(line)
    const found = match?.[1] ?? match?.[2] ?? match?.[3]
    if (found === expectedName) return true
  }
  return false
}

const archive = await resolveArchive(inputPath)
const directory = await mkdtemp(join(tmpdir(), 'dsh-plugin-manager-pack-'))
try {
  const unpack = spawnSync('tar', ['-xzf', archive, '-C', directory], { encoding: 'utf8' })
  if (unpack.status !== 0) throw new Error(unpack.stderr || `tar exited with ${unpack.status}`)
  const packageRoot = join(directory, 'package')
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
  if (manifest.name !== packageNames[flavor]) throw new Error(`unexpected package name ${manifest.name}`)
  if (typeof manifest.dsh?.bundle?.patch !== 'string') throw new Error('package does not declare dsh.bundle')
  const [clientBundle, , , patchYaml] = await Promise.all([
    readFile(join(packageRoot, 'lib', 'client.js'), 'utf8'),
    readFile(join(packageRoot, 'lib', 'index.js')),
    readFile(join(packageRoot, 'lib', 'remote.js')),
    readFile(join(packageRoot, 'cordis.patch.yml'), 'utf8'),
  ])
  const bundleMatch = clientBundle.match(/window\.__ModuleLoader__\.load\(\{\s*id:\s*(["'])(.*?)\1/)
  if (bundleMatch?.[2] !== manifest.name) {
    throw new Error(`client bundle registration id mismatch: expected ${manifest.name}, got ${bundleMatch?.[2] ?? 'none'}`)
  }
  if (!hasPatchName(patchYaml, manifest.name)) {
    throw new Error(`cordis.patch.yml does not declare name: ${manifest.name}`)
  }
  await Promise.all(['README.md', 'README.zh-CN.md', 'LICENSE'].map(file => readFile(join(packageRoot, file))))
  const pending = [join(packageRoot, 'lib', 'index.js'), join(packageRoot, 'lib', 'remote.js')]
  const visited = new Set()
  while (pending.length > 0) {
    const filename = pending.pop()
    if (filename === undefined || visited.has(filename)) continue
    visited.add(filename)
    const source = await readFile(filename, 'utf8')
    for (const match of source.matchAll(/(?:from\s*|import\s*)["'](\.[^"']+)["']/g)) {
      const imported = resolve(dirname(filename), match[1])
      await readFile(imported)
      if (imported.endsWith('.js')) pending.push(imported)
    }
  }
  console.log(`verified ${manifest.name} and ${visited.size} runtime modules in ${relative(process.cwd(), archive)}`)
} finally {
  await rm(directory, { recursive: true, force: true })
}
