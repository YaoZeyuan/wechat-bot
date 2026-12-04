import assert from 'node:assert/strict'
import test from 'node:test'
import { rosterCsv, rosterFilename } from '../../dist/exports/roster-export.js'

const exportTime = new Date('2026-12-03T17:30:00Z')

test('keeps contact fields, Excel BOM, formula protection and escaped quotes', () => {
  const result = rosterCsv([{ id: 'fixture', name: ' =1+1', remark: '引号 "值"', labels: '亲友' }])
  assert.equal(result.charCodeAt(0), 0xfeff)
  assert.match(result, /"标签","星标","性别","地区","电话"/)
  assert.match(result, /"fixture","' =1\+1","引号 ""值"""/)
  assert.match(result, /"亲友"/)
  assert.doesNotMatch(result, /群 ID/)
})

test('writes group name, ID and Beijing date with portable filename characters', () => {
  assert.equal(
    rosterFilename('CON.姚/先生', 3, { name: '群|聊天', id: '123@chatroom' }, exportTime),
    '＿CON.姚／先生-群｜聊天-123@chatroom-成员导出-共3人-导出时间-2026-12-04.csv',
  )
  const long = rosterFilename('龘'.repeat(255), 3, { name: 'é'.repeat(255), id: '123@chatroom' }, exportTime)
  assert.ok(Buffer.byteLength(long.normalize('NFD')) <= 255)
  assert.match(long, /-共3人-导出时间-2026-12-04\.csv$/)
})
