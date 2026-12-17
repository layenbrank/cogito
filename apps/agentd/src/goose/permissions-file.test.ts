import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { resetPermissionsFile } from './permissions-file'

describe('resetPermissionsFile', function () {
  it('备份并删除 permission.yaml，返回带秒级时间戳的备份路径', function () {
    const root = mkdtempSync(path.join(tmpdir(), 'agentd-perm-'))
    mkdirSync(path.join(root, 'config'), { recursive: true })
    const file = path.join(root, 'config', 'permission.yaml')
    writeFileSync(file, 'user:\n  always_allow: []\n')
    const backup = resetPermissionsFile(root, 1_700_000_000_000)
    expect(backup).toBe(path.join(root, 'config', 'permission.yaml.bak-1700000000'))
    expect(existsSync(file)).toBe(false)
    expect(existsSync(backup as string)).toBe(true)
  })

  it('文件不存在或未配置根时返回 null', function () {
    const root = mkdtempSync(path.join(tmpdir(), 'agentd-perm-'))
    expect(resetPermissionsFile(root)).toBeNull()
    expect(resetPermissionsFile(null)).toBeNull()
  })
})
