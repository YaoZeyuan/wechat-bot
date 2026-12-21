export interface Device {
  serial: string
  state: string
  model?: string
}

export interface DevicesResponse {
  adb: string | null
  devices: Device[]
  ready: boolean
  hint: string
}

export interface AppConfig {
  default_target: string
  serial: string
  dry_run: boolean
  step_delay: number
  wait_timeout: number
  verify_timeout: number
  [key: string]: unknown
}

export interface ConfigPatch {
  default_target?: string
  serial?: string
  dry_run?: boolean
  step_delay?: number
  wait_timeout?: number
  verify_timeout?: number
}

export interface SendPayload {
  text: string
  target?: string
  dry_run?: boolean
  serial?: string
}

export interface SendResult {
  ok: boolean
  target: string
  dry_run: boolean
  chars: number
}
