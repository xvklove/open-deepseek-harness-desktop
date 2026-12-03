/** Desktop package workflows build the selected repository ref on native runners. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import yaml from 'js-yaml'
import { expect, it } from 'vitest'

interface Workflow {
  on: { workflow_dispatch?: unknown; push?: { branches: string[]; paths: string[] } }
  permissions: Record<string, string>
  jobs: Record<string, {
    if?: string
    'runs-on': string
    steps: Array<{
      name?: string
      if?: string
      uses?: string
      run?: string
      shell?: string
      with?: Record<string, string | number | boolean>
    }>
  }>
}

const root = resolve(import.meta.dirname, '..')
const community = yaml.load(readFileSync(resolve(root, '.github/workflows/desktop-packages.yml'), 'utf8')) as Workflow
const minis = yaml.load(readFileSync(resolve(root, '.github/workflows/minis-cross-platform-x64.yml'), 'utf8')) as Workflow

it.each(['macos', 'windows'])('%s packaging checks out the selected manual workflow ref', (platform) => {
  expect(Object.keys(community.on)).toEqual(['workflow_dispatch'])
  const checkout = community.jobs[platform]!.steps.find(step => step.uses?.startsWith('actions/checkout@'))!
  expect(checkout).toBeDefined()
  expect(checkout.with?.ref).toBeUndefined()
  expect(checkout.with?.['persist-credentials']).toBe(false)
})

it('limits automatic Minis qualification to integration workflow and packaged-runtime test pushes', () => {
  expect(minis.on).toHaveProperty('workflow_dispatch')
  expect(minis.on.push).toEqual({
    branches: ['integrate/minis-cross-platform-rc5'],
    paths: [
      '.github/workflows/minis-cross-platform-x64.yml',
      'apps/desktop/plugins/minis-turn-recovery/runtime.test.mjs',
    ],
  })
  expect(minis.jobs['windows-x64']!.if).toBeUndefined()
  for (const job of ['macos-x64', 'checksums']) {
    expect(minis.jobs[job]!.if).toBe("github.event_name == 'workflow_dispatch'")
  }
  expect(minis.permissions.contents).toBe('read')
})

it('qualifies native Windows packages before recording hashes and uploading separate evidence', () => {
  const windows = minis.jobs['windows-x64']!
  expect(windows['runs-on']).toBe('windows-2025')
  const qualification = windows.steps.findIndex(step => step.run === './apps/desktop/scripts/package-minis-windows-x64.ps1')
  const hashes = windows.steps.findIndex(step => step.name === 'Record qualified Windows installer hashes')
  expect(qualification).toBeGreaterThanOrEqual(0)
  expect(windows.steps[qualification]!.shell).toBe('pwsh')
  expect(hashes).toBeGreaterThan(qualification)
  expect(windows.steps[hashes]!.shell).toBe('pwsh')
  expect(windows.steps[hashes]!.run).toContain('Get-FileHash')
  const uploads = windows.steps.flatMap((step, index) => step.uses?.startsWith('actions/upload-artifact@') ? [{ step, index }] : [])
  expect(uploads).toHaveLength(2)
  for (const { step, index } of uploads) {
    expect(index).toBeGreaterThan(hashes)
    expect(step.if).toBeUndefined()
    expect(step.with?.['if-no-files-found']).toBe('error')
  }
  expect(uploads[0]!.step.with?.path).toBe([
    '.artifacts/desktop-windows/DeepSeek-Harness-windows-x64.exe',
    '.artifacts/desktop-windows/DeepSeek-Harness-windows-x64.zip',
    '',
  ].join('\n'))
  expect(uploads[1]!.step.with?.path).toContain('build-evidence.json')
  expect(uploads[1]!.step.with?.path).toContain('windows-package-candidate.json')
})
