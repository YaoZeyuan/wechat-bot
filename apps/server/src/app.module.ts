import { ForwardedImageController } from './messages/forwarded-media.js'
import { Inject, Module, type DynamicModule } from '@nestjs/common'
import { AutomationConfigController } from './automation/automation-config.js'
import { AutomationMonitoringController } from './automation/automation-monitor.js'
import { ChatExportController, ChatExportService } from './exports/chat-exports.js'
import { RosterExportController } from './exports/roster-export.js'
import { QueryService } from './mcp/query-service.js'
import { McpController } from './mcp/mcp-controller.js'
import { LetterService } from './letter/tasks.js'
import { MessageImageController } from './messages/message-image.js'
import { StickerImageController } from './messages/sticker-image.js'
import { TextEmojisController } from './messages/text-emojis.js'
import { MomentsController } from './moments/moments.js'
import { RuntimeLogsModule, RuntimeLogService } from './observability/runtime-logs.js'
import { UserPluginsController } from './plugins/user-plugins.js'
import { ReaderAvatarController } from './reader/reader-avatar.js'
import { ReaderController } from './reader/reader-controller.js'
import { ReaderState } from './reader/reader-state.js'
import { closeAllMessageConnections } from './reader/sqlcipher-reader.js'
import { ReportPreviewsController } from './reports/report-previews.js'
import { AndroidSender } from './sender/android-sender.js'
import { adbLocator, adbRunner, DeviceBridge, DeviceController, executeAdb, locateAdb } from './sender/device-bridge.js'
import { SenderJobsController, SenderJobsService } from './sender/sender-jobs.js'
import { serverSettings, type ServerSettings } from './shared/server-settings.js'
import { ProjectDocsController } from './workspace/project-docs.js'

@Module({})
export class AppModule {
  constructor(@Inject(RuntimeLogService) private readonly logs: RuntimeLogService) {}

  beforeApplicationShutdown() {
    this.logs.lifecycle({ module: '服务运行', event: 'server_shutdown', stage: '开始关闭服务', status: 'running' })
  }

  onApplicationShutdown() { closeAllMessageConnections() }

  static forSettings(settings: ServerSettings, logs: RuntimeLogService, verificationOnly = false): DynamicModule {
    const reading = [ReaderController, ReaderAvatarController, MessageImageController, ForwardedImageController, StickerImageController, TextEmojisController]
    const providers = [{ provide: serverSettings, useValue: settings }, ReaderState]
    return {
      module: AppModule,
      imports: [RuntimeLogsModule.withService(logs)],
      providers: verificationOnly ? providers : [
        ...providers, ChatExportService, QueryService, LetterService,
        DeviceBridge, { provide: adbRunner, useValue: executeAdb }, { provide: adbLocator, useValue: locateAdb },
        AndroidSender, SenderJobsService,
      ],
      controllers: verificationOnly ? reading : [
        ...reading, McpController, RosterExportController, MomentsController,
        UserPluginsController, ChatExportController, AutomationConfigController, AutomationMonitoringController,
        DeviceController, SenderJobsController, ReportPreviewsController,
        ProjectDocsController,
      ],
    }
  }
}
