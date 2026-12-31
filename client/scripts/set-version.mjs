import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const version = String(process.argv[2] || '').replace(/^v/i, '').trim()
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`invalid version: ${version}`)
  process.exit(1)
}
const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const rootDir = path.join(clientDir, '..')
const files = {
  pkg: path.join(clientDir, 'package.json'),
  lock: path.join(clientDir, 'package-lock.json'),
  conf: path.join(clientDir, 'src-tauri', 'tauri.conf.json'),
  cargo: path.join(clientDir, 'src-tauri', 'Cargo.toml'),
  rustCargo: path.join(rootDir, 'rust', 'Cargo.toml'),
  rustLock: path.join(rootDir, 'rust', 'Cargo.lock'),
  versionFile: path.join(rootDir, 'VERSION'),
}
const pkg = JSON.parse(fs.readFileSync(files.pkg, 'utf8'))
pkg.version = version
fs.writeFileSync(files.pkg, JSON.stringify(pkg, null, 2) + '\n')
try {
  const lock = JSON.parse(fs.readFileSync(files.lock, 'utf8'))
  lock.version = version
  if (lock.packages && lock.packages['']) lock.packages[''].version = version
  fs.writeFileSync(files.lock, JSON.stringify(lock, null, 2) + '\n')
} catch { /* 旧分支可能没有 lock */ }
const conf = JSON.parse(fs.readFileSync(files.conf, 'utf8'))
conf.version = version
fs.writeFileSync(files.conf, JSON.stringify(conf, null, 2) + '\n')
const cargo = fs.readFileSync(files.cargo, 'utf8')
fs.writeFileSync(files.cargo, cargo.replace(/(\[package\][\s\S]*?\nversion\s*=\s*")[^"]+(")/, `$1${version}$2`))
try {
  const cargoLockPath = path.join(clientDir, 'src-tauri', 'Cargo.lock')
  const cargoLock = fs.readFileSync(cargoLockPath, 'utf8')
  let nextLock = cargoLock.replace(/(\[\[package\]\]\r?\nname = "jt-workbench-client"\r?\nversion = ")[^"]+(")/, `$1${version}$2`)
  nextLock = nextLock.replace(/(\[\[package\]\]\r?\nname = "jt-baidu"\r?\nversion = ")[^"]+(")/, `$1${version}$2`)
  nextLock = nextLock.replace(/(\[\[package\]\]\r?\nname = "jt-zsxq"\r?\nversion = ")[^"]+(")/, `$1${version}$2`)
  if (nextLock === cargoLock && !new RegExp(`name = "jt-workbench-client"\\r?\\nversion = "${version}"`).test(cargoLock)) {
    throw new Error('package not found')
  }
  fs.writeFileSync(cargoLockPath, nextLock)
} catch { /* 旧分支可能没有 lock */ }
try {
  const rustCargo = fs.readFileSync(files.rustCargo, 'utf8')
  fs.writeFileSync(files.rustCargo, rustCargo.replace(/(\[workspace\.package\][\s\S]*?\nversion\s*=\s*")[^"]+(")/, `$1${version}$2`))
} catch { /* 旧分支可能没有 rust 目录 */ }
try {
  let rustLock = fs.readFileSync(files.rustLock, 'utf8')
  for (const name of ['jt-baidu', 'jt-reminder', 'jt-zsxq', 'jt-server']) {
    const re = new RegExp(`(\\[\\[package\\]\\]\r?\nname = "${name}"\r?\nversion = ")[^"]+(")`)
    const next = rustLock.replace(re, `$1${version}$2`)
    if (next === rustLock && !new RegExp(`name = "${name}"\\r?\\nversion = "${version}"`).test(rustLock)) {
      throw new Error(`package not found: ${name}`)
    }
    rustLock = next
  }
  fs.writeFileSync(files.rustLock, rustLock)
} catch { /* 旧分支可能没有 rust/Cargo.lock */ }
try {
  fs.writeFileSync(files.versionFile, version + '\n')
} catch { /* 根 VERSION 文件 */ }
console.log(`client version -> ${version}`)
