/**
 * browser-worker 入口：逐行读 stdin JSON、串行执行、逐行写 stdout。
 *
 * stdout 是协议通道，任何日志/console 输出都必须走 stderr。
 */

import { createInterface } from 'node:readline'

import { handleLine } from '@/handle'

if (process.argv.includes('--version')) {
  process.stdout.write('browser-worker 0.0.0\n')
  process.exit(0)
}

console.log = function (...args: unknown[]): void {
  console.error(...args)
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
let queue = Promise.resolve()

input.on('line', function (line: string) {
  if (!line.trim()) return
  queue = queue.then(async function () {
    const response = await handleLine(line)
    process.stdout.write(`${response}\n`)
  })
})

input.on('close', function () {
  void queue.finally(function () {
    process.exit(0)
  })
})
