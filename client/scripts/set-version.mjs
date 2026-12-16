import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const version = String(process.argv[2] || '').replace(/^v/i, '').trim()
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`invalid version: ${version}`)
  process.exit(1)
}
const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const files = {
  pkg: path.join(clientDir, 'package.json'),
  conf: path.join(clientDir, 'src-tauri', 'tauri.conf.json'),
  cargo: path.join(clientDir, 'src-tauri', 'Cargo.toml'),
  webPkg: path.join(clientDir, '..', 'web', 'package.json'),
}
const pkg = JSON.parse(fs.readFileSync(files.pkg, 'utf8'))
pkg.version = version
fs.writeFileSync(files.pkg, JSON.stringify(pkg, null, 2) + '\n')
const conf = JSON.parse(fs.readFileSync(files.conf, 'utf8'))
conf.version = version
fs.writeFileSync(files.conf, JSON.stringify(conf, null, 2) + '\n')
const cargo = fs.readFileSync(files.cargo, 'utf8')
fs.writeFileSync(files.cargo, cargo.replace(/(\[package\][\s\S]*?\nversion\s*=\s*")[^"]+(")/, `$1${version}$2`))
const webPkg = JSON.parse(fs.readFileSync(files.webPkg, 'utf8'))
webPkg.version = version
fs.writeFileSync(files.webPkg, JSON.stringify(webPkg, null, 2) + '\n')
console.log(`client version -> ${version}`)
