import fs from 'node:fs'
import path from 'node:path'

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]
    const value = argv[i + 1]
    if (!key?.startsWith('--') || value == null) {
      throw new Error(`invalid argument: ${key || ''} ${value || ''}`.trim())
    }
    args[key.slice(2)] = value
  }
  return args
}

function fail(message) {
  console.error(message)
  process.exit(1)
}

const args = parseArgs(process.argv.slice(2))
const version = String(args.version || '').replace(/^v/i, '').trim()
if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`invalid version: ${version}`)
const repo = args.repo || 'jiangood/jt_workbench'
const tag = args.tag || `v${version}`
const notes = args.notes || `跨端客户端 v${version}`
const platforms = {}

function addPlatform(argName, platformKey) {
  const provided = args[argName]
  if (!provided) return
  const artifact = path.resolve(provided)
  if (!fs.existsSync(artifact)) fail(`missing update artifact: ${artifact}`)
  const sigPath = `${artifact}.sig`
  if (!fs.existsSync(sigPath)) fail(`missing updater signature: ${sigPath}`)
  const signature = fs.readFileSync(sigPath, 'utf8').trim()
  if (!signature) fail(`empty updater signature: ${sigPath}`)
  const name = path.basename(artifact)
  platforms[platformKey] = {
    signature,
    url: `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(name)}`,
  }
}

addPlatform('windows-setup', 'windows-x86_64-nsis')
addPlatform('linux-deb', 'linux-x86_64-deb')
addPlatform('linux-appimage', 'linux-x86_64-appimage')

if (Object.keys(platforms).length === 0) fail('no update artifacts provided')

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms,
}
const outPath = path.resolve(args.out || 'latest.json')
fs.mkdirSync(path.dirname(outPath), {recursive: true})
fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`wrote ${outPath} (${Object.keys(platforms).join(', ')})`)
