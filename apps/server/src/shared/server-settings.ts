export const serverSettings = Symbol('serverSettings')

export type ServerSettings = { dataDir: string; webDist?: string; port: number }
