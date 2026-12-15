// Lo que revisa `tauri build` antes de compilar: que cada crate de Tauri y su paquete de npm
// estén en la misma minor (tauri ↔ @tauri-apps/api, tauri-plugin-x ↔ @tauri-apps/plugin-x).
// `tauri dev` no lo revisa, y Dependabot sube cada lado por separado (npm y cargo son dos
// ecosistemas): un desfase llegaba a main y sólo se veía al armar el release. Corre en la CI
// sin compilar Rust: lee las versiones resueltas de src-tauri/Cargo.lock y de node_modules.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2] ?? process.cwd()

const crates = new Map()
for (const block of readFileSync(join(root, 'src-tauri/Cargo.lock'), 'utf8').split('[[package]]')) {
  const name = block.match(/^name = "([^"]+)"/m)?.[1]
  const version = block.match(/^version = "([^"]+)"/m)?.[1]
  if (name && version) crates.set(name, version)
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const deps = { ...pkg.dependencies, ...pkg.devDependencies }

function installed(name) {
  try {
    return JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')).version
  } catch {
    return null
  }
}

const minor = (v) => v.split('.').slice(0, 2).join('.')
const pairs = [['tauri', '@tauri-apps/api']]
for (const name of Object.keys(deps)) {
  const plugin = name.match(/^@tauri-apps\/plugin-(.+)$/)?.[1]
  if (plugin) pairs.push([`tauri-plugin-${plugin}`, name])
}

const problems = []
for (const [crate, npm] of pairs) {
  const c = crates.get(crate)
  const n = installed(npm)
  if (!c || !n) {
    problems.push(`${crate} / ${npm}: falta uno de los dos (crate ${c ?? '-'}, npm ${n ?? '-'})`)
  } else if (minor(c) !== minor(n)) {
    problems.push(`${crate} ${c} (Cargo.lock) y ${npm} ${n} (npm) no están en la misma minor`)
  } else {
    console.log(`ok  ${crate} ${c} / ${npm} ${n}`)
  }
}

if (problems.length) {
  for (const p of problems) console.error(`ERROR  ${p}`)
  console.error('\n`tauri build` corta con esto. Subí el lado atrasado (Cargo.toml o package.json) a la misma minor.')
  process.exit(1)
}
