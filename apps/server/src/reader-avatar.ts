import { Controller, Get, Inject, Query, Res } from '@nestjs/common'
import type { Response } from 'express'
import { boundedText } from './history-query.js'
import { ReaderState } from './reader-state.js'
import { ReaderError, type SqlcipherReader } from './sqlcipher-reader.js'

const MAX_AVATAR_BYTES = 1024 * 1024

function rasterType(data: Buffer) {
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg'
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'))) return 'image/gif'
  if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return undefined
}

export function localAvatar(source: SqlcipherReader, username: string) {
  try {
    const row = source.open('head_image/head_image.db', db => db.prepare<[string, number], { image_buffer: Buffer }>(`
      SELECT image_buffer FROM head_image WHERE username COLLATE BINARY = ?
        AND typeof(image_buffer) = 'blob' AND length(image_buffer) BETWEEN 1 AND ? LIMIT 1
    `).get(username, MAX_AVATAR_BYTES))
    const data = row?.image_buffer
    const mime = data && rasterType(data)
    if (data && mime) return { data, mime }
  } catch (error) {
    if (!(error instanceof ReaderError)) throw error
  }
  return undefined
}

export function localAvatarLink(accountRef: string, memberId: string) {
  return '/api/reader/history/avatar?' + new URLSearchParams({ account_ref: accountRef, member_id: memberId })
}

@Controller('api/reader/history')
export class ReaderAvatarController {
  constructor(@Inject(ReaderState) private readonly state: ReaderState) {}

  @Get('avatar')
  get(@Query('account_ref') ref: unknown, @Query('member_id') member: unknown, @Res() response: Response) {
    const source = this.state.selected(boundedText(ref, '账号引用', 24))
    const memberId = boundedText(member, '联系人 ID', 256)
    const data = localAvatar(source, memberId === source.account ? source.ownerUsername() || memberId : memberId)
    if (!data) throw new ReaderError(404, '本机没有此头像')
    response.type(data.mime).set('Cache-Control', 'private, max-age=300').send(data.data)
  }
}
